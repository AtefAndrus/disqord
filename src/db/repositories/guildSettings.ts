import type { Database } from "bun:sqlite";
import type { GuildId, GuildSettings } from "../../types";
import { ScopedSettingsRepository } from "./scopedSettings";

/** The columns a settings change may set; ids and timestamps are the repository's. */
export type GuildSettingsChanges = Partial<
  Pick<
    GuildSettings,
    | "defaultModel"
    | "imageModel"
    | "transcriptionModel"
    | "llmParams"
    | "systemPrompt"
    | "freeModelsOnly"
    | "showLlmDetails"
    | "autoReplyChannels"
    | "webSearchEnabled"
    | "reasoningDisplayEnabled"
    | "twitterExpandEnabled"
    | "historyEnabled"
    | "messageSearchEnabled"
    | "discordToolsEnabled"
    | "cronEnabled"
    | "replyGateEnabled"
    | "imageGenerationEnabled"
    | "codeExecutionEnabled"
    | "codeExecutionNetworkEnabled"
    | "transcriptionEnabled"
    | "allowedChannels"
    | "adminRoleId"
    | "releaseAnnounceChannelId"
  >
>;

export interface IGuildSettingsRepository {
  readonly scoped: Pick<ScopedSettingsRepository, "find" | "update">;
  findByGuildId(guildId: GuildId): Promise<GuildSettings | null>;
  /**
   * Creates the guild's row with defaults if it is missing, passes the stored
   * row to `mutate`, and writes back only the fields `mutate` returns, all in
   * one transaction. `mutate` must be synchronous; a throw from it rolls the
   * transaction back (including a row it created) and propagates.
   */
  update(
    guildId: GuildId,
    mutate: (current: GuildSettings) => GuildSettingsChanges,
    updatedBy?: string,
  ): Promise<GuildSettings>;
  delete(guildId: GuildId): Promise<boolean>;
  setHistoryEnabled(guildId: GuildId, enabled: boolean, updatedBy?: string): Promise<GuildSettings>;
}

interface RawGuildSettings {
  guildId: GuildId;
  adminRoleId: string | null;
  releaseAnnounceChannelId: string | null;
  allowedChannels: string | null;
  settingsVersion: number;
  updatedBy: string | null;
  defaultModel: string;
  imageModel: string | null;
  transcriptionModel: string | null;
  llmParams: string | null;
  systemPrompt: string | null;
  freeModelsOnly: number;
  showLlmDetails: number;
  autoReplyChannels: string | null;
  webSearchEnabled: number;
  reasoningDisplayEnabled: number;
  twitterExpandEnabled: number;
  historyEnabled: number;
  messageSearchEnabled: number;
  discordToolsEnabled: number;
  cronEnabled: number;
  replyGateEnabled: number;
  imageGenerationEnabled: number;
  codeExecutionEnabled: number;
  codeExecutionNetworkEnabled: number;
  transcriptionEnabled: number;
  createdAt: string;
  updatedAt: string;
}

