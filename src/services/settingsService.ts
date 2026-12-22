import type { IGuildSettingsRepository } from "../db/repositories/guildSettings";
import { SettingsConflictError, SettingsRuleError } from "../errors";
import { mergeLlmParameterLayer, parseLlmParameters } from "../llm/parameters";
import type { ApiKeySource, GuildSettings } from "../types";
import type {
  ResolvedLlmParameters,
  ResolvedSettings,
  ScopedSettings,
  ScopedSettingsTarget,
  SettingsResolutionContext,
  SettingsSource,
} from "../types/settings";
import { logger } from "../utils/logger";
import type { IModelService } from "./modelService";
import {
  canManageGuildSettings,
  type SettingsActor,
  settingsPermissionDeniedMessage,
} from "./settingsAuthorization";

/** Model metadata is fetched outside the transaction, then checked against the stored model. */
export interface ModelCheck {
  model: string;
  isFree: boolean;
}

export type ScopedSettingsChange =
  | { item: "model"; value: ModelCheck | null }
  | { item: "imageModel" | "llmParams" | "systemPrompt"; value: string | null };

interface ScopeWriter {
  userId: string;
  actor?: SettingsActor;
  keySource?: ApiKeySource;
}

export interface ISettingsService {
  getScopedSettings(guildId: string, target: ScopedSettingsTarget): Promise<ScopedSettings>;
  resolveSettings(
    guild: GuildSettings,
    context: SettingsResolutionContext,
    models: Pick<IModelService, "isFreeModelWithFreshData">,
  ): Promise<ResolvedSettings>;
  writeScopedSetting(
    guildId: string,
    target: ScopedSettingsTarget,
    change: ScopedSettingsChange,
    writer: ScopeWriter,
    expectedVersion?: number,
  ): Promise<void>;
  setReleaseAnnounceChannelId(
    guildId: string,
    channelId: string | null,
    actorId?: string,
  ): Promise<GuildSettings>;
  getGuildSettings(guildId: string): Promise<GuildSettings>;
  setGuildModel(
    guildId: string,
    check: ModelCheck,
    actorId?: string,
    actor?: SettingsActor,
  ): Promise<GuildSettings>;
  /**
   * Null goes back to the built-in default. Checks the permission of `actor` and, like
   * `changeChannelList`, `expectedVersion` in the same transaction as the write.
   */
  setTranscriptionModel(
    guildId: string,
    model: string | null,
    writer: { userId: string; actor: SettingsActor },
    expectedVersion: number,
  ): Promise<GuildSettings>;
  setFreeModelsOnly(
    guildId: string,
    enabled: boolean,
    check?: ModelCheck,
    actorId?: string,
  ): Promise<GuildSettings>;
  setShowLlmDetails(guildId: string, enabled: boolean, actorId?: string): Promise<void>;
  addAutoReplyChannel(guildId: string, channelId: string, actorId?: string): Promise<void>;
  removeAutoReplyChannel(guildId: string, channelId: string, actorId?: string): Promise<boolean>;
  addAllowedChannel(guildId: string, channelId: string, actorId?: string): Promise<void>;
  removeAllowedChannel(guildId: string, channelId: string, actorId?: string): Promise<boolean>;
  /**
   * Adds and removes channels in one write, leaving every other entry as stored,
   * so an edit made from a stale view does not undo someone else's additions.
   * Emptying the allowed list turns the restriction off (null). With
   * `expectedVersion`, throws SettingsConflictError if the row has been written
   * since that version, checked in the same transaction as the write.
   */
  changeChannelList(
    guildId: string,
    list: "auto" | "allowed",
    change: { added: readonly string[]; removed: readonly string[]; expectedVersion?: number },
    actorId?: string,
  ): Promise<GuildSettings>;
  setAdminRoleId(guildId: string, roleId: string | null, actorId?: string): Promise<GuildSettings>;
  setWebSearchEnabled(guildId: string, enabled: boolean, actorId?: string): Promise<GuildSettings>;
  setReasoningDisplayEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setTwitterExpandEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setHistoryEnabled(guildId: string, enabled: boolean, actorId?: string): Promise<GuildSettings>;
  setMessageSearchEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setDiscordToolsEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setCronEnabled(guildId: string, enabled: boolean, actorId?: string): Promise<GuildSettings>;
  setReplyGateEnabled(guildId: string, enabled: boolean, actorId?: string): Promise<GuildSettings>;
  setCodeExecutionEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setCodeExecutionNetworkEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setImageGenerationEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
  setTranscriptionEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings>;
}

