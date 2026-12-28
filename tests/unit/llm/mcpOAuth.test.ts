import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { McpClient } from "../../../src/llm/mcpClient";
import {
  MCP_CALLBACK_URL,
  McpOAuth,
  McpOAuthError,
  type McpOAuthGrant,
} from "../../../src/llm/mcpOAuth";
import { type FakeAuthServer, startFakeAuthServer } from "../../helpers/fakeAuthServer";

const anywhere = (): boolean => true;
const oauth = new McpOAuth();
let auth: FakeAuthServer;
beforeEach(() => {
  auth = startFakeAuthServer();
});
afterEach(() => auth.stop());

function prepare(allowsPrivate: (url: string) => boolean = anywhere): Promise<McpOAuthGrant> {
  const resourceMetadataUrl = new URL("/meta", auth.mcp.url);
  return oauth.prepare(auth.mcp.url, { resourceMetadataUrl, scope: "notes" }, allowsPrivate);
}

async function failureOf(promise: Promise<unknown>): Promise<McpOAuthError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof McpOAuthError)) throw new Error("unexpected outcome", { cause: error });
  expect(Bun.inspect(error)).not.toContain("private detail");
  return error;
}

test("a refused connection says where to sign in", async () => {
  const error = await new McpClient().open({ url: auth.mcp.url, allowPrivate: true }).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({
    failure: "unauthorized",
    challenge: { resourceMetadataUrl: new URL("/meta", auth.mcp.url), scope: "notes" },
  });
});

describe("prepare", () => {
  test("registers a public client that may refresh, and asks for the resource", async () => {
    auth.metadata = { scopes_supported: ["notes", "offline_access"] };
    const grant = await prepare();
    expect(auth.registrations).toEqual([
      {
        client_name: "disqord",
        redirect_uris: [MCP_CALLBACK_URL],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "native",
        scope: "notes offline_access",
      },
    ]);
    expect(grant).toMatchObject({ client: { client_id: "client-1" }, resource: auth.mcp.url });

    const first = await oauth.authorize(grant);
    const query = Object.fromEntries(new URL(first.url).searchParams);
    expect(query).toMatchObject({
      client_id: "client-1",
      redirect_uri: MCP_CALLBACK_URL,
      resource: auth.mcp.url,
      scope: "notes offline_access",
      state: first.state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(first.codeVerifier).digest("base64url"),
    });
    const second = await oauth.authorize(grant);
    expect(second.state).not.toBe(first.state);
    expect(second.codeVerifier).not.toBe(first.codeVerifier);
  });

  test("takes the scopes of the resource when the refusal names none", async () => {
    auth.resource = { scopes_supported: ["a", "b"] };
    const resourceMetadataUrl = new URL("/meta", auth.mcp.url);
    expect(await oauth.prepare(auth.mcp.url, { resourceMetadataUrl }, anywhere)).toMatchObject({
      scope: "a b",
    });
    auth.resource = {};
    const grant = await oauth.prepare(auth.mcp.url, { resourceMetadataUrl }, anywhere);
    expect(grant.scope).toBeUndefined();
  });

  test("accepts a resource that covers the server, and refuses any other", async () => {
    auth.resource = { resource: new URL("/", auth.mcp.url).href };
    expect(await prepare()).toMatchObject(auth.resource);
    for (const resource of ["https://other.example/mcp", `${auth.mcp.url}/other`]) {
      auth.resource = { resource };
      expect((await failureOf(prepare())).failure).toBe("signin_unsupported");
    }
    expect(auth.registrations).toHaveLength(1);
  });

  test.each([
    ["no registration", { registration_endpoint: undefined }],
    ["no PKCE", { code_challenge_methods_supported: undefined }],
    ["plain PKCE alone", { code_challenge_methods_supported: ["plain"] }],
    ["no issuer in the answer", { authorization_response_iss_parameter_supported: undefined }],
    ["another issuer", { issuer: "https://other.example" }],
    ["an HTTP page", { authorization_endpoint: "http://auth.example/authorize" }],
    ["an HTTP token endpoint", { token_endpoint: "http://auth.example/token" }],
    ["an HTTP registration", { registration_endpoint: "http://auth.example/register" }],
  ])("refuses a server with %s before registering", async (_name, metadata) => {
    auth.metadata = metadata;
    expect((await failureOf(prepare())).failure).toBe("signin_unsupported");
    expect(auth.registrations).toEqual([]);
  });

  test("tells a server without sign-in from one that fails for now", async () => {
    const resourceMetadataUrl = new URL("/none", auth.url);
    expect(
      await failureOf(oauth.prepare(auth.mcp.url, { resourceMetadataUrl }, anywhere)),
    ).toMatchObject({ failure: "signin_unsupported", status: 404 });
    auth.metadata = { registration_endpoint: `${auth.url}/token` };
    auth.answer = () => new Response("private detail", { status: 503 });
    expect(await failureOf(prepare())).toMatchObject({ failure: "signin_failed", status: 503 });
  });

  test("lifts no restriction for a URL that the operator did not list", async () => {
    const { origin } = new URL(auth.mcp.url);
    // The authorization server is on another port, so it is held to the rules of any other host.
    expect((await failureOf(prepare((url) => new URL(url).origin === origin))).failure).toBe(
      "invalid_url",
    );
    expect(auth.registrations).toEqual([]);
  });
});

