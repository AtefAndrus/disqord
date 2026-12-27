import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { ReplyReport } from "../../src/db/repositories/replyReport";
import { canonicalizeQuery } from "../../src/http/adminAuth";
import { createAdminHandlers } from "../../src/http/adminEndpoints";
import { hmacSha256Hex } from "../../src/http/hmac";
import type { ReportedConversation, ReportedMessage } from "../../src/services/replyReportService";
import type { LogFileWriter } from "../../src/utils/logFile";
import { metrics } from "../../src/utils/metrics";

const SECRET = "test-secret";

async function signedRequest(
  method: string,
  url: string,
  secret: string = SECRET,
): Promise<Request> {
  const ts = Date.now();
  const u = new URL(url);
  const message = `${method}\n${u.pathname}\n${canonicalizeQuery(u.searchParams)}\n${ts}`;
  const sig = await hmacSha256Hex(secret, message);
  return new Request(url, {
    method,
    headers: {
      "X-Admin-Timestamp": String(ts),
      "X-Admin-Signature": `sha256=${sig}`,
    },
  });
}

function fakeWriter(lines: string[]): LogFileWriter {
  return {
    write: () => {},
    flush: () => {},
    close: () => {},
    getRecent: (opts) => {
      let out = [...lines];
      if (opts?.lines !== undefined) out = out.slice(-opts.lines);
      return out;
    },
    getLogBytes: () => 0,
    dir: "/tmp/fake",
  };
}