export function parseAutoReplyChannels(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rawToGuildSettings(raw: RawGuildSettings): GuildSettings {
  return {
    guildId: raw.guildId,
    adminRoleId: raw.adminRoleId ?? null,
    releaseAnnounceChannelId: raw.releaseAnnounceChannelId ?? null,
    allowedChannels:
      raw.allowedChannels === null ? null : parseAutoReplyChannels(raw.allowedChannels),
    settingsVersion: raw.settingsVersion,
    updatedBy: raw.updatedBy,
    defaultModel: raw.defaultModel,
    imageModel: raw.imageModel,
    transcriptionModel: raw.transcriptionModel,
    llmParams: raw.llmParams,
    systemPrompt: raw.systemPrompt,
    freeModelsOnly: Boolean(raw.freeModelsOnly),
    showLlmDetails: Boolean(raw.showLlmDetails ?? 1),
    autoReplyChannels: parseAutoReplyChannels(raw.autoReplyChannels),
    webSearchEnabled: Boolean(raw.webSearchEnabled),
    reasoningDisplayEnabled: Boolean(raw.reasoningDisplayEnabled),
    twitterExpandEnabled: Boolean(raw.twitterExpandEnabled ?? 1),
    historyEnabled: Boolean(raw.historyEnabled),
    messageSearchEnabled: Boolean(raw.messageSearchEnabled),
    discordToolsEnabled: Boolean(raw.discordToolsEnabled),
    cronEnabled: Boolean(raw.cronEnabled),
    replyGateEnabled: Boolean(raw.replyGateEnabled),
    imageGenerationEnabled: Boolean(raw.imageGenerationEnabled),
    codeExecutionEnabled: Boolean(raw.codeExecutionEnabled),
    codeExecutionNetworkEnabled: Boolean(raw.codeExecutionNetworkEnabled),
    transcriptionEnabled: Boolean(raw.transcriptionEnabled),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

const SELECT_ROW = `SELECT guild_id as guildId, admin_role_id as adminRoleId, default_model as defaultModel, free_models_only as freeModelsOnly,
  show_llm_details as showLlmDetails, auto_reply_channels as autoReplyChannels,
  web_search_enabled as webSearchEnabled, reasoning_display_enabled as reasoningDisplayEnabled,
  twitter_expand_enabled as twitterExpandEnabled,
  history_enabled as historyEnabled, discord_tools_enabled as discordToolsEnabled, cron_enabled as cronEnabled, reply_gate_enabled as replyGateEnabled, image_generation_enabled as imageGenerationEnabled, transcription_enabled as transcriptionEnabled, allowed_channels as allowedChannels,
  code_execution_enabled as codeExecutionEnabled, code_execution_network_enabled as codeExecutionNetworkEnabled,
  settings_version as settingsVersion, updated_by as updatedBy,
  release_announce_channel_id as releaseAnnounceChannelId,
  llm_params as llmParams, system_prompt as systemPrompt, message_search_enabled as messageSearchEnabled,
  image_model as imageModel, transcription_model as transcriptionModel,
  created_at as createdAt, updated_at as updatedAt
  FROM guild_settings WHERE guild_id = ?`;

export class GuildSettingsRepository implements IGuildSettingsRepository {
  readonly scoped: ScopedSettingsRepository;

  /**
   * Read, change, and write run in one synchronous transaction: bun:sqlite
   * does not yield inside it, so no other settings write in this process can
   * interleave, and the read cannot be a stale snapshot. IMMEDIATE takes the
   * write lock at BEGIN, so another connection waits or fails before reading
   * rather than at the write. A read-then-write split across `await`s lost
   * concurrent changes (turning web search back on, dropping a toggle or a
   * channel), which is why nothing here writes a caller's snapshot.
   */
  private readonly updateInTransaction: {
    immediate: (
      guildId: GuildId,
      mutate: (current: GuildSettings) => GuildSettingsChanges,
      updatedBy?: string,
    ) => GuildSettings;
  };

  constructor(
    private readonly db: Database,
    private readonly defaultModel: string,
  ) {
    this.scoped = new ScopedSettingsRepository(db, (guildId, mutate) =>
      this.withGuild(guildId, mutate),
    );
    this.updateInTransaction = this.db.transaction(
      (
        guildId: GuildId,
        mutate: (current: GuildSettings) => GuildSettingsChanges,
        updatedBy?: string,
      ): GuildSettings => {
        const current = this.ensureRow(guildId);
        const changes = mutate(current);
        if (Object.keys(changes).length === 0) return current;
        const next: GuildSettings = {
          ...current,
          ...changes,
          updatedAt: new Date().toISOString(),
          settingsVersion: current.settingsVersion + 1,
          updatedBy: updatedBy ?? null,
        };
        this.writeRow(next);
        return next;
      },
    );
  }

  private withGuild<T>(guildId: GuildId, mutate: (current: GuildSettings) => T): T {
    return this.db.transaction(() => mutate(this.ensureRow(guildId))).immediate();
  }

  async findByGuildId(guildId: GuildId): Promise<GuildSettings | null> {
    return this.readRow(guildId);
  }

  async update(
    guildId: GuildId,
    mutate: (current: GuildSettings) => GuildSettingsChanges,
    updatedBy?: string,
  ): Promise<GuildSettings> {
    return this.updateInTransaction.immediate(guildId, mutate, updatedBy);
  }

  async delete(guildId: GuildId): Promise<boolean> {
    return this.db
      .transaction(() => {
        this.scoped.deleteForGuild(guildId);
        return (
          this.db.query("DELETE FROM guild_settings WHERE guild_id = ?").run(guildId).changes > 0
        );
      })
      .immediate();
  }

  async setHistoryEnabled(
    guildId: GuildId,
    enabled: boolean,
    updatedBy?: string,
  ): Promise<GuildSettings> {
    return this.update(guildId, () => ({ historyEnabled: enabled }), updatedBy);
  }

  private readRow(guildId: GuildId): GuildSettings | null {
    const row = this.db.query<RawGuildSettings, [string]>(SELECT_ROW).get(guildId);
    return row ? rawToGuildSettings(row) : null;
  }

  /** Leaves an existing row untouched, whoever created it. */
  private ensureRow(guildId: GuildId): GuildSettings {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO guild_settings (guild_id, default_model, free_models_only, show_llm_details, auto_reply_channels, web_search_enabled, reasoning_display_enabled, twitter_expand_enabled, history_enabled, reply_gate_enabled, created_at, updated_at)
         VALUES (?, ?, 0, 1, NULL, 0, 0, 1, 0, 0, ?, ?)
         ON CONFLICT(guild_id) DO NOTHING`,
      )
      .run(guildId, this.defaultModel, now, now);
    const current = this.readRow(guildId);
    if (!current) throw new Error(`guild_settings row for ${guildId} is missing after insert`);
    return current;
  }

  private writeRow(settings: GuildSettings): void {
    const autoReplyChannelsJson =
      settings.autoReplyChannels.length > 0 ? JSON.stringify(settings.autoReplyChannels) : null;
    this.db
      .query(
        `UPDATE guild_settings
         SET default_model = ?, free_models_only = ?, show_llm_details = ?,
             auto_reply_channels = ?, web_search_enabled = ?, reasoning_display_enabled = ?,
             twitter_expand_enabled = ?, history_enabled = ?, discord_tools_enabled = ?, cron_enabled = ?, reply_gate_enabled = ?, image_generation_enabled = ?, transcription_enabled = ?, updated_at = ?,
             allowed_channels = ?, admin_role_id = ?, settings_version = ?, updated_by = ?,
             release_announce_channel_id = ?, llm_params = ?, system_prompt = ?,
             message_search_enabled = ?, code_execution_enabled = ?,
             code_execution_network_enabled = ?, image_model = ?, transcription_model = ?
         WHERE guild_id = ?`,
      )
      .run(
        settings.defaultModel,
        settings.freeModelsOnly ? 1 : 0,
        settings.showLlmDetails ? 1 : 0,
        autoReplyChannelsJson,
        settings.webSearchEnabled ? 1 : 0,
        settings.reasoningDisplayEnabled ? 1 : 0,
        settings.twitterExpandEnabled ? 1 : 0,
        settings.historyEnabled ? 1 : 0,
        settings.discordToolsEnabled ? 1 : 0,
        settings.cronEnabled ? 1 : 0,
        settings.replyGateEnabled ? 1 : 0,
        settings.imageGenerationEnabled ? 1 : 0,
        settings.transcriptionEnabled ? 1 : 0,
        settings.updatedAt,
        settings.allowedChannels === null ? null : JSON.stringify(settings.allowedChannels),
        settings.adminRoleId,
        settings.settingsVersion,
        settings.updatedBy,
        settings.releaseAnnounceChannelId,
        settings.llmParams,
        settings.systemPrompt,
        settings.messageSearchEnabled ? 1 : 0,
        settings.codeExecutionEnabled ? 1 : 0,
        settings.codeExecutionNetworkEnabled ? 1 : 0,
        settings.imageModel,
        settings.transcriptionModel,
        settings.guildId,
      );
  }
}