describe("tokens", () => {
  const answer = { code: "code", codeVerifier: "verifier" };

  test("are exchanged for the code, and refreshed for the same resource", async () => {
    const grant = await prepare();
    expect(await oauth.exchange(grant, { ...answer, iss: auth.url }, anywhere)).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresInSeconds: 3600,
    });
    expect((await oauth.refresh(grant, "refresh-1", anywhere)).refreshToken).toBe("refresh-2");
    const common = { client_id: "client-1", resource: auth.mcp.url };
    expect(auth.tokenRequests).toEqual([
      {
        ...common,
        grant_type: "authorization_code",
        code: "code",
        code_verifier: "verifier",
        redirect_uri: MCP_CALLBACK_URL,
      },
      { ...common, grant_type: "refresh_token", refresh_token: "refresh-1" },
    ]);
  });

  test("send no code to a server other than the one that answered", async () => {
    const grant = await prepare();
    await failureOf(oauth.exchange(grant, { ...answer, iss: "https://other.example" }, anywhere));
    expect(auth.tokenRequests).toEqual([]);
  });

  test.each([
    ["invalid_grant", "signin_failed", "signin_rejected"],
    ["invalid_client", "signin_rejected", "signin_rejected"],
    ["unauthorized_client", "signin_unsupported", "signin_rejected"],
    ["invalid_request", "signin_failed", "signin_failed"],
  ] as const)(
    "after %s, an exchange is %s and a refresh is %s",
    async (error, exchanged, refreshed) => {
      const grant = await prepare();
      auth.answer = () =>
        Response.json({ error, error_description: "private detail" }, { status: 400 });
      expect(
        await failureOf(oauth.exchange(grant, { ...answer, iss: auth.url }, anywhere)),
      ).toMatchObject({ failure: exchanged, status: 400 });
      expect(await failureOf(oauth.refresh(grant, "r", anywhere))).toMatchObject({
        failure: refreshed,
        status: 400,
      });
      expect(auth.tokenRequests).toHaveLength(2);
    },
  );

  test("a refresh without an answer is sent once more, and one with an answer is not", async () => {
    const quick = new McpOAuth({}, 100);
    const grant = await prepare();
    let requests = 0;
    auth.answer = async () => {
      requests += 1;
      if (requests === 1) await Bun.sleep(400);
      return Response.json({ access_token: "late", token_type: "Bearer" });
    };
    expect(await quick.refresh(grant, "r", anywhere)).toEqual({
      accessToken: "late",
      refreshToken: "r",
    });
    expect(auth.tokenRequests.map(({ refresh_token }) => refresh_token)).toEqual(["r", "r"]);

    auth.answer = async () => {
      await Bun.sleep(400);
      return new Response();
    };
    expect((await failureOf(quick.refresh(grant, "r", anywhere))).failure).toBe("signin_failed");
    expect(auth.tokenRequests).toHaveLength(4);

    auth.answer = () => new Response("private detail", { status: 503 });
    expect((await failureOf(oauth.refresh(grant, "r", anywhere))).failure).toBe("signin_failed");
    expect(auth.tokenRequests).toHaveLength(5);
  });

  test.each([429, 503])(
    "a failure with status %i ends nothing, whatever its body says",
    async (status) => {
      const grant = await prepare();
      for (const error of ["invalid_grant", "invalid_client", "unauthorized_client"]) {
        auth.answer = () => Response.json({ error }, { status });
        const failure = { failure: "signin_failed", status };
        expect(await failureOf(oauth.refresh(grant, "r", anywhere))).toMatchObject(failure);
        expect(
          await failureOf(oauth.exchange(grant, { ...answer, iss: auth.url }, anywhere)),
        ).toMatchObject(failure);
      }
    },
  );
});