describe("adminEndpoints", () => {
  beforeEach(() => {
    metrics.reset();
  });

  afterEach(() => {
    metrics.reset();
  });

  describe("handleAdminMetrics", () => {
    it("returns 405 with Allow: GET for non-GET requests", async () => {
      const handlers = createAdminHandlers({ adminApiSecret: SECRET });
      const req = new Request("https://example.com/admin/metrics", { method: "POST" });
      const res = await handlers.handleAdminMetrics(req);
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET");
    });

    it("returns 503 when secret is not configured", async () => {
      const handlers = createAdminHandlers({});
      const req = await signedRequest("GET", "https://example.com/admin/metrics");
      const res = await handlers.handleAdminMetrics(req);
      expect(res.status).toBe(503);
    });

    it("returns 401 for invalid signature", async () => {
      const handlers = createAdminHandlers({ adminApiSecret: SECRET });
      const req = new Request("https://example.com/admin/metrics", {
        headers: {
          "X-Admin-Timestamp": String(Date.now()),
          "X-Admin-Signature": `sha256=${"0".repeat(64)}`,
        },
      });
      const res = await handlers.handleAdminMetrics(req);
      expect(res.status).toBe(401);
    });

    it("returns 200 JSON for a valid request", async () => {
      const handlers = createAdminHandlers({ adminApiSecret: SECRET });
      metrics.increment("openrouter.requests");
      const req = await signedRequest("GET", "https://example.com/admin/metrics");
      const res = await handlers.handleAdminMetrics(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      const body = (await res.json()) as { counters: Record<string, number> };
      expect(body.counters["openrouter.requests"]).toBe(1);
    });
  });

  describe("handleAdminLogs", () => {
    it("returns 405 for non-GET", async () => {
      const handlers = createAdminHandlers({ adminApiSecret: SECRET });
      const req = new Request("https://example.com/admin/logs", { method: "DELETE" });
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET");
    });

    it("returns 503 when secret is not configured", async () => {
      const handlers = createAdminHandlers({ logFileWriter: fakeWriter(["a", "b"]) });
      const req = await signedRequest("GET", "https://example.com/admin/logs");
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(503);
    });

    it("returns 400 for invalid level", async () => {
      const handlers = createAdminHandlers({
        adminApiSecret: SECRET,
        logFileWriter: fakeWriter([]),
      });
      const req = await signedRequest("GET", "https://example.com/admin/logs?level=trace");
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(400);
    });

    it("returns 400 for invalid lines", async () => {
      const handlers = createAdminHandlers({
        adminApiSecret: SECRET,
        logFileWriter: fakeWriter([]),
      });
      const req = await signedRequest("GET", "https://example.com/admin/logs?lines=abc");
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(400);
    });

    it("returns 400 for lines out of range", async () => {
      const handlers = createAdminHandlers({
        adminApiSecret: SECRET,
        logFileWriter: fakeWriter([]),
      });
      for (const lines of [0, 10_001]) {
        const req = await signedRequest("GET", `https://example.com/admin/logs?lines=${lines}`);
        expect((await handlers.handleAdminLogs(req)).status).toBe(400);
      }
    });

    it("passes level, lines up to 10,000, since and until to the log reader", async () => {
      const getRecent = mock((_options?: unknown): string[] => []);
      const handlers = createAdminHandlers({
        adminApiSecret: SECRET,
        logFileWriter: { ...fakeWriter([]), getRecent },
      });
      const query = "level=warn&lines=10000&since=2026-01-01T00:00:00Z&until=2026-01-02T00:00:00Z";
      const req = await signedRequest("GET", `https://example.com/admin/logs?${query}`);
      expect((await handlers.handleAdminLogs(req)).status).toBe(200);
      expect(getRecent.mock.calls).toEqual([
        [
          {
            level: "warn",
            lines: 10_000,
            since: new Date("2026-01-01T00:00:00Z"),
            until: new Date("2026-01-02T00:00:00Z"),
          },
        ],
      ]);
    });

    it.each(["since", "until"])("returns 400 for invalid %s", async (key) => {
      const handlers = createAdminHandlers({
        adminApiSecret: SECRET,
        logFileWriter: fakeWriter([]),
      });
      const req = await signedRequest("GET", `https://example.com/admin/logs?${key}=not-a-date`);
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(400);
    });

    it("returns 200 text/plain with log lines", async () => {
      const writer = fakeWriter([
        "[2026-01-01T00:00:00.000Z] [INFO] one",
        "[2026-01-01T00:00:01.000Z] [WARN] two",
      ]);
      const handlers = createAdminHandlers({ adminApiSecret: SECRET, logFileWriter: writer });
      const req = await signedRequest("GET", "https://example.com/admin/logs");
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      const text = await res.text();
      expect(text).toContain("[INFO] one");
      expect(text).toContain("[WARN] two");
    });

    it("returns empty body 200 when no writer is configured", async () => {
      const handlers = createAdminHandlers({ adminApiSecret: SECRET });
      const req = await signedRequest("GET", "https://example.com/admin/logs");
      const res = await handlers.handleAdminLogs(req);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("");
    });
  });

  describe("reply reports", () => {
    const URL_BASE = "https://example.com/admin/reports";
    const report: ReplyReport = {
      id: 7,
      triggerMsgId: "trigger",
      replyMsgId: "page",
      guildId: "guild",
      channelId: "channel",
      reporterId: "reporter",
      reason: "slow",
      model: "model",
      reportedAt: 1,
    };
    function reports(result: ReportedConversation = { status: "not-found" }) {
      return {
        list: mock((_since?: number) => [report]),
        readConversation: mock(
          async (id: number, _signal?: AbortSignal): Promise<ReportedConversation> =>
            id === report.id ? result : { status: "not-found" },
        ),
      };
    }

    it("reads nothing for an unsigned, badly signed, or non-GET request", async () => {
      const replyReports = reports();
      const handlers = createAdminHandlers({ adminApiSecret: SECRET, replyReports });
      const url = `${URL_BASE}/conversation?id=7`;
      for (const [request, status] of [
        [new Request(url), 401],
        [await signedRequest("GET", url, "another-secret"), 401],
        [await signedRequest("POST", url), 405],
      ] as const) {
        expect((await handlers.handleAdminReportConversation(request.clone())).status).toBe(status);
        expect((await handlers.handleAdminReports(request)).status).toBe(status);
      }
      const unset = createAdminHandlers({ replyReports });
      expect(
        (await unset.handleAdminReportConversation(await signedRequest("GET", url))).status,
      ).toBe(503);
      expect(replyReports.list).not.toHaveBeenCalled();
      expect(replyReports.readConversation).not.toHaveBeenCalled();
    });

    it("lists reports, optionally since a time", async () => {
      const replyReports = reports();
      const handlers = createAdminHandlers({ adminApiSecret: SECRET, replyReports });
      const res = await handlers.handleAdminReports(await signedRequest("GET", URL_BASE));
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ reports: [report] });
      await handlers.handleAdminReports(
        await signedRequest("GET", `${URL_BASE}?since=1970-01-01T00:00:01Z`),
      );
      expect(replyReports.list.mock.calls).toEqual([[undefined], [1000]]);
      const invalid = await signedRequest("GET", `${URL_BASE}?since=yesterday`);
      expect((await handlers.handleAdminReports(invalid)).status).toBe(400);
    });

    it("requires a report ID and does not accept a message in its place", async () => {
      const replyReports = reports();
      const handlers = createAdminHandlers({ adminApiSecret: SECRET, replyReports });
      for (const query of [
        "",
        "?id=",
        "?id=0",
        "?id=1.5",
        "?id=400000000000000000",
        "?message=7",
      ]) {
        const req = await signedRequest("GET", `${URL_BASE}/conversation${query}`);
        expect((await handlers.handleAdminReportConversation(req)).status).toBe(400);
      }
      expect(replyReports.readConversation).not.toHaveBeenCalled();
    });

    it("returns the conversation uncached, or the reason it cannot be read", async () => {
      const said = (id: string): ReportedMessage => ({
        id,
        content: `body of ${id}`,
        author: { username: `author of ${id}` },
      });
      const conversation = {
        report,
        before: [said("before-1"), said("before-2")],
        reply: [said("page-1"), said("page-2")],
        after: [said("after")],
      };
      const read = async (result: ReportedConversation): Promise<Response> =>
        createAdminHandlers({
          adminApiSecret: SECRET,
          replyReports: reports(result),
        }).handleAdminReportConversation(
          await signedRequest("GET", `${URL_BASE}/conversation?id=7`),
        );
      const ok = await read({ status: "ok", ...conversation });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("Cache-Control")).toBe("no-store");
      expect(await ok.json()).toEqual(conversation);
      expect((await read({ status: "not-found" })).status).toBe(404);
      expect((await read({ status: "reply-deleted" })).status).toBe(410);
      expect((await read({ status: "unreadable" })).status).toBe(502);
    });

    it("answers 502 at its own deadline when Discord keeps the read waiting", async () => {
      const deadline = new AbortController();
      const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      try {
        const replyReports = {
          ...reports(),
          readConversation: mock(() => new Promise<ReportedConversation>(() => {})),
        };
        const handlers = createAdminHandlers({ adminApiSecret: SECRET, replyReports });
        const pending = handlers.handleAdminReportConversation(
          await signedRequest("GET", `${URL_BASE}/conversation?id=7`),
        );
        while (replyReports.readConversation.mock.calls.length === 0) await Bun.sleep(1);
        deadline.abort();
        const res = await Promise.race([pending, Bun.sleep(1000)]);
        expect(res?.status).toBe(502);
        expect(await res?.json()).toHaveProperty("error");
        // In milliseconds, and before Bun closes this route's connection at 30 seconds (health.ts).
        expect(timeout.mock.calls).toEqual([[25_000]]);
      } finally {
        timeout.mockRestore();
      }
    });
  });
});
