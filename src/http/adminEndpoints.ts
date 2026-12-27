import type { IReplyReportService, ReportedConversation } from "../services/replyReportService";
import type { LogFileWriter, LogLevel } from "../utils/logFile";
import { metrics } from "../utils/metrics";
import { verifyAdminRequest } from "./adminAuth";

const VALID_LEVELS: ReadonlySet<LogLevel> = new Set(["debug", "info", "warn", "error"]);
const DEFAULT_LINES = 200;
const MAX_LINES = 10_000;
/** Shorter than the request timeout `startHttpServer` sets for the route, so the caller gets an answer. */
const CONVERSATION_TIMEOUT_MS = 25_000;

export interface AdminHandlersOptions {
  adminApiSecret?: string;
  logFileWriter?: LogFileWriter;
  replyReports?: Pick<IReplyReportService, "list" | "readConversation">;
}

export interface AdminHandlers {
  handleAdminMetrics(req: Request): Promise<Response>;
  handleAdminLogs(req: Request): Promise<Response>;
  handleAdminReports(req: Request): Promise<Response>;
  handleAdminReportConversation(req: Request): Promise<Response>;
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
    status: 405,
    headers: { Allow: "GET", "Content-Type": "application/json" },
  });
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createAdminHandlers(options: AdminHandlersOptions): AdminHandlers {
  const { adminApiSecret, logFileWriter, replyReports } = options;

  async function authenticate(req: Request): Promise<Response | null> {
    const result = await verifyAdminRequest(req, adminApiSecret);
    if (result.ok) return null;
    return jsonError(result.status, result.reason);
  }

  return {
    async handleAdminMetrics(req) {
      if (req.method !== "GET") return methodNotAllowed();
      const authErr = await authenticate(req);
      if (authErr) return authErr;
      const snapshot = metrics.snapshot();
      return new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },

    async handleAdminLogs(req) {
      if (req.method !== "GET") return methodNotAllowed();
      const authErr = await authenticate(req);
      if (authErr) return authErr;

      const url = new URL(req.url);

      let level: LogLevel | undefined;
      const levelRaw = url.searchParams.get("level");
      if (levelRaw !== null) {
        if (!VALID_LEVELS.has(levelRaw as LogLevel)) {
          return jsonError(400, "Invalid level");
        }
        level = levelRaw as LogLevel;
      }

      let lines = DEFAULT_LINES;
      const linesRaw = url.searchParams.get("lines");
      if (linesRaw !== null) {
        const n = Number(linesRaw);
        if (!Number.isInteger(n) || n < 1 || n > MAX_LINES) {
          return jsonError(400, "Invalid lines");
        }
        lines = n;
      }

      let since: Date | undefined;
      const sinceRaw = url.searchParams.get("since");
      if (sinceRaw !== null) {
        const ms = Date.parse(sinceRaw);
        if (Number.isNaN(ms)) {
          return jsonError(400, "Invalid since");
        }
        since = new Date(ms);
      }

      const untilRaw = url.searchParams.get("until");
      const until = untilRaw === null ? undefined : new Date(untilRaw);
      if (until && Number.isNaN(until.getTime())) return jsonError(400, "Invalid until");
      const recent = logFileWriter ? logFileWriter.getRecent({ level, lines, since, until }) : [];
      const body = recent.length > 0 ? `${recent.join("\n")}\n` : "";
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    },

    async handleAdminReports(req) {
      if (req.method !== "GET") return methodNotAllowed();
      const authErr = await authenticate(req);
      if (authErr) return authErr;

      const sinceRaw = new URL(req.url).searchParams.get("since");
      const since = sinceRaw === null ? undefined : Date.parse(sinceRaw);
      if (Number.isNaN(since)) return jsonError(400, "Invalid since");
      return Response.json(
        { reports: replyReports?.list(since) ?? [] },
        { headers: { "Cache-Control": "no-store" } },
      );
    },

    async handleAdminReportConversation(req) {
      if (req.method !== "GET") return methodNotAllowed();
      const authErr = await authenticate(req);
      if (authErr) return authErr;

      const id = new URL(req.url).searchParams.get("id") ?? "";
      if (!/^[1-9]\d{0,14}$/.test(id)) return jsonError(400, "Invalid id");
      // A request waiting for Discord's rate limit does not end when its signal is aborted.
      const signal = AbortSignal.timeout(CONVERSATION_TIMEOUT_MS);
      const timedOut = new Promise<ReportedConversation>((resolve) => {
        signal.addEventListener("abort", () => resolve({ status: "unreadable" }), { once: true });
      });
      const result = await Promise.race([
        replyReports?.readConversation(Number(id), signal),
        timedOut,
      ]);
      if (!result || result.status === "not-found") return jsonError(404, "Report not found");
      if (result.status === "reply-deleted")
        return jsonError(410, "The reported reply was deleted from Discord");
      if (result.status === "unreadable")
        return jsonError(502, "Could not read the channel from Discord");
      const { status: _status, ...conversation } = result;
      return Response.json(conversation, { headers: { "Cache-Control": "no-store" } });
    },
  };
}
