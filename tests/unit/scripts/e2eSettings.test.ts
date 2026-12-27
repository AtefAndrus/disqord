import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCENARIOS } from "../../../scripts/e2e/scenarios";
import {
  applySettings,
  columnOf,
  requiredSettings,
  type ScenarioSettings,
  settingProblems,
} from "../../../scripts/e2e/settings";
import { GuildSettingsRepository } from "../../../src/db/repositories/guildSettings";
import { applyMigrations } from "../../../src/db/schema";
import { CONFIG_SWITCHES, type ConfigSwitch } from "../../../src/utils/configPanel";

let directory: string;
let databasePath: string;
let db: Database;
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "disqord-e2e-settings-"));
  databasePath = join(directory, "bot.db");
  db = new Database(databasePath);
  db.run("PRAGMA synchronous = OFF");
  applyMigrations(db);
  db.run(
    "INSERT INTO guild_settings (guild_id, default_model, show_llm_details, free_models_only) VALUES ('guild', 'm', 0, 1), ('other', 'm', 0, 1)",
  );
  log = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

const row = (guildId = "guild"): Record<string, unknown> | null =>
  db
    .query<Record<string, unknown>, [string]>("SELECT * FROM guild_settings WHERE guild_id=?")
    .get(guildId);
const problems = (
  required: ScenarioSettings,
  deployment: { imageGenerationEnabled?: boolean; codeExecutionEnabled?: boolean } = {},
): Promise<string[]> =>
  settingProblems(
    "channel",
    async () => Response.json({ guild_id: "guild" }),
    { databasePath, testerBotId: "tester", ...deployment },
    required,
  );

test("every switch of the panel has the column that the bot reads it from", async () => {
  const repository = new GuildSettingsRepository(db, "m");
  for (const key of Object.keys(CONFIG_SWITCHES) as ConfigSwitch[]) {
    const { field } = CONFIG_SWITCHES[key];
    for (const enabled of [true, false]) {
      db.query(`UPDATE guild_settings SET ${columnOf(key)}=? WHERE guild_id='guild'`).run(
        Number(enabled),
      );
      expect((await repository.findByGuildId("guild"))?.[field]).toBe(enabled);
    }
  }
});

describe("requiredSettings", () => {
  test("merges the scenarios, and every run needs the usage footer", () => {
    expect(requiredSettings([])).toEqual({ llm_details: true });
    expect(
      requiredSettings([
        { name: "a", settings: { history: true } },
        { name: "b", settings: { history: true, free_only: false } },
        { name: "c" },
      ]),
    ).toEqual({ llm_details: true, history: true, free_only: false });
  });

  test("refuses scenarios that need opposite values", () => {
    expect(() =>
      requiredSettings([
        { name: "a", settings: { history: true } },
        { name: "b", settings: { history: false } },
      ]),
    ).toThrow("b needs 会話履歴 off");
  });

  test("each scenario declares what it cannot run without, and all but the MCP ones can run together", () => {
    const history = { history: true };
    const reaction = { discord_tools: true, history: true, free_only: false };
    const poll = { history: true, discord_tools: true };
    const mcp = { history: false };
    expect(
      Object.fromEntries(
        SCENARIOS.filter(({ settings }) => settings).map(({ name, settings }) => [name, settings]),
      ),
    ).toEqual({
      tweet: { twitter_expand: true },
      "cron-search": { cron: true, web_search: true },
      cron: { cron: true },
      mcp,
      "mcp-card": mcp,
      "discord-info": history,
      "message-search": { history: true, message_search: true },
      "reaction-only-answer": reaction,
      "reaction-only": reaction,
      "discord-tools": { discord_tools: true },
      "poll-create": poll,
      "poll-recall": poll,
      "history-tweet": { history: true, twitter_expand: true },
      "bot-reply-embed": history,
      "bot-reply-v2": history,
      "bot-reply-tweet": { history: true, twitter_expand: true },
      "image-generate": { image_generation: true },
      "code-execution": { code_execution: true },
      search: { web_search: true },
      "search-recall": history,
      fetch: { web_search: true },
      reasoning: { reasoning_display: true, history: true },
      "history-set": history,
      "history-recall": history,
      "math-set": history,
      "math-recall": history,
      "history-window": history,
      "message-ref": history,
      "read-earlier": history,
      "view-attachment": history,
      "view-image": history,
      audio: { transcription: true, free_only: false },
      "voice-history": { history: true, transcription: true, free_only: false },
    });
    const isMcp = ({ name }: { name: string }): boolean => name in { mcp, "mcp-card": mcp };
    expect(() => requiredSettings(SCENARIOS.filter((one) => !isMcp(one)))).not.toThrow();
    expect(() => requiredSettings(SCENARIOS.filter(isMcp))).not.toThrow();
  });
});

