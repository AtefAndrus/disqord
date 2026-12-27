import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import {
  createPublicFetch,
  FetchRefusedError,
  isPublicAddress,
  MAX_RESPONSE_BYTES,
  type ResolvedAddress,
} from "../../../src/utils/publicFetch";

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function setup(
  addresses: ResolvedAddress[] | (() => ResolvedAddress[]),
  respond: (url: string) => Response | Promise<Response> = () => new Response("ok"),
  allowPrivate = false,
) {
  const sent: { url: string; init: BunFetchRequestInit }[] = [];
  const hosts: string[] = [];
  const refusals: string[] = [];
  const publicFetch = createPublicFetch({
    allowPrivate,
    onRefused: ({ refusal }) => refusals.push(refusal),
    resolve: async (host) => {
      hosts.push(host);
      return typeof addresses === "function" ? addresses() : addresses;
    },
    fetch: async (url, init) => {
      sent.push({ url, init });
      return respond(url);
    },
  });
  return { publicFetch, sent, hosts, refusals };
}

const PUBLIC = { address: "93.184.215.14", family: 4 };
const PUBLIC_V6 = { address: "2606:4700::6812:1", family: 6 };

async function refusalOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof FetchRefusedError)) throw new Error("not refused", { cause: error });
  return error.refusal;
}

