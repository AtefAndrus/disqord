import { Database } from "bun:sqlite";
import { applyMigrations } from "../../src/db/schema";
import { CONFIG_PAGES, CONFIG_SWITCHES, type ConfigSwitch } from "../../src/utils/configPanel";
import { guildOf, type ScenarioEnv } from "./cron";

type Request = (path: string, init?: RequestInit) => Promise<Response>;

/** The `/config` switches a scenario needs, and whether each has to be on. */
export type ScenarioSettings = Partial<Record<ConfigSwitch, boolean>>;

/** What a guild without a row, or a database of an older bot without the column, behaves as. */
const ON_BY_DEFAULT: ReadonlySet<ConfigSwitch> = new Set(["llm_details", "twitter_expand"]);

const BUSY_TIMEOUT = "PRAGMA busy_timeout = 5000";

/** `GuildSettings.historyEnabled` is stored in `guild_settings.history_enabled`, and so on. */
export function columnOf(key: ConfigSwitch): string {
  return CONFIG_SWITCHES[key].field.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
}

function entries(settings: ScenarioSettings): [ConfigSwitch, boolean][] {
  return Object.entries(settings) as [ConfigSwitch, boolean][];
}

/** The usage footer is how every scenario recognises a finished reply, so all of them need it. */
export function requiredSettings(
  scenarios: readonly { name: string; settings?: ScenarioSettings }[],
): ScenarioSettings {
  const required: ScenarioSettings = { llm_details: true };
  for (const { name, settings } of scenarios)
    for (const [key, enabled] of entries(settings ?? {})) {
      if (required[key] !== undefined && required[key] !== enabled)
        throw new Error(
          `${name} needs ${CONFIG_SWITCHES[key].label} ${enabled ? "on" : "off"}, and another selected scenario needs the opposite; run them separately`,
        );
      required[key] = enabled;
    }
  return required;
}

/** The bot would run them too, wherever they post, and that cannot be undone. */
function refuseActiveJobs(db: Database, guildId: string): void {
  const jobs = db
    .query<{ id: number; name: string }, [string]>(
      "SELECT id, name FROM cron_jobs WHERE guild_id=? AND status='active' ORDER BY id",
    )
    .all(guildId);
  if (jobs.length > 0)
    throw new Error(
      `turning 定期実行 on would also run the guild's own jobs: ${jobs.map(({ id, name }) => `${id} ${name}`).join(", ")}; pause them in this database first (cron_jobs.status='paused')`,
    );
}

/**
 * Switches the guild's settings for the run, before the bot starts. Returns what puts the
 * changed ones back; calling it again does nothing.
 */
export function applySettings(
  databasePath: string,
  guildId: string,
  required: ScenarioSettings,
): () => void {
  const db = new Database(databasePath, { readwrite: true, create: false });
  const changed: [column: string, original: number][] = [];
  const switched: string[] = [];
  try {
    db.run(BUSY_TIMEOUT);
    // The bot has not started yet, so the database can still lack a column.
    applyMigrations(db);
    db.transaction(() => {
      const row = db
        .query<Record<string, number>, [string]>("SELECT * FROM guild_settings WHERE guild_id=?")
        .get(guildId);
      for (const [key, enabled] of entries(required)) {
        const column = columnOf(key);
        const original = row?.[column];
        if (original === undefined || Boolean(original) === enabled) continue;
        if (key === "cron" && enabled) refuseActiveJobs(db, guildId);
        db.query(`UPDATE guild_settings SET ${column}=? WHERE guild_id=?`).run(
          Number(enabled),
          guildId,
        );
        changed.push([column, original]);
        switched.push(`${CONFIG_SWITCHES[key].label} ${enabled ? "on" : "off"}`);
      }
    })();
    for (const change of switched) console.log(`  settings: ${change} for this run`);
  } finally {
    db.close();
  }
  return () => {
    if (changed.length === 0) return;
    const assignments = changed.map(([column, original]) => `${column}=${original}`).join(", ");
    try {
      const restored = new Database(databasePath, { readwrite: true, create: false });
      try {
        restored.run(BUSY_TIMEOUT);
        restored.query(`UPDATE guild_settings SET ${assignments} WHERE guild_id=?`).run(guildId);
      } finally {
        restored.close();
      }
      changed.length = 0;
    } catch (error) {
      console.log(
        `  settings: not restored (${error instanceof Error ? error.message : error}); set ${assignments} for guild ${guildId} in ${databasePath}`,
      );
    }
  };
}

/** Why the bot under test cannot run a scenario with these settings; never skips a disabled path silently. */
export async function settingProblems(
  channelId: string,
  request: Request,
  env: ScenarioEnv,
  required: ScenarioSettings,
): Promise<string[]> {
  let guildId: string;
  try {
    guildId = await guildOf(channelId, request);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const db = new Database(env.databasePath, { readonly: true });
  let row: Record<string, unknown> | null;
  try {
    row = db
      .query<Record<string, unknown>, [string]>("SELECT * FROM guild_settings WHERE guild_id=?")
      .get(guildId);
  } finally {
    db.close();
  }
  return [
    ...(required.image_generation && !env.imageGenerationEnabled
      ? ["image generation is off for this deployment: set IMAGE_GENERATION_ENABLED=true in .env"]
      : []),
    ...(required.code_execution && !env.codeExecutionEnabled
      ? ["code execution is off for this deployment: set CODE_EXECUTION_ENABLED=true in .env"]
      : []),
    ...entries(required).flatMap(([key, enabled]) => {
      const value = row?.[columnOf(key)];
      if ((value === undefined ? ON_BY_DEFAULT.has(key) : Boolean(value)) === enabled) return [];
      const { label, page } = CONFIG_SWITCHES[key];
      return [
        `${label} is ${enabled ? "off" : "on"} for guild ${guildId} in ${env.databasePath}: turn it ${enabled ? "on" : "off"} under /config → ${CONFIG_PAGES[page]} → ${label}`,
      ];
    }),
  ];
}