function asScopedSettings(guild: GuildSettings): ScopedSettings {
  return {
    model: guild.defaultModel,
    imageModel: guild.imageModel,
    llmParams: guild.llmParams,
    systemPrompt: guild.systemPrompt,
    version: guild.settingsVersion,
  };
}

function assertFreeModel(guild: GuildSettings, check: ModelCheck, keySource?: ApiKeySource): void {
  if (guild.freeModelsOnly && !check.isFree && keySource !== "user") {
    throw new SettingsRuleError(
      `model ${check.model} is not free while free-only is on`,
      `このサーバーは無料モデル限定に設定されています。モデル \`${check.model}\` は無料モデルではありません。`,
    );
  }
}

function assertCanEnableFreeOnly(current: GuildSettings, check: ModelCheck | undefined): void {
  if (!check || check.model !== current.defaultModel) {
    throw new SettingsConflictError(
      `free-only was validated against ${check?.model ?? "no model"} but the stored model is ${current.defaultModel}`,
    );
  }
  if (!check.isFree) {
    throw new SettingsRuleError(
      `model ${current.defaultModel} is not free`,
      `現在のモデル \`${current.defaultModel}\` は無料モデルではありません。先に無料モデルに変更してから有効化してください。`,
    );
  }
}

export class SettingsService implements ISettingsService {
  constructor(private readonly repo: IGuildSettingsRepository) {}

  async getScopedSettings(guildId: string, target: ScopedSettingsTarget): Promise<ScopedSettings> {
    if (target.scope === "guild") return asScopedSettings(await this.getGuildSettings(guildId));
    return (
      this.repo.scoped.find(guildId, target) ?? {
        model: null,
        imageModel: null,
        llmParams: null,
        systemPrompt: null,
        version: 0,
      }
    );
  }

  async resolveSettings(
    guild: GuildSettings,
    context: SettingsResolutionContext,
    models: Pick<IModelService, "isFreeModelWithFreshData">,
  ): Promise<ResolvedSettings> {
    const layers: { source: SettingsSource; row: ScopedSettings | null }[] = [
      { source: "guild", row: asScopedSettings(guild) },
    ];
    for (const [source, channelId] of [
      ["parent_channel", context.parentChannelId],
      ["channel", context.channelId],
    ] as const) {
      if (channelId)
        layers.push({
          source,
          row: this.repo.scoped.find(guild.guildId, { scope: "channel", channelId }),
        });
    }
    if (context.userId)
      layers.push({
        source: "user",
        row: this.repo.scoped.find(guild.guildId, { scope: "user", userId: context.userId }),
      });

    const llmParams: ResolvedLlmParameters = {};
    let systemPrompt: ResolvedSettings["systemPrompt"] = null;
    let imageModel: ResolvedSettings["imageModel"] = null;
    for (const { source, row } of layers) {
      // Not as for the chat model, whose user row always counts: the price of an image differs
      // widely between models, so a user's choice counts only where that user pays.
      if (row?.imageModel && (source !== "user" || context.keySource === "user"))
        imageModel = { value: row.imageModel, source };
      if (row?.systemPrompt?.trim()) systemPrompt = { value: row.systemPrompt, source };
      mergeLlmParameterLayer(llmParams, row?.llmParams, source);
    }

    const freeOnly = guild.freeModelsOnly && context.keySource !== "user";
    const prices = new Map<string, boolean | null>();
    for (const { source, row } of layers.reverse()) {
      const value = row?.model;
      if (value == null) continue;
      if (freeOnly && !prices.has(value)) {
        let free: boolean | null = null;
        let lookupError: unknown;
        try {
          free = await models.isFreeModelWithFreshData(value);
        } catch (error) {
          lookupError = error;
        }
        if (free === null)
          logger.warn("Failed to verify free-only model pricing", {
            model: value,
            source,
            error: lookupError,
          });
        prices.set(value, free);
      }
      const price = prices.get(value);
      if (!freeOnly || price === true || (source === "guild" && price === null))
        return { model: { value, source }, imageModel, llmParams, systemPrompt };
    }
    return {
      model: { value: guild.defaultModel, source: "guild" },
      modelError:
        "現在のサーバーモデルは無料ではありません。管理者は `/model <model>` で無料モデルを選び直してください。",
      imageModel,
      llmParams,
      systemPrompt,
    };
  }