describe("isPublicAddress", () => {
  test.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:93.184.215.14",
    "64:ff9b::a00:1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "2001::1",
    "2001:db8::1",
    "2002:a00:1::1",
    "3fff::1",
    "not-an-address",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  test.each([
    "1.1.1.1",
    "93.184.215.14",
    "100.63.255.255",
    "100.128.0.1",
    "172.15.255.255",
    "172.32.0.1",
    "2606:4700::6812:1",
    "2001:4860:4860::8888",
  ])("accepts %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("createPublicFetch", () => {
  test("connects to the address it checked, with the original name for Host and TLS", async () => {
    const { publicFetch, sent, hosts } = setup([PUBLIC]);
    const response = await publicFetch("https://mcp.example.com:8443/path", {
      method: "POST",
      body: "x",
      headers: { "x-test": "1" },
    });
    expect(await response.text()).toBe("ok");
    expect(hosts).toEqual(["mcp.example.com"]);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://93.184.215.14:8443/path");
    const headers = new Headers(sent[0].init.headers as HeadersInit);
    expect(headers.get("host")).toBe("mcp.example.com:8443");
    expect(headers.get("x-test")).toBe("1");
    expect(sent[0].init).toMatchObject({
      method: "POST",
      body: "x",
      redirect: "manual",
      keepalive: false,
      proxy: false,
      tls: { serverName: "mcp.example.com" },
    });
  });

  test("resolves the name again for every request", async () => {
    let answer = [PUBLIC];
    const { publicFetch, sent, refusals } = setup(() => answer);
    await publicFetch("https://mcp.example.com/");
    answer = [{ address: "127.0.0.1", family: 4 }];
    expect(await refusalOf(publicFetch("https://mcp.example.com/"))).toBe("private_address");
    expect(sent).toHaveLength(1);
    expect(refusals).toEqual(["private_address"]);
  });

  test("refuses the request when only one of the addresses is private", async () => {
    const { publicFetch, sent } = setup([PUBLIC, { address: "10.0.0.1", family: 4 }]);
    expect(await refusalOf(publicFetch("https://mcp.example.com/"))).toBe("private_address");
    expect(sent).toHaveLength(0);
  });

  test("refuses a name without an address", async () => {
    const { publicFetch } = setup([]);
    expect(await refusalOf(publicFetch("https://mcp.example.com/"))).toBe("private_address");
  });

  test.each(["https://127.0.0.1/", "https://[::1]/", "https://2130706433/", "https://localhost/"])(
    "refuses %s with the real resolver",
    async (url) => {
      let sent = 0;
      const publicFetch = createPublicFetch({
        fetch: async () => {
          sent++;
          return new Response("ok");
        },
      });
      expect(await refusalOf(publicFetch(url))).toBe("private_address");
      expect(sent).toBe(0);
    },
  );

  test("refuses HTTP unless the destination is allowed to be private", async () => {
    const refused = setup([PUBLIC]);
    expect(await refusalOf(refused.publicFetch("http://mcp.example.com/"))).toBe("invalid_url");
    const allowed = setup([{ address: "10.0.0.1", family: 4 }], undefined, true);
    await allowed.publicFetch("http://mcp.internal:8080/mcp");
    expect(allowed.sent[0].url).toBe("http://10.0.0.1:8080/mcp");
  });

  test.each([301, 302, 303, 307, 308])("does not hand a %d to the caller", async (status) => {
    const { publicFetch, sent, refusals } = setup(
      [PUBLIC],
      () => new Response(null, { status, headers: { location: "https://mcp.example.com/other" } }),
    );
    expect(await refusalOf(publicFetch("https://mcp.example.com/"))).toBe("redirected");
    expect(sent).toHaveLength(1);
    expect(refusals).toEqual(["redirected"]);
  });

  test("passes a body of the limit through and cuts off a larger one", async () => {
    const body = (bytes: number) => () =>
      new Response(new Uint8Array(bytes), { status: 201, headers: { "x-kept": "1" } });
    const fits = setup([PUBLIC], body(MAX_RESPONSE_BYTES));
    const response = await fits.publicFetch("https://mcp.example.com/");
    expect(response.status).toBe(201);
    expect(response.headers.get("x-kept")).toBe("1");
    expect((await response.arrayBuffer()).byteLength).toBe(MAX_RESPONSE_BYTES);
    expect(fits.refusals).toEqual([]);

    const exceeds = setup([PUBLIC], body(MAX_RESPONSE_BYTES + 1));
    const cut = await exceeds.publicFetch("https://mcp.example.com/");
    expect(await refusalOf(cut.arrayBuffer())).toBe("response_too_large");
    expect(exceeds.refusals).toEqual(["response_too_large"]);
  });

  test("tries the next address only when the connection was not made", async () => {
    const respond = (code: string) => (url: string) => {
      if (url.includes(PUBLIC.address)) throw codedError(code);
      return new Response("second");
    };
    const refused = setup([PUBLIC, PUBLIC_V6], respond("ECONNREFUSED"));
    expect(await (await refused.publicFetch("https://mcp.example.com/")).text()).toBe("second");
    expect(refused.sent.map(({ url }) => url)).toEqual([
      "https://93.184.215.14/",
      "https://[2606:4700::6812:1]/",
    ]);

    const down = setup([PUBLIC, PUBLIC_V6], () => {
      throw codedError("ECONNREFUSED");
    });
    await expect(down.publicFetch("https://mcp.example.com/")).rejects.toThrow("ECONNREFUSED");
    expect(down.sent).toHaveLength(2);

    // The server may have received the request before the reset.
    const reset = setup([PUBLIC, PUBLIC_V6], respond("ECONNRESET"));
    await expect(reset.publicFetch("https://mcp.example.com/")).rejects.toThrow("ECONNRESET");
    expect(reset.sent).toHaveLength(1);
  });

  test("stops waiting for the resolver when the caller aborts", async () => {
    const publicFetch = createPublicFetch({ resolve: () => new Promise(() => {}) });
    const controller = new AbortController();
    const pending = publicFetch("https://mcp.example.com/", { signal: controller.signal });
    controller.abort(new Error("stopped"));
    await expect(pending).rejects.toThrow("stopped");
  });
});

describe("a server that drops the connection after it received a POST", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
  });

  test("receives the request once", async () => {
    let received = 0;
    server = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (data) => {
        const text = data.toString();
        if (!text.startsWith("POST")) return;
        received++;
        if (text.includes("drop")) socket.destroy();
        else socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      });
    });
    const { promise, resolve } = Promise.withResolvers<number>();
    server.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      if (address && typeof address === "object") resolve(address.port);
    });
    const url = `http://127.0.0.1:${await promise}/`;
    const publicFetch = createPublicFetch({ allowPrivate: true });
    // The first request would leave a connection to reuse if connections were pooled.
    expect(await (await publicFetch(url, { method: "POST", body: "first" })).text()).toBe("ok");
    await expect(publicFetch(url, { method: "POST", body: "drop" })).rejects.toMatchObject({
      code: "ECONNRESET",
    });
    await Bun.sleep(100);
    expect(received).toBe(2);
  });
});
