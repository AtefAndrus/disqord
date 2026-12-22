import type { Database } from "bun:sqlite";
import type { GuildSettings } from "../../types";
import type { ScopedSettings, ScopedSettingsTarget } from "../../types/settings";

type Target = Exclude<ScopedSettingsTarget, { scope: "guild" }>;

export class ScopedSettingsRepository {
  constructor(
    private readonly db: Database,
    private readonly withGuild: <T>(guildId: string, mutate: (guild: GuildSettings) => T) => T,
  ) {}

  find(guildId: string, target: Target): ScopedSettings | null {
    const table = target.scope === "channel" ? "channel_settings" : "user_settings";
    const column = target.scope === "channel" ? "channel_id" : "user_id";
    const id = target.scope === "channel" ? target.channelId : target.userId;
    return this.db
      .query<ScopedSettings, [string, string]>(
        `SELECT model, image_model AS imageModel, system_prompt AS systemPrompt, llm_params AS llmParams, version
         FROM ${table} WHERE guild_id = ? AND ${column} = ?`,
      )
      .get(guildId, id);
  }

  update(
    guildId: string,
    target: Target,
    mutate: (
      current: ScopedSettings,
      guild: GuildSettings,
    ) => Partial<Omit<ScopedSettings, "version">>,
  ): void {
    this.withGuild(guildId, (guild) => {
      const current = this.find(guildId, target) ?? {
        model: null,
        imageModel: null,
        systemPrompt: null,
        llmParams: null,
        version: 0,
      };
      const next = { ...current, ...mutate(current, guild), version: current.version + 1 };
      const id = target.scope === "channel" ? target.channelId : target.userId;
      const table = target.scope === "channel" ? "channel_settings" : "user_settings";
      const column = target.scope === "channel" ? "channel_id" : "user_id";
      const conflict = target.scope === "channel" ? "channel_id" : "guild_id, user_id";
      const result = this.db
        .query(
          `INSERT INTO ${table} (guild_id, ${column}, model, image_model, system_prompt, llm_params, version)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(${conflict}) DO UPDATE SET
           model = excluded.model, image_model = excluded.image_model, system_prompt = excluded.system_prompt,
           llm_params = excluded.llm_params, version = excluded.version
         WHERE ${table}.guild_id = excluded.guild_id`,
        )
        .run(
          guildId,
          id,
          next.model,
          next.imageModel,
          next.systemPrompt,
          next.llmParams,
          next.version,
        );
      if (result.changes === 0) throw new Error("Channel settings belong to another guild");
    });
  }

  deleteForGuild(guildId: string): void {
    this.db.query("DELETE FROM channel_settings WHERE guild_id = ?").run(guildId);
    this.db.query("DELETE FROM user_settings WHERE guild_id = ?").run(guildId);
  }
}
