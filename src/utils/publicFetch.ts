import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/** The body of one response, after decompression. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type FetchRefusal = "invalid_url" | "private_address" | "redirected" | "response_too_large";

/** A request or a response that this module stopped. The message holds nothing from the server. */
export class FetchRefusedError extends Error {
  constructor(readonly refusal: FetchRefusal) {
    super(`Refused by the connection limits: ${refusal}`);
    this.name = "FetchRefusedError";
  }
}

const NON_PUBLIC_V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  NON_PUBLIC_V4.addSubnet(network, prefix, "ipv4");

const GLOBAL_UNICAST_V6 = new BlockList();
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");
/** Inside 2000::/3: protocol assignments (Teredo included), documentation, and 6to4, which embeds an IPv4 address. */
const NON_PUBLIC_V6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  NON_PUBLIC_V6.addSubnet(network, prefix, "ipv6");

/**
 * Only 2000::/3 is allowed for IPv6, so loopback, unique local, link-local,
 * multicast, IPv4-mapped, and NAT64 addresses are refused without being listed.
 */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !NON_PUBLIC_V4.check(address, "ipv4");
    case 6:
      return GLOBAL_UNICAST_V6.check(address, "ipv6") && !NON_PUBLIC_V6.check(address, "ipv6");
    default:
      return false;
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type ResolveHost = (host: string) => Promise<ResolvedAddress[]>;

export interface PublicFetchOptions {
  /** Skips the address check and accepts HTTP. For destinations that the operator listed. */
  allowPrivate?: boolean;
  /** Told of every refusal, also of one that ends a body the caller is already reading. */
  onRefused?: (error: FetchRefusedError) => void;
  resolve?: ResolveHost;
  fetch?: (url: string, init: BunFetchRequestInit) => Promise<Response>;
}

const resolveHost: ResolveHost = (host) => lookup(host, { all: true, order: "ipv4first" });

/** Failures before the request leaves, after which another address can be tried. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);

function isNotConnected(error: unknown): boolean {
  return error instanceof Error && "code" in error && NOT_CONNECTED.has(String(error.code));
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function limitBody(response: Response, refuse: (refusal: FetchRefusal) => Error): Response {
  if (!response.body) return response;
  let received = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > MAX_RESPONSE_BYTES) controller.error(refuse("response_too_large"));
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * A `fetch` for a URL that a user entered. It resolves the name itself on every
 * request, refuses the request when any of the addresses is not public, and
 * connects to the address it checked, so that a name whose resolution changes
 * after the check cannot lead elsewhere. TLS still verifies the original name.
 */
export function createPublicFetch({
  allowPrivate = false,
  onRefused,
  resolve = resolveHost,
  fetch: send = fetch,
}: PublicFetchOptions = {}): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const refuse = (refusal: FetchRefusal): FetchRefusedError => {
    const error = new FetchRefusedError(refusal);
    onRefused?.(error);
    return error;
  };
  return async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:"))
      throw refuse("invalid_url");
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const addresses = await abortable(resolve(host), init?.signal);
    if (
      addresses.length === 0 ||
      (!allowPrivate && !addresses.every(({ address }) => isPublicAddress(address)))
    )
      throw refuse("private_address");

    const headers = new Headers(init?.headers);
    headers.set("host", url.host);
    const request: BunFetchRequestInit = {
      ...init,
      headers,
      redirect: "manual",
      // A pooled connection that the server is closing would lose a write without telling whether it arrived.
      keepalive: false,
      ...(isIP(host) === 0 && { tls: { serverName: host } }),
    };
    for (let index = 0; ; index++) {
      const { address, family } = addresses[index];
      const target = new URL(url);
      target.hostname = family === 6 ? `[${address}]` : address;
      try {
        const response = await send(target.href, request);
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          throw refuse("redirected");
        }
        return limitBody(response, refuse);
      } catch (error) {
        if (index === addresses.length - 1 || !isNotConnected(error)) throw error;
      }
    }
  };
}