describe("applySettings", () => {
  test("switches only what the run needs in its guild, and puts it back once", () => {
    const before = row();
    db.run(
      "UPDATE guild_settings SET show_llm_details=1, history_enabled=1 WHERE guild_id='other'",
    );
    const other = row("other");
    const restore = applySettings(databasePath, "guild", {
      llm_details: true,
      history: true,
      free_only: false,
      twitter_expand: true,
    });
    expect(row()).toEqual({
      ...before,
      show_llm_details: 1,
      history_enabled: 1,
      free_models_only: 0,
    });
    // A setting that the run did not switch keeps a change made while it ran.
    db.run("UPDATE guild_settings SET twitter_expand_enabled=0 WHERE guild_id='guild'");
    restore();
    expect(row()).toEqual({ ...before, twitter_expand_enabled: 0 });
    expect(row("other")).toEqual(other);
    db.run("UPDATE guild_settings SET history_enabled=1 WHERE guild_id='guild'");
    restore();
    expect(row()?.history_enabled).toBe(1);
  });

  test("adds a column that a database from before the migration lacks", () => {
    db.run("ALTER TABLE guild_settings DROP COLUMN transcription_enabled");
    applySettings(databasePath, "guild", { transcription: true });
    expect(row()?.transcription_enabled).toBe(1);
  });

  test("leaves cron off while the guild has jobs of its own", () => {
    const addJob = (guildId: string, status: string): void => {
      db.query(
        "INSERT INTO cron_jobs (guild_id, channel_id, user_id, name, prompt, kind, expr, status, next_run_at, created_at, updated_at) VALUES (?, 'c', 'u', 'morning', 'p', 'cron', '0 9 * * *', ?, 1, 1, 1)",
      ).run(guildId, status);
    };
    addJob("other", "active");
    addJob("guild", "paused");
    const restore = applySettings(databasePath, "guild", { cron: true });
    expect(row()?.cron_enabled).toBe(1);
    expect(log).toHaveBeenLastCalledWith("  settings: 定期実行 on for this run");
    restore();
    addJob("guild", "active");
    log.mockClear();
    expect(() => applySettings(databasePath, "guild", { history: true, cron: true })).toThrow(
      "3 morning",
    );
    expect(row()).toMatchObject({ cron_enabled: 0, history_enabled: 0 });
    expect(log).not.toHaveBeenCalled();
    // The jobs already run in this guild, so the run changes nothing for them.
    db.run("UPDATE guild_settings SET cron_enabled=1 WHERE guild_id='guild'");
    expect(() => applySettings(databasePath, "guild", { cron: true })).not.toThrow();
  });

  test("names the values to set by hand when they cannot be put back", () => {
    const restore = applySettings(databasePath, "guild", { history: true });
    const moved = `${databasePath}.moved`;
    renameSync(databasePath, moved);
    restore();
    expect(existsSync(databasePath)).toBe(false);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("set history_enabled=0"));
    renameSync(moved, databasePath);
    restore();
    expect(row()?.history_enabled).toBe(0);
  });
});

describe("settingProblems", () => {
  test("names each setting that differs, in either direction", async () => {
    const required = { llm_details: true, history: true, free_only: false };
    expect(await problems(required)).toEqual([
      expect.stringContaining("LLM 詳細表示 is off"),
      expect.stringMatching(/会話履歴 is off .*\/config → 機能 → 会話履歴/u),
      expect.stringContaining("無料モデル限定 is on"),
    ]);
    applySettings(databasePath, "guild", required);
    expect(await problems(required)).toEqual([]);
  });

  test("names the deployment's switch for images and code", async () => {
    const required = { image_generation: true, code_execution: true };
    applySettings(databasePath, "guild", required);
    expect(await problems(required)).toEqual([
      expect.stringContaining("IMAGE_GENERATION_ENABLED=true"),
      expect.stringContaining("CODE_EXECUTION_ENABLED=true"),
    ]);
    expect(
      await problems(required, { imageGenerationEnabled: true, codeExecutionEnabled: true }),
    ).toEqual([]);
  });

  test("reads a missing row or column as the bot's default", async () => {
    // A bot of an older version has no column for a newer setting.
    db.run("ALTER TABLE guild_settings DROP COLUMN image_generation_enabled");
    expect(await problems({ image_generation: false })).toEqual([]);
    expect(await problems({ image_generation: true }, { imageGenerationEnabled: true })).toEqual([
      expect.stringContaining("画像生成 is off"),
    ]);
    db.run("DELETE FROM guild_settings");
    expect(await problems({ twitter_expand: true, llm_details: true })).toEqual([]);
    expect(await problems({ history: true })).toEqual([expect.stringContaining("会話履歴 is off")]);
  });

  test("reports a channel that cannot be read instead of failing the run", async () => {
    expect(
      await settingProblems(
        "channel",
        async () => new Response(null, { status: 403 }),
        { databasePath, testerBotId: "tester" },
        { history: true },
      ),
    ).toEqual([expect.stringContaining("403")]);
  });
});
