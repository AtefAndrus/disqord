import { type FakeMcpOptions, type FakeMcpServer, startFakeMcpServer } from "./fakeMcpServer";

export interface FakeAuthServer {
  url: string;
  /** Fields that replace those of the metadata, read at each request. */
  metadata: Record<string, unknown>;
  /** Fields that replace those of the protected resource's metadata. */
  resource: Record<string, unknown>;
  /** Answers a token request, in place of new tokens. */
  answer?: (form: URLSearchParams) => Response | Promise<Response>;
  registrations: Record<string, unknown>[];
  tokenRequests: Record<string, string>[];
  /** The tokens that the MCP server accepts. */
  accepted: Set<string>;
  mcp: FakeMcpServer;
  stop(): Promise<void>;
}

/**
 * An authorization server and an MCP server that asks for its tokens, each on a local port. Tokens
 * are numbered: `access-1` with `refresh-1`, then `access-2` with `refresh-2`.
 */
export function startFakeAuthServer(options: FakeMcpOptions = {}): FakeAuthServer {
  let issued = 0;
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: fake.url,
          authorization_endpoint: `${fake.url}/authorize`,
          token_endpoint: `${fake.url}/token`,
          registration_endpoint: `${fake.url}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
          ...fake.metadata,
        });
      if (pathname === "/register") {
        const body = (await request.json()) as Record<string, unknown>;
        fake.registrations.push(body);
        return Response.json(
          { ...body, client_id: `client-${fake.registrations.length}` },
          { status: 201 },
        );
      }
      if (pathname === "/token") {
        const form = new URLSearchParams(await request.text());
        fake.tokenRequests.push(Object.fromEntries(form));
        if (fake.answer) return fake.answer(form);
        issued += 1;
        fake.accepted.add(`access-${issued}`);
        return Response.json({
          access_token: `access-${issued}`,
          refresh_token: `refresh-${issued}`,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const mcp = startFakeMcpServer({
    ...options,
    intercept: async (method, request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/meta" || pathname === "/.well-known/oauth-protected-resource/mcp")
        return Response.json({
          resource: mcp.url,
          authorization_servers: [fake.url],
          ...fake.resource,
        });
      const token = request.headers.get("authorization")?.replace("Bearer ", "");
      if (request.method === "POST" && !fake.accepted.has(token ?? ""))
        return new Response("private detail", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${new URL("/meta", mcp.url)}", scope="notes"`,
          },
        });
      return options.intercept?.(method, request);
    },
  });
  const fake: FakeAuthServer = {
    url: `http://127.0.0.1:${http.port}`,
    metadata: {},
    resource: {},
    registrations: [],
    tokenRequests: [],
    accepted: new Set(),
    mcp,
    stop: async () => {
      await Promise.all([http.stop(true), mcp.stop()]);
    },
  };
  return fake;
}

/** The address that the browser ends on after the user approves the page at `url`. */
export function approvedAddress(url: string, changes: Record<string, string | null> = {}): string {
  const { origin, searchParams } = new URL(url);
  const address = new URL(searchParams.get("redirect_uri") ?? "");
  const answer = {
    code: "private-code",
    state: searchParams.get("state"),
    iss: origin,
    ...changes,
  };
  for (const [name, value] of Object.entries(answer))
    if (value !== null) address.searchParams.set(name, value);
  return address.href;
}
