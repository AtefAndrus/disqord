import { type Client, Events } from "discord.js";
import packageJson from "../package.json";
import { createAdminHandlers } from "./http/adminEndpoints";
import type { IReplyReportService } from "./services/replyReportService";
import type { LogFileWriter } from "./utils/logFile";
import { logger } from "./utils/logger";

export interface HealthStatus {
  status: "ok" | "unhealthy";
  discord: {
    connected: boolean;
    ping: number | null;
  };
  uptime: number;
  /** デプロイ後の確認で、新しい版のプロセスに切り替わったかを見分けるのに使う。 */
  version: string;
  /**
   * HTTP サーバーの起動時刻。DB の初期化と Discord へのログインの後なので、プロセスの起動より遅い。
   * デプロイ後の確認は、これがデプロイ前に読んだ `now` より後のプロセスだけを新しいとみなす。遅い側にずれても誤判定しない。
   */
  startedAt: string;
  /** 応答した時点のサーバーの時刻。デプロイ後の確認が、ランナーの時計を使わずに新旧のプロセスを見分ける基準にする。 */
  now: string;
}

/**
 * Follows each shard's Gateway connection from its events, because neither
 * `isReady()` nor a shard's `status` tells: the manager's status never leaves
 * Ready after the first ready, and a guild-wait timer started by a shard's last
 * READY sets the shard's status back to Ready after the connection has closed,
 * whether discord.js reconnects it or gives it up. The timer sends no packet, so
 * a shard counts as connected again only on a READY or RESUMED dispatch.
 * Call it before `login()`, or events of the first connection are missed.
 */
export function trackGatewayConnection(client: Client): () => boolean {
  const connected = new Map<number, boolean>();
  client.on(Events.Raw, (packet: { t?: string | null }, shardId: number) => {
    if (packet.t === "READY" || packet.t === "RESUMED") connected.set(shardId, true);
  });
  const lose = (shardId: number): void => {
    connected.set(shardId, false);
  };
  client.on(Events.ShardReconnecting, lose);
  client.on(Events.ShardDisconnect, (_event, shardId) => lose(shardId));
  return () =>
    client.isReady() &&
    client.ws.shards.size > 0 &&
    client.ws.shards.every((shard) => connected.get(shard.id) === true);
}

export interface HttpServerOptions {
  oauthCallback?: (request: Request) => Promise<Response>;
  client: Client;
  /** From `trackGatewayConnection`, called before `login()`. */
  isGatewayConnected: () => boolean;
  port: number;
  adminApiSecret?: string;
  logFileWriter?: LogFileWriter;
  replyReports?: IReplyReportService;
}

export function startHttpServer(options: HttpServerOptions): ReturnType<typeof Bun.serve> {
  const { client, port, adminApiSecret, logFileWriter, isGatewayConnected } = options;
  const startTime = Date.now();

  const adminHandlers = createAdminHandlers({
    adminApiSecret,
    logFileWriter,
    replyReports: options.replyReports,
  });
  const routes: Bun.Serve.Routes<unknown, string> = {
    "/admin/metrics": (req) => adminHandlers.handleAdminMetrics(req),
    "/admin/logs": (req) => adminHandlers.handleAdminLogs(req),
    "/admin/reports": (req) => adminHandlers.handleAdminReports(req),
    "/admin/reports/conversation": (req, server) => {
      server.timeout(req, 30);
      return adminHandlers.handleAdminReportConversation(req);
    },
  };
  const callback = options.oauthCallback;
  if (callback)
    routes["/auth/callback"] = (req, server) => {
      if (req.method !== "GET")
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
      server.timeout(req, 30);
      return callback(req);
    };

  const server = Bun.serve({
    port,
    routes,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/health") {
        const isConnected = isGatewayConnected();
        const ping = client.ws.ping;

        const healthStatus: HealthStatus = {
          status: isConnected ? "ok" : "unhealthy",
          discord: {
            connected: isConnected,
            ping: ping >= 0 ? ping : null,
          },
          uptime: Math.floor((Date.now() - startTime) / 1000),
          version: packageJson.version,
          startedAt: new Date(startTime).toISOString(),
          now: new Date().toISOString(),
        };

        return new Response(JSON.stringify(healthStatus), {
          status: isConnected ? 200 : 503,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  logger.info("HTTP server started", { port });
  return server;
}
