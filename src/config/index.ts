import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { envVarDefinitions } from "./envVars";

function envDefault(name: string): string {
  const def = envVarDefinitions.find((v) => v.name === name)?.default;
  if (!def) {
    throw new Error(`Default value for ${name} not found in envVarDefinitions`);
  }
  return def;
}

export function normalizeFxtwitterApiBase(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("FXTWITTER_API_BASE must be a valid URL");
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    /[?#]/u.test(value)
  ) {
    throw new Error("FXTWITTER_API_BASE must use http(s) without query, fragment, or userinfo");
  }

  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}`;
}

/** The origins of `MCP_PRIVATE_ORIGINS` by guild ID. Throws on an entry it cannot read. */
function parsePrivateOrigins(value: string): Map<string, Set<string>> {
  const origins = new Map<string, Set<string>>();
  for (const entry of value.split(",").map((part) => part.trim())) {
    if (!entry) continue;
    const [, guildId, origin] = /^(\d+)=(https?:\/\/[^/?#@]+)\/?$/.exec(entry) ?? [];
    if (!guildId || !origin) throw new Error("Invalid entry");
    const guild = origins.get(guildId) ?? new Set();
    origins.set(guildId, guild.add(new URL(origin).origin));
  }
  return origins;
}

/**
 * A full host name and nothing else. OpenRouter's allowlist takes globs, and
 * `*.*` opens almost every public host just as `*` does, so no `*` is accepted.
 */
const HOST_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** OpenRouter's limit on `allowed_domains` (`ContainerNetworkPolicy` in openapi.json). */
const MAX_ALLOWED_HOSTS = 50;
/** The confirmation in the config panel lists every host in a message of at most 4,000 characters. */
const MAX_ALLOWED_HOSTS_CHARS = 3_000;

/**
 * Load .env file manually.
 * Bun's automatic .env loading doesn't work reliably with `bun run` commands.
 * See: https://github.com/oven-sh/bun/issues/23962
 */
function loadEnvFile(): void {
  const envFiles = [".env.local", ".env"];

  for (const envFile of envFiles) {
    if (!existsSync(envFile)) continue;

    try {
      const content = readFileSync(envFile, "utf-8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;

        const eqIndex = trimmed.indexOf("=");
        if (eqIndex === -1) continue;

        const key = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();

        // Remove surrounding quotes
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")) ||
          (value.startsWith("`") && value.endsWith("`"))
        ) {
          value = value.slice(1, -1);
        }

        // Don't override existing non-empty env vars
        if (!process.env[key]) {
          process.env[key] = value;
        }
      }
    } catch {
      // File can't be read, skip silently
    }
  }
}

// Load .env file before config validation
loadEnvFile();

const configSchema = z.object({
  encryptionKey: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional(),
  allowUnauthenticated: z.enum(["true", "false"]).transform((value) => value === "true"),
  oauthCallbackUrl: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        (url.protocol === "https:" ||
          (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) &&
        !url.username &&
        !url.password &&
        !/[?#]/u.test(value)
      );
    }, "OAUTH_CALLBACK_URL must use https or localhost http without userinfo, query, or fragment")
    .optional(),
  discordToken: z.string().min(1),
  openRouterApiKey: z.string().min(1),
  nodeEnv: z.enum(["development", "production"]).default("development"),
  databasePath: z.string().default("data/disqord.db"),
  applicationId: z.string().min(1),
  defaultModel: z.string().min(1),
  healthPort: z.coerce.number().int().min(1).max(65535).default(3000),
  adminApiSecret: z.string().optional(),
  logDir: z.string().optional(),
  replyGateThreshold: z.coerce.number().min(0).max(1),
  logMaxBytes: z.coerce.number().int().min(1024).default(10_485_760),
  // The values of OpenRouter's WebSearchEngineEnum. A typo fails at startup
  // instead of as an HTTP 400 on every search-enabled reply.
  webSearchEngine: z.enum(["perplexity", "exa", "parallel", "native", "auto", "firecrawl"]),
  imageGenerationEnabled: z.enum(["true", "false"]).transform((value) => value === "true"),
  imageGenerationModel: z.string().min(1),
  transcriptionZdrRequired: z.enum(["true", "false"]).transform((value) => value === "true"),
  codeExecutionEnabled: z.enum(["true", "false"]).transform((value) => value === "true"),
  codeExecutionAllowedDomains: z
    .string()
    .transform((value) => value.split(",").map((host) => host.trim().toLowerCase()))
    .refine(
      (hosts) => hosts.every((host) => HOST_NAME.test(host)),
      "CODE_EXECUTION_ALLOWED_DOMAINS must be a comma-separated list of exact host names, without wildcard, scheme, path, or port",
    )
    .refine(
      (hosts) =>
        hosts.length <= MAX_ALLOWED_HOSTS && hosts.join(",").length <= MAX_ALLOWED_HOSTS_CHARS,
      `CODE_EXECUTION_ALLOWED_DOMAINS must hold at most ${MAX_ALLOWED_HOSTS} hosts and ${MAX_ALLOWED_HOSTS_CHARS} characters`,
    ),
  mcpEnabled: z.enum(["true", "false"]).transform((value) => value === "true"),
  mcpPrivateOrigins: z.string().transform((value, ctx) => {
    try {
      return parsePrivateOrigins(value);
    } catch {
      ctx.addIssue({
        code: "custom",
        message:
          "MCP_PRIVATE_ORIGINS must be a comma-separated list of <guild ID>=<http(s) origin without a path>",
      });
      return z.NEVER;
    }
  }),
  fxtwitterApiBase: z.string().transform((value, ctx) => {
    try {
      return normalizeFxtwitterApiBase(value);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid FXTWITTER_API_BASE",
      });
      return z.NEVER;
    }
  }),
  e2eTesterBotId: z.string().regex(/^\d+$/).optional(),
});

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(): AppConfig {
  const parsed = configSchema.parse({
    encryptionKey: process.env.ENCRYPTION_KEY || undefined,
    allowUnauthenticated: process.env.ALLOW_UNAUTHENTICATED ?? "true",
    oauthCallbackUrl: process.env.OAUTH_CALLBACK_URL || undefined,
    discordToken: process.env.DISCORD_TOKEN,
    openRouterApiKey: process.env.OPENROUTER_API_KEY,
    nodeEnv: process.env.NODE_ENV ?? "development",
    databasePath: process.env.DATABASE_PATH ?? "data/disqord.db",
    applicationId: process.env.DISCORD_APPLICATION_ID,
    defaultModel: process.env.DEFAULT_MODEL ?? envDefault("DEFAULT_MODEL"),
    healthPort: process.env.HEALTH_PORT,
    adminApiSecret: process.env.ADMIN_API_SECRET,
    logDir: process.env.LOG_DIR,
    logMaxBytes: process.env.LOG_MAX_BYTES,
    webSearchEngine: process.env.WEB_SEARCH_ENGINE || envDefault("WEB_SEARCH_ENGINE"),
    codeExecutionEnabled:
      process.env.CODE_EXECUTION_ENABLED || envDefault("CODE_EXECUTION_ENABLED"),
    codeExecutionAllowedDomains:
      process.env.CODE_EXECUTION_ALLOWED_DOMAINS || envDefault("CODE_EXECUTION_ALLOWED_DOMAINS"),
    replyGateThreshold: process.env.REPLY_GATE_THRESHOLD || envDefault("REPLY_GATE_THRESHOLD"),
    imageGenerationEnabled:
      process.env.IMAGE_GENERATION_ENABLED || envDefault("IMAGE_GENERATION_ENABLED"),
    imageGenerationModel:
      process.env.IMAGE_GENERATION_MODEL || envDefault("IMAGE_GENERATION_MODEL"),
    transcriptionZdrRequired:
      process.env.TRANSCRIPTION_ZDR_REQUIRED || envDefault("TRANSCRIPTION_ZDR_REQUIRED"),
    mcpEnabled: process.env.MCP_ENABLED || envDefault("MCP_ENABLED"),
    mcpPrivateOrigins: process.env.MCP_PRIVATE_ORIGINS ?? "",
    fxtwitterApiBase: process.env.FXTWITTER_API_BASE || envDefault("FXTWITTER_API_BASE"),
    // Dropped before validation rather than checked by each reader: a
    // production bot must never answer another bot, and a malformed value of
    // a setting production ignores must not stop it from starting either.
    e2eTesterBotId:
      process.env.NODE_ENV === "production"
        ? undefined
        : process.env.E2E_TESTER_BOT_ID || undefined,
  });

  if (!parsed.encryptionKey && (!parsed.allowUnauthenticated || parsed.oauthCallbackUrl))
    throw new Error(
      "ENCRYPTION_KEY is required for ALLOW_UNAUTHENTICATED=false or OAUTH_CALLBACK_URL",
    );
  return parsed;
}