  async writeScopedSetting(
    guildId: string,
    target: ScopedSettingsTarget,
    change: ScopedSettingsChange,
    writer: ScopeWriter,
    expectedVersion?: number,
  ): Promise<void> {
    const mutate = (current: ScopedSettings, guild: GuildSettings): Partial<ScopedSettings> => {
      const permitted =
        target.scope === "user"
          ? writer.userId === target.userId
          : writer.actor && canManageGuildSettings(writer.actor, guild);
      if (!permitted) {
        throw new SettingsRuleError(
          "scoped settings write denied",
          target.scope === "user"
            ? "自分の設定だけを変更できます。"
            : settingsPermissionDeniedMessage(guild),
        );
      }
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw new SettingsConflictError("scoped settings row changed while the modal was open");
      }
      if (change.item === "model") {
        if (change.value)
          assertFreeModel(
            guild,
            change.value,
            target.scope === "user" ? writer.keySource : undefined,
          );
        return { model: change.value?.model ?? null };
      }
      if (change.value !== null) {
        if (change.item === "systemPrompt" && !change.value.trim()) return { systemPrompt: null };
        if (change.item === "systemPrompt" && change.value.length > 2000) {
          throw new SettingsRuleError(
            "system prompt exceeds 2000 characters",
            "システムプロンプトは 2000 文字以内で入力してください。",
          );
        }
        if (change.item === "llmParams") {
          const parsed = parseLlmParameters(change.value);
          if ("error" in parsed)
            throw new SettingsRuleError("invalid LLM parameters", parsed.error);
          return { llmParams: JSON.stringify(parsed.value) };
        }
      }
      return { [change.item]: change.value };
    };
    if (target.scope !== "guild") {
      this.repo.scoped.update(guildId, target, mutate);
      return;
    }
    await this.repo.update(
      guildId,
      (guild) => {
        const { model, imageModel, llmParams, systemPrompt } = mutate(
          asScopedSettings(guild),
          guild,
        );
        if (model === null)
          throw new SettingsRuleError(
            "guild model cannot inherit",
            "サーバーのモデルは `/model` で変更してください。",
          );
        return {
          ...(model !== undefined && { defaultModel: model }),
          ...(imageModel !== undefined && { imageModel }),
          ...(llmParams !== undefined && { llmParams }),
          ...(systemPrompt !== undefined && { systemPrompt }),
        };
      },
      writer.userId,
    );
  }

  async setReplyGateEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ replyGateEnabled: enabled }), actorId);
  }

  async setImageGenerationEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ imageGenerationEnabled: enabled }), actorId);
  }

  async setTranscriptionEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ transcriptionEnabled: enabled }), actorId);
  }

  async setCronEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ cronEnabled: enabled }), actorId);
  }

  async setCodeExecutionEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ codeExecutionEnabled: enabled }), actorId);
  }

  async setCodeExecutionNetworkEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ codeExecutionNetworkEnabled: enabled }), actorId);
  }

  async setMessageSearchEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ messageSearchEnabled: enabled }), actorId);
  }

  async setDiscordToolsEnabled(
    guildId: string,
    enabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ discordToolsEnabled: enabled }), actorId);
  }

  async setReleaseAnnounceChannelId(
    guildId: string,
    releaseAnnounceChannelId: string | null,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ releaseAnnounceChannelId }), actorId);
  }

  async getGuildSettings(guildId: string): Promise<GuildSettings> {
    return (await this.repo.findByGuildId(guildId)) ?? this.repo.update(guildId, () => ({}));
  }

  async setGuildModel(
    guildId: string,
    check: ModelCheck,
    actorId?: string,
    actor?: SettingsActor,
  ): Promise<GuildSettings> {
    return this.repo.update(
      guildId,
      (current) => {
        if (actor && !canManageGuildSettings(actor, current)) {
          throw new SettingsRuleError(
            "model change permission denied",
            settingsPermissionDeniedMessage(current),
          );
        }
        assertFreeModel(current, check);
        return { defaultModel: check.model };
      },
      actorId,
    );
  }

  async setTranscriptionModel(
    guildId: string,
    model: string | null,
    writer: { userId: string; actor: SettingsActor },
    expectedVersion: number,
  ): Promise<GuildSettings> {
    return this.repo.update(
      guildId,
      (current) => {
        if (!canManageGuildSettings(writer.actor, current)) {
          throw new SettingsRuleError(
            "transcription model change permission denied",
            settingsPermissionDeniedMessage(current),
          );
        }
        if (current.settingsVersion !== expectedVersion) {
          throw new SettingsConflictError(
            `transcription model change expected version ${expectedVersion} but the stored version is ${current.settingsVersion}`,
          );
        }
        return { transcriptionModel: model };
      },
      writer.userId,
    );
  }

  async setFreeModelsOnly(
    guildId: string,
    enabled: boolean,
    check?: ModelCheck,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(
      guildId,
      (current) => {
        if (enabled) assertCanEnableFreeOnly(current, check);
        return { freeModelsOnly: enabled };
      },
      actorId,
    );
  }

  async setShowLlmDetails(
    guildId: string,
    showLlmDetails: boolean,
    actorId?: string,
  ): Promise<void> {
    await this.repo.update(guildId, () => ({ showLlmDetails }), actorId);
  }

  async addAutoReplyChannel(guildId: string, channelId: string, actorId?: string): Promise<void> {
    await this.repo.update(
      guildId,
      (current) =>
        current.autoReplyChannels.includes(channelId)
          ? {}
          : { autoReplyChannels: [...current.autoReplyChannels, channelId] },
      actorId,
    );
  }

  async removeAutoReplyChannel(
    guildId: string,
    channelId: string,
    actorId?: string,
  ): Promise<boolean> {
    let removed = false;
    await this.repo.update(
      guildId,
      (current) => {
        if (!current.autoReplyChannels.includes(channelId)) return {};
        removed = true;
        return { autoReplyChannels: current.autoReplyChannels.filter((id) => id !== channelId) };
      },
      actorId,
    );
    return removed;
  }

  async addAllowedChannel(guildId: string, channelId: string, actorId?: string): Promise<void> {
    await this.repo.update(
      guildId,
      (current) => {
        const channels = current.allowedChannels ?? [];
        return channels.includes(channelId) ? {} : { allowedChannels: [...channels, channelId] };
      },
      actorId,
    );
  }

  async changeChannelList(
    guildId: string,
    list: "auto" | "allowed",
    change: { added: readonly string[]; removed: readonly string[]; expectedVersion?: number },
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(
      guildId,
      (current) => {
        if (
          change.expectedVersion !== undefined &&
          current.settingsVersion !== change.expectedVersion
        ) {
          throw new SettingsConflictError(
            `channel list edit expected version ${change.expectedVersion} but the stored version is ${current.settingsVersion}`,
          );
        }
        const stored =
          list === "auto" ? current.autoReplyChannels : (current.allowedChannels ?? []);
        const next = [
          ...stored.filter((id) => !change.removed.includes(id)),
          ...change.added.filter((id) => !stored.includes(id)),
        ];
        if (next.length === stored.length && next.every((id, i) => id === stored[i])) return {};
        return list === "auto"
          ? { autoReplyChannels: next }
          : { allowedChannels: next.length ? next : null };
      },
      actorId,
    );
  }

  async removeAllowedChannel(
    guildId: string,
    channelId: string,
    actorId?: string,
  ): Promise<boolean> {
    let removed = false;
    await this.repo.update(
      guildId,
      (current) => {
        if (!current.allowedChannels?.includes(channelId)) return {};
        removed = true;
        const channels = current.allowedChannels.filter((id) => id !== channelId);
        return { allowedChannels: channels.length ? channels : null };
      },
      actorId,
    );
    return removed;
  }

  async setAdminRoleId(
    guildId: string,
    adminRoleId: string | null,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ adminRoleId }), actorId);
  }

  async setWebSearchEnabled(
    guildId: string,
    webSearchEnabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ webSearchEnabled }), actorId);
  }

  async setReasoningDisplayEnabled(
    guildId: string,
    reasoningDisplayEnabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ reasoningDisplayEnabled }), actorId);
  }

  async setTwitterExpandEnabled(
    guildId: string,
    twitterExpandEnabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ twitterExpandEnabled }), actorId);
  }

  async setHistoryEnabled(
    guildId: string,
    historyEnabled: boolean,
    actorId?: string,
  ): Promise<GuildSettings> {
    return this.repo.update(guildId, () => ({ historyEnabled }), actorId);
  }
}
