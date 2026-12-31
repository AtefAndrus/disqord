import { randomBytes } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChannelSelectMenuInteraction,
  ComponentType,
  type GuildMember,
  type InteractionReplyOptions,
  type Message,
  MessageFlags,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type RoleSelectMenuInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import {
  ApiKeyUnreadableError,
  AppError,
  isSettingsRejection,
  SettingsConflictError,
  SettingsRuleError,
} from "../../errors";
import {
  formatParameterValues,
  type LlmParameters,
  PARAMETER_FORMS,
  type ParameterForm,
  type ParameterFormValues,
  parameterFields,
  parseLlmParameters,
  parseParameterFormValues,
  withModelParameterDefaults,
} from "../../llm/parameters";
import { describeSearchBilling, type WebSearchEngine } from "../../llm/tools/webSearch";
import type { IApiKeyService } from "../../services/apiKeyService";
import type { McpService } from "../../services/mcpService";
import type { IMediaModelService } from "../../services/mediaModelService";
import { canViewChannel } from "../../services/messageAuthorization";
import type { IModelService } from "../../services/modelService";
import { resolveReleaseChannel } from "../../services/releaseAnnouncer";
import {
  canManageGuildSettings,
  fetchSettingsActor,
  settingsActorFromInteraction,
  settingsPermissionDeniedMessage,
} from "../../services/settingsAuthorization";
import type { ISettingsService } from "../../services/settingsService";
import type { ApiKeySource, GuildSettings } from "../../types";
import type { ScopedSettingsTarget } from "../../types/settings";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  toNoticeEditPayload,
  toNoticePayload,
} from "../../utils/chatContainerBuilder";
import {
  buildConfigPanel,
  buildPersonalSettingsPanel,
  buildSettingsModal,
  buildSwitchConfirmation,
  buildTranscriptionModelsPanel,
  CONFIG_SWITCHES,
  type ConfigAction,
  type ConfigPage,
  type EditableSettingForm,
  type HiddenSwitches,
  type IConfigPanelOptions,
  isConfigPage,
  needsConfirmation,
  parseConfigCustomId,
  parseScopedConfigId,
  scopedEditId,
  settingItemForForm,
} from "../../utils/configPanel";
import { logger } from "../../utils/logger";

/**
 * Whether unchecking this channel can be taken as the presser's choice. The
 * client cannot show a channel the presser is not allowed to see, so it drops
 * out of the submitted values without anyone removing it; such a channel stays.
 * So does one the bot cannot view, unless the presser is an administrator: Discord
 * withholds its overwrites, and the panel has a separate select to remove it.
 * A deleted channel has nothing to keep and goes.
 */
async function removableBy(
  interaction: ChannelSelectMenuInteraction,
  channelId: string,
): Promise<boolean> {
  const guild = interaction.guild;
  if (!guild) return false;
  const channel =
    guild.channels.cache.get(channelId) ??
    (await guild.channels
      .fetch(channelId)
      .catch((error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === RESTJSONErrorCodes.UnknownChannel
          ? null
          : undefined,
      ));
  if (channel === null) return true;
  if (!channel) return false;
  return channel.permissionsFor(interaction.user.id)?.has(PermissionFlagsBits.ViewChannel) === true;
}

type ConfigInteraction =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ChannelSelectMenuInteraction
  | RoleSelectMenuInteraction
  | ModalSubmitInteraction;

interface SettingsDraft {
  guildId: string;
  userId: string;
  form: EditableSettingForm;
  target: ScopedSettingsTarget;
  value: string | null;
  parameterValues?: ParameterFormValues;
  /** The settings the member last saw. A later change by another member is then still a conflict. */
  version: number;
  expiresAt: number;
  /** The submission made from the panel itself. Its token can still edit that panel. */
  panel?: ModalSubmitInteraction;
}

const INTERACTION_TOKEN_TTL_MS = 15 * 60 * 1000;
const DRAFT_ID_PREFIX = "cfg:draft:";
const STALE_PANEL_MESSAGE =
  "パネルを表示した後に設定が変わったため、保存しませんでした。最新の一覧でもう一度選んでください。";

type McpListSource = Pick<McpService, "list" | "acceptsTokens">;

export function createConfigPanelHandler(
  settingsService: ISettingsService,
  modelService: IModelService,
  webSearchEngine: WebSearchEngine,
  apiKeys?: IApiKeyService,
  now: () => number = Date.now,
  hiddenSwitches?: HiddenSwitches,
  codeExecutionAllowedDomains: readonly string[] = [],
  mediaModels?: IMediaModelService,
  mcp?: McpListSource,
): (interaction: ConfigInteraction) => Promise<void> {
  const drafts = new Map<string, SettingsDraft>();
  const confirmations = new Map<string, ButtonInteraction>();

  return async function onConfig(interaction: ConfigInteraction): Promise<void> {
    const action = parseScopedConfigId(interaction.customId, interaction.user.id);
    const opensPrompts =
      interaction.isStringSelectMenu() &&
      interaction.customId === "cfg:page" &&
      interaction.values[0] === "prompts";
    if (!action && !opensPrompts) {
      await handleConfigPanelInteraction(
        interaction,
        settingsService,
        modelService,
        webSearchEngine,
        codeExecutionAllowedDomains,
        confirmations,
        apiKeys,
        hiddenSwitches,
        mediaModels,
        mcp,
      );
      return;
    }

    const {
      guildId,
      user: { id: userId },
    } = interaction;
    let privateDeferred = false;
    const privateReply = async (payload: InteractionReplyOptions): Promise<void> => {
      if (privateDeferred) {
        const { components, allowedMentions } = payload;
        privateDeferred = false;
        await interaction.editReply({
          components,
          allowedMentions,
          flags: MessageFlags.IsComponentsV2,
        });
      } else if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
      else await interaction.reply(payload);
    };
    const refuse = (message: string): Promise<void> =>
      privateReply(toNoticePayload(buildErrorContainer(message, "設定エラー"), true));
    if (!guildId) {
      await refuse("この設定はサーバー内でのみ使用できます。");
      return;
    }
    const serverId = guildId;
    const unavailable = new AppError(
      "Config channel is unavailable",
      "対象のチャンネルを確認できませんでした。",
    );
    const visibleChannel = async (
      id: string,
    ): Promise<{ parentId: string | null; member: GuildMember }> => {
      // The member's permissions also depend on the roles stored on the guild.
      const [guild, channel] = await Promise.all([
        interaction.client.guilds.fetch({ guild: serverId, force: true }),
        interaction.client.channels.fetch(id, { force: true }).catch(() => null),
      ]);
      if (!channel || channel.isDMBased() || channel.guildId !== serverId) throw unavailable;
      // Thread permissions come from the parent cached by discord.js.
      const parentId = channel.isThread() ? channel.parentId : null;
      const [member, parent] = await Promise.all([
        guild.members.fetch({ user: userId, force: true, cache: false }),
        parentId ? guild.channels.fetch(parentId, { force: true }).catch(() => null) : null,
      ]);
      if (channel.isThread() && !parent) throw unavailable;
      if (!(await canViewChannel(channel, member))) throw unavailable;
      return { parentId, member };
    };
    const render = async (
      target: ScopedSettingsTarget | null,
    ): Promise<ReturnType<typeof buildConfigPanel>> => {
      const guild = await settingsService.getGuildSettings(serverId);
      if (!target) return buildConfigPanel("prompts", guild, { mcpEnabled: mcp !== undefined });
      const channelId =
        target.scope === "channel"
          ? target.channelId
          : target.scope === "user"
            ? (interaction.channelId ?? undefined)
            : undefined;
      let parentChannelId: string | null = null;
      if (target.scope === "channel") {
        parentChannelId = (await visibleChannel(target.channelId)).parentId;
      } else if (channelId) {
        const channel = interaction.channel ?? (await interaction.client.channels.fetch(channelId));
        if (!channel || channel.isDMBased() || channel.guildId !== serverId) throw unavailable;
        parentChannelId = channel.isThread() ? channel.parentId : null;
      }
      let keySource: ApiKeySource = "default";
      let payerNote = "サーバーまたは Bot の既定のキーで支払う場合の実効値";
      if (target.scope === "user") {
        try {
          keySource = apiKeys?.resolveForMention(userId, serverId)?.source ?? "default";
          if (keySource === "user") payerNote = "自分の OpenRouter アカウントで支払う場合の実効値";
        } catch (error) {
          if (!(error instanceof ApiKeyUnreadableError)) throw error;
          payerNote =
            "接続したキーを読み取れません。サーバーまたは Bot の既定のキーで支払う場合の値を表示しています。";
        }
      }
      const stored = await settingsService.getScopedSettings(serverId, target);
      const resolution = await settingsService.resolveSettings(
        guild,
        {
          channelId,
          parentChannelId,
          userId: target.scope === "user" ? userId : undefined,
          keySource,
        },
        modelService,
      );
      const details = resolution.modelError
        ? null
        : await modelService.getModelDetails(resolution.model.value).catch((error: unknown) => {
            logger.warn("Failed to read model metadata for the settings panel", { error });
            return null;
          });
      const resolved = {
        ...resolution,
        llmParams: withModelParameterDefaults(resolution.llmParams, details?.defaultParameters),
      };
      const view = {
        stored,
        resolved,
        payerNote,
        supportedParameters: details?.supportedParameters,
        defaultImageModel: mediaModels?.defaultImageModel,
      };
      return target.scope === "user"
        ? buildPersonalSettingsPanel({ target, ...view })
        : buildConfigPanel("prompts", guild, {
            mcpEnabled: mcp !== undefined,
            scopedSettings: { target, ...view },
          });
    };

    try {
      if (opensPrompts) {
        await interaction.deferUpdate();
        await interaction.editReply(await render({ scope: "guild" }));
        return;
      }
      if (action?.action === "personal" && interaction.isButton()) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        privateDeferred = true;
        await interaction.editReply(await render({ scope: "user", userId }));
        return;
      }
      if (
        action?.action === "scope" &&
        interaction.isStringSelectMenu() &&
        interaction.values.length === 1
      ) {
        const [scope] = interaction.values;
        if (scope === "guild" || scope === "channel") {
          await interaction.deferUpdate();
          await interaction.editReply(await render(scope === "guild" ? { scope } : null));
          return;
        }
      }
      if (
        action?.action === "channel" &&
        interaction.isChannelSelectMenu() &&
        interaction.values.length === 1
      ) {
        await interaction.deferUpdate();
        await interaction.editReply(
          await render({ scope: "channel", channelId: interaction.values[0] }),
        );
        return;
      }

      let draft: SettingsDraft | undefined;
      if (action?.action === "draft" && interaction.isButton()) {
        draft = drafts.get(action.id);
        if (!draft || draft.expiresAt <= now()) {
          drafts.delete(action.id);
          await refuse("下書きが見つかりません。`/config` から開き直してください。");
          return;
        }
        if (draft.guildId !== serverId || draft.userId !== userId) {
          await refuse("下書きは入力した本人だけが開けます。");
          return;
        }
      }

      const edit = draft ?? (action?.action === "edit" ? action : undefined);
      if (edit && interaction.isButton()) {
        const { target, form } = edit;
        if (target.scope === "user" && target.userId !== userId) {
          await refuse("自分の設定だけを変更できます。");
          return;
        }
        if (target.scope !== "user") {
          const guild = await settingsService.getGuildSettings(serverId);
          if (!canManageGuildSettings(settingsActorFromInteraction(interaction), guild)) {
            await refuse(settingsPermissionDeniedMessage(guild));
            return;
          }
        }
        if (target.scope === "channel") await visibleChannel(target.channelId);
        const stored = await settingsService.getScopedSettings(serverId, target);
        await interaction.showModal(
          buildSettingsModal(
            form,
            target,
            draft ? draft.version : stored.version,
            draft ? draft.value : stored[settingItemForForm(form)],
            draft?.parameterValues,
          ),
        );
        return;
      }

      const removing = action?.action === "remove" && interaction.isButton();
      const submitting = action?.action === "submit" && interaction.isModalSubmit();
      if (!action || (!removing && !submitting)) {
        await refuse("この操作は無効です。`/config` から開き直してください。");
        return;
      }
      const { target } = action;
      const submittedForm = action.action === "submit" ? action.form : null;
      if (target.scope === "user" && target.userId !== userId) {
        await refuse("自分の設定だけを変更できます。");
        return;
      }
      const systemPromptValue =
        submittedForm === "systemPrompt" && interaction.isModalSubmit()
          ? (interaction.fields.getTextInputValue("value") ?? "")
          : null;
      const parameterValues =
        submittedForm && submittedForm !== "systemPrompt" && interaction.isModalSubmit()
          ? readParameterFormValues(interaction, submittedForm)
          : null;
      const pressedFrom =
        submitting && interaction.isFromMessage() ? buttonIds(interaction.message) : [];
      const stillOnTarget =
        submitting &&
        submittedForm !== null &&
        pressedFrom.includes(scopedEditId(submittedForm, target));
      const draftId = pressedFrom.find((id) => id.startsWith(DRAFT_ID_PREFIX));
      const panel =
        submitting && stillOnTarget
          ? interaction
          : draftId && drafts.get(draftId.slice(DRAFT_ID_PREFIX.length))?.panel;
      if (interaction.isButton() || (interaction.isFromMessage() && (stillOnTarget || draftId)))
        await interaction.deferUpdate();
      else {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        privateDeferred = true;
      }
      const channel = target.scope === "channel" ? await visibleChannel(target.channelId) : null;
      const actor = channel
        ? settingsActorFromInteraction({
            member: channel.member,
            memberPermissions: channel.member.permissions,
          })
        : target.scope === "guild"
          ? await fetchSettingsActor(interaction.client, serverId, userId)
          : undefined;
      if (actor) {
        const guild = await settingsService.getGuildSettings(serverId);
        if (!canManageGuildSettings(actor, guild)) {
          await refuse(settingsPermissionDeniedMessage(guild));
          return;
        }
      }
      let submittedParameters: LlmParameters | null = null;
      try {
        if (action.action === "remove") {
          await settingsService.writeScopedSetting(
            serverId,
            target,
            { item: action.item, value: null },
            { userId, actor },
            action.version,
          );
        } else if (action.form === "systemPrompt") {
          await settingsService.writeScopedSetting(
            serverId,
            target,
            { item: "systemPrompt", value: systemPromptValue ?? "" },
            { userId, actor },
            action.version,
          );
        } else {
          const parsed = parseParameterFormValues(action.form, parameterValues ?? {});
          if ("errors" in parsed) {
            throw new SettingsRuleError("invalid LLM parameters", parsed.errors.join("\n"));
          }
          submittedParameters = parsed.value;
          const stored = await settingsService.getScopedSettings(serverId, target);
          const merged = parsedParameterObject(stored.llmParams);
          for (const field of parameterFields(action.form)) delete merged[field.key];
          Object.assign(merged, parsed.value);
          const value = Object.keys(merged).length ? JSON.stringify(merged) : null;
          await settingsService.writeScopedSetting(
            serverId,
            target,
            { item: "llmParams", value },
            { userId, actor },
            action.version,
          );
        }
      } catch (error) {
        if (action.action === "remove" && error instanceof SettingsConflictError) {
          await interaction.editReply(await render(target));
          await refuse(
            "パネルを表示した後に設定が変わったため、削除しませんでした。最新の内容を確かめて、必要ならもう一度押してください。",
          );
          return;
        }
        if (action.action !== "submit" || submittedForm === null || !isSettingsRejection(error))
          throw error;
        const conflict = error instanceof SettingsConflictError;
        const latest = conflict ? await settingsService.getScopedSettings(serverId, target) : null;
        const id = randomBytes(9).toString("base64url");
        drafts.set(id, {
          guildId: serverId,
          userId,
          form: submittedForm,
          target,
          value: systemPromptValue,
          parameterValues: parameterValues ?? undefined,
          version: latest?.version ?? action.version,
          expiresAt: now() + INTERACTION_TOKEN_TTL_MS,
          panel: panel || undefined,
        });
        setTimeout(() => drafts.delete(id), INTERACTION_TOKEN_TTL_MS).unref();
        const notice = buildErrorContainer(
          conflict ? "編集中に設定が変わったため、保存しませんでした。" : error.userMessage,
          "設定エラー",
        );
        let currentText = "";
        let draftText = "";
        if (latest) {
          if (submittedForm === "systemPrompt") {
            currentText = `**現在の保存値**\n${latest.systemPrompt === null ? "未設定" : literalSetting(latest.systemPrompt)}`;
            draftText = `**送信した下書き**\n${literalSetting(systemPromptValue ?? "")}`;
          } else {
            currentText = `**現在の保存値**\n${storedFormValue(latest.llmParams, submittedForm)}`;
            draftText = `**送信した下書き**\n${formatFormValue(submittedParameters ?? {}, submittedForm)}`;
          }
        }
        if (conflict && currentText.length + draftText.length > 3700) {
          await privateReply(toNoticePayload(notice, true));
          await privateReply(toNoticePayload(buildErrorContainer(currentText), true));
          await privateReply(
            toNoticePayload(
              buildErrorContainer(draftText).addActionRowComponents(draftActionRow(id)),
              true,
            ),
          );
        } else {
          if (conflict) notice.addTextDisplayComponents((text) => text.setContent(currentText));
          if (conflict) notice.addTextDisplayComponents((text) => text.setContent(draftText));
          await privateReply(
            toNoticePayload(notice.addActionRowComponents(draftActionRow(id)), true),
          );
        }
        return;
      }
      const payload = await render(target);
      if (
        submitting &&
        draftId &&
        panel &&
        submittedForm &&
        (await updatePanel(panel, submittedForm, target, payload))
      )
        await interaction.deleteReply().catch((error: unknown) => {
          logger.debug("Failed to delete the settings notice", { error });
        });
      else await interaction.editReply(payload);
    } catch (error) {
      (isSettingsRejection(error) ? logger.warn : logger.error)(
        "Scoped settings interaction failed",
        {
          error,
          customId: interaction.customId,
        },
      );
      await refuse(
        error instanceof AppError ? error.userMessage : "操作中にエラーが発生しました。",
      );
    }
  };
}

function buttonIds(message: Message): string[] {
  return message.components.flatMap((component) =>
    component.type === ComponentType.Container
      ? component.components.flatMap((row) =>
          row.type === ComponentType.ActionRow
            ? row.components.flatMap((button) =>
                button.type === ComponentType.Button && button.customId ? [button.customId] : [],
              )
            : [],
        )
      : [],
  );
}

/** Returns false when the panel shows another page or scope by now, or can no longer be edited. */
async function updatePanel(
  panel: ModalSubmitInteraction,
  form: EditableSettingForm,
  target: ScopedSettingsTarget,
  payload: ReturnType<typeof buildConfigPanel>,
): Promise<boolean> {
  try {
    if (!buttonIds(await panel.fetchReply()).includes(scopedEditId(form, target))) return false;
    await panel.editReply(payload);
    return true;
  } catch (error) {
    logger.warn("Failed to update the settings panel after a corrected draft", { error });
    return false;
  }
}

function draftActionRow(id: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${DRAFT_ID_PREFIX}${id}`)
      .setLabel("入力を修正する")
      .setStyle(ButtonStyle.Primary),
  );
}

function literalSetting(value: string): string {
  return value ? `\`\`\`\n${value.replaceAll("```", "``\u200b`")}\n\`\`\`` : "（空欄）";
}

function readParameterFormValues(
  interaction: ModalSubmitInteraction,
  form: ParameterForm,
): ParameterFormValues {
  const values: ParameterFormValues = {};
  for (const field of parameterFields(form)) {
    values[field.key] =
      field.kind === "enum"
        ? (interaction.fields.getStringSelectValues(field.key)[0] ?? "unset")
        : (interaction.fields.getTextInputValue(field.key) ?? "");
  }
  return values;
}

function parsedParameterObject(raw: string | null): Record<string, number | string> {
  if (raw === null) return {};
  const parsed = parseLlmParameters(raw);
  return "error" in parsed ? {} : { ...parsed.value };
}

function formatFormValue(
  values: Partial<Record<keyof LlmParameters, number | string>>,
  form: ParameterForm,
): string {
  return formatParameterValues(values, PARAMETER_FORMS[form], "\n") || "未設定";
}

function storedFormValue(raw: string | null, form: ParameterForm): string {
  if (raw === null) return "未設定";
  const parsed = parseLlmParameters(raw);
  if ("error" in parsed) return literalSetting(raw);
  return formatFormValue(parsed.value, form);
}

async function handleConfigPanelInteraction(
  interaction: ConfigInteraction,
  settingsService: ISettingsService,
  modelService: IModelService,
  webSearchEngine: WebSearchEngine,
  codeExecutionAllowedDomains: readonly string[],
  confirmations: Map<string, ButtonInteraction>,
  apiKeys?: IApiKeyService,
  hiddenSwitches?: HiddenSwitches,
  mediaModels?: IMediaModelService,
  mcp?: McpListSource,
): Promise<void> {
  const notice = async (message: string): Promise<void> => {
    const payload = toNoticePayload(buildErrorContainer(message, "設定エラー"), true);
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
    else await interaction.reply(payload);
  };
  try {
    if (!interaction.guildId) {
      await notice("この設定はサーバー内でのみ使用できます。");
      return;
    }
    const action = parseConfigCustomId(interaction.customId);
    if (!action) {
      await notice("この操作は無効です。`/config` から開き直してください。");
      return;
    }
    const guildId = interaction.guildId;
    const canStillManage = async (): Promise<boolean> => {
      const actor = await fetchSettingsActor(interaction.client, guildId, interaction.user.id);
      const current = await settingsService.getGuildSettings(guildId);
      if (canManageGuildSettings(actor, current)) return true;
      await notice(settingsPermissionDeniedMessage(current));
      return false;
    };
    const renderPanel = async (
      targetPage: ConfigPage,
      source: ConfigInteraction,
      pageOptions: Pick<IConfigPanelOptions, "autoPage" | "allowedPage"> = {},
      knownSettings?: GuildSettings,
    ): Promise<ReturnType<typeof buildConfigPanel>> => {
      const options: IConfigPanelOptions = {
        ...pageOptions,
        hiddenSwitches,
        mcpEnabled: mcp !== undefined,
        channel: (id) => {
          const channel = source.guild?.channels.cache.get(id);
          if (!channel) return undefined;
          // Not the CHANNEL_OBFUSCATED flag: a channel object in an interaction is not
          // obfuscated and carries no overwrites, so caching it clears the flag and
          // restores the name while the bot still cannot view the channel.
          const hidden =
            channel.permissionsFor(source.client.user.id)?.has(PermissionFlagsBits.ViewChannel) ===
            false;
          return {
            name: hidden ? null : channel.name,
            parentId: channel.isThread() ? channel.parentId : null,
          };
        },
      };
      if (targetPage === "admin" && apiKeys?.enabled) {
        options.guildConnection = apiKeys.getConnection({ scope: "guild", guildId });
      }
      const shown = knownSettings ?? (await settingsService.getGuildSettings(guildId));
      // A panel from before they became ephemeral is still visible to others.
      if (
        targetPage === "mcp" &&
        mcp &&
        source.isMessageComponent() &&
        source.message.flags.has(MessageFlags.Ephemeral)
      )
        options.mcpList = { servers: mcp.list(guildId), acceptsTokens: mcp.acceptsTokens };
      if (targetPage === "features" && mediaModels) {
        options.usedTranscriptionModel = await mediaModels.resolveTranscriptionModel(
          shown.transcriptionModel,
        );
      }
      return buildConfigPanel(targetPage, shown, options);
    };
    let page: ConfigPage = "page" in action ? action.page : "response";
    const pageOptions: Pick<IConfigPanelOptions, "autoPage" | "allowedPage"> = {};
    const settings = await settingsService.getGuildSettings(guildId);
    let staleEdit = false;
    if (action.action === "list" || action.action === "add" || action.action === "remove") {
      pageOptions.autoPage = action.autoPage;
      pageOptions.allowedPage = action.allowedPage;
    }
    if (action.action === "open" && interaction.isButton()) {
      const payload = await renderPanel(page, interaction, pageOptions, settings);
      await interaction.reply({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
      return;
    }
    if (
      action.action === "page" &&
      interaction.isStringSelectMenu() &&
      isConfigPage(interaction.values[0]) &&
      // A panel opened before a restart can still offer a page that is hidden now.
      (interaction.values[0] !== "mcp" || mcp)
    ) {
      page = interaction.values[0];
      if (
        page === "mcp" &&
        !canManageGuildSettings(settingsActorFromInteraction(interaction), settings)
      ) {
        await notice(settingsPermissionDeniedMessage(settings));
        return;
      }
    } else if (action.action === "list" && interaction.isButton()) {
      if (action.list === "auto") pageOptions.autoPage = action.index;
      else pageOptions.allowedPage = action.index;
    } else {
      const valid =
        (action.action === "release" &&
          interaction.isChannelSelectMenu() &&
          interaction.values.length === 1) ||
        (action.action === "release-clear" && interaction.isButton()) ||
        // A panel opened before a restart can still show a switch that is hidden now.
        ((action.action === "set" || action.action === "confirm") &&
          interaction.isButton() &&
          !hiddenSwitches?.has(action.key)) ||
        ((action.action === "stt-open" ||
          action.action === "stt-list" ||
          action.action === "stt-reset") &&
          interaction.isButton() &&
          mediaModels !== undefined) ||
        (action.action === "stt-pick" &&
          interaction.isStringSelectMenu() &&
          interaction.values.length === 1 &&
          mediaModels !== undefined) ||
        (action.action === "edit" && interaction.isChannelSelectMenu()) ||
        (action.action === "add" &&
          interaction.isChannelSelectMenu() &&
          interaction.values.length === 1) ||
        (action.action === "remove" &&
          interaction.isStringSelectMenu() &&
          interaction.values.length === 1) ||
        (action.action === "role" &&
          interaction.isRoleSelectMenu() &&
          interaction.values.length === 1) ||
        (action.action === "clear" && interaction.isButton());
      if (!valid) {
        await notice("この操作は無効です。`/config` から開き直してください。");
        return;
      }
      if (!canManageGuildSettings(settingsActorFromInteraction(interaction), settings)) {
        await notice(settingsPermissionDeniedMessage(settings));
        return;
      }
      const actorId = interaction.user.id;
      if (isTranscriptionModelAction(action) && mediaModels) {
        await handleTranscriptionModels(
          interaction,
          action,
          guildId,
          settingsService,
          mediaModels,
          notice,
        );
        return;
      }
      if (action.action === "confirm" && interaction.isButton()) {
        await interaction.deferUpdate();
        await settingsService.setSwitch(guildId, CONFIG_SWITCHES[action.key].field, true, actorId);
        const panel = confirmations.get(interaction.message.id);
        if (panel) {
          try {
            const shown = await panel.fetchReply();
            // The key is matched too, so that user text shown on another page cannot pass for a button.
            if (JSON.stringify(shown.components).includes(`"custom_id":"cfg:features:set:`)) {
              await panel.editReply(await renderPanel("features", panel));
              await interaction.deleteReply().catch((error: unknown) => {
                logger.debug("Failed to delete the switch confirmation card", { error });
              });
              return;
            }
          } catch (error) {
            logger.warn("Failed to update the settings panel after confirming a switch", { error });
          }
        }
        await interaction.editReply(
          toNoticeEditPayload(
            buildSuccessNoticeContainer(
              `${CONFIG_SWITCHES[action.key].label}を **有効** にしました。設定パネルの表示は、ページを選び直すと更新されます。`,
            ),
          ),
        );
        return;
      }
      if (
        action.action === "set" &&
        action.enabled &&
        needsConfirmation(action.key) &&
        !settings[CONFIG_SWITCHES[action.key].field] &&
        interaction.isButton()
      ) {
        await interaction.deferUpdate();
        const confirmation = await interaction.followUp(
          toNoticePayload(buildSwitchConfirmation(action.key, codeExecutionAllowedDomains), true),
        );
        confirmations.set(confirmation.id, interaction);
        setTimeout(() => confirmations.delete(confirmation.id), INTERACTION_TOKEN_TTL_MS).unref();
        return;
      }
      if (action.action === "release" || action.action === "release-clear") {
        let channelId: string | null = null;
        if (action.action === "release" && interaction.isChannelSelectMenu()) {
          await interaction.deferUpdate();
          try {
            if (!interaction.guild) throw new Error("サーバー情報を取得できませんでした。");
            channelId = (await resolveReleaseChannel(interaction.guild, interaction.values[0])).id;
          } catch (error) {
            // An AppError is the chosen channel failing a check (type, permissions,
            // or a fetch the resolver already logged as an error); anything else is a fault.
            (error instanceof AppError ? logger.warn : logger.error)(
              "Release destination validation failed",
              { guildId, error },
            );
            await notice(
              error instanceof AppError ? error.userMessage : "通知先を確認できませんでした。",
            );
            return;
          }
          if (!(await canStillManage())) return;
        }
        await settingsService.setReleaseAnnounceChannelId(guildId, channelId, actorId);
      } else if (action.action === "role" || action.action === "clear") {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
          await notice("管理ロールの変更には「サーバーの管理」権限が必要です。");
          return;
        }
        if (action.action === "role" && interaction.isRoleSelectMenu()) {
          const roleId = interaction.values[0];
          if (roleId === guildId) {
            await notice("@everyone は管理ロールに指定できません。");
            return;
          }
          if (interaction.roles.get(roleId)?.managed) {
            await notice("Bot や連携によって管理されるロールは管理ロールに指定できません。");
            return;
          }
        }
        await settingsService.setAdminRoleId(
          guildId,
          action.action === "role" && interaction.isRoleSelectMenu() ? interaction.values[0] : null,
          actorId,
        );
      } else if (action.action === "set") {
        const enabled = action.enabled;
        if (action.key !== "free_only") {
          const { field } = CONFIG_SWITCHES[action.key];
          await settingsService.setSwitch(guildId, field, enabled, actorId);
        } else if (enabled) {
          await interaction.deferUpdate();
          const isFree = await modelService.isFreeModel(settings.defaultModel);
          if (!(await canStillManage())) return;
          await settingsService.setFreeModelsOnly(
            guildId,
            true,
            { model: settings.defaultModel, isFree },
            actorId,
          );
        } else await settingsService.setFreeModelsOnly(guildId, false, undefined, actorId);
      } else if (action.action === "edit" && interaction.isChannelSelectMenu()) {
        // The select was drawn from one version of the settings; against any other the
        // presser's unchecks and checks cannot be told apart from someone else's edit.
        if (action.version !== settings.settingsVersion) {
          staleEdit = true;
        } else {
          // Looking up unchecked channels can go to the REST API and pass Discord's
          // 3-second deadline, so the interaction is acknowledged first.
          await interaction.deferUpdate();
          const stored =
            action.list === "auto" ? settings.autoReplyChannels : (settings.allowedChannels ?? []);
          const removed: string[] = [];
          for (const id of stored.filter((id) => !interaction.values.includes(id))) {
            if (await removableBy(interaction, id)) removed.push(id);
          }
          if (!(await canStillManage())) return;
          try {
            await settingsService.changeChannelList(
              guildId,
              action.list,
              {
                added: interaction.values.filter((id) => !stored.includes(id)),
                removed,
                expectedVersion: action.version,
              },
              actorId,
            );
          } catch (error) {
            if (!(error instanceof SettingsConflictError)) throw error;
            staleEdit = true;
          }
        }
      } else if (action.action === "add" && interaction.isChannelSelectMenu()) {
        if (action.list === "auto")
          await settingsService.addAutoReplyChannel(guildId, interaction.values[0], actorId);
        else await settingsService.addAllowedChannel(guildId, interaction.values[0], actorId);
      } else if (action.action === "remove" && interaction.isStringSelectMenu()) {
        if (action.list === "auto")
          await settingsService.removeAutoReplyChannel(guildId, interaction.values[0], actorId);
        else await settingsService.removeAllowedChannel(guildId, interaction.values[0], actorId);
      }
    }
    if (page === "features" && mediaModels && !interaction.deferred) {
      // Finding out which model is used can wait for the lists of models past Discord's 3-second
      // deadline.
      await interaction.deferUpdate();
    }
    const payload = await renderPanel(page, interaction, pageOptions);
    if (interaction.deferred) await interaction.editReply(payload);
    else await interaction.update(payload);
    if (staleEdit) {
      await notice(STALE_PANEL_MESSAGE);
    }
    if (action.action === "set" && action.key === "web_search" && action.enabled) {
      await interaction.followUp(
        toNoticePayload(
          buildSuccessNoticeContainer(
            `Web検索を **有効** にしました（エンジン: ${webSearchEngine}）。貼られた URL や検索で見つけたページも読みます。読む URL は OpenRouter を通して取得サービスの Exa に送られるので、署名やトークンを含む URL を貼らないでください。\n\n${describeSearchBilling(webSearchEngine)}1回あたりの料金はエンジンごとに異なります: <https://openrouter.ai/docs/guides/features/server-tools/web-search>`,
            "Web検索設定",
          ),
          true,
        ),
      );
    }
  } catch (error) {
    (isSettingsRejection(error) ? logger.warn : logger.error)("Config panel interaction failed", {
      error,
      customId: interaction.customId,
    });
    await notice(isSettingsRejection(error) ? error.userMessage : "操作中にエラーが発生しました。");
  }
}

type TranscriptionModelAction = Extract<
  ConfigAction,
  { action: "stt-open" | "stt-list" | "stt-pick" | "stt-reset" }
>;

function isTranscriptionModelAction(action: ConfigAction): action is TranscriptionModelAction {
  return action.action.startsWith("stt-");
}

/** The caller has checked the permission the interaction carries. */
async function handleTranscriptionModels(
  interaction: ConfigInteraction,
  action: TranscriptionModelAction,
  guildId: string,
  settingsService: ISettingsService,
  mediaModels: IMediaModelService,
  notice: (message: string) => Promise<void>,
): Promise<void> {
  const show = async (index?: number): Promise<void> => {
    const settings = await settingsService.getGuildSettings(guildId);
    const [used, models] = await Promise.all([
      mediaModels.resolveTranscriptionModel(settings.transcriptionModel),
      mediaModels.getTranscriptionModels(),
    ]);
    await interaction.editReply(
      toNoticeEditPayload(
        buildTranscriptionModelsPanel({
          settings,
          used,
          models,
          zdr: mediaModels.transcriptionZdr,
          index,
        }),
      ),
    );
  };
  if (action.action === "stt-open") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await show();
    return;
  }
  await interaction.deferUpdate();
  if (action.action === "stt-list") {
    await show(action.index);
    return;
  }

  const model =
    action.action === "stt-pick" && interaction.isStringSelectMenu() ? interaction.values[0] : null;
  if (model !== null) {
    let listed: boolean;
    try {
      listed = (await mediaModels.getFreshTranscriptionModel(model)) !== null;
    } catch (error) {
      logger.warn("Failed to fetch transcription models for model change", { error });
      await notice(
        "文字起こしのモデル一覧を取得できませんでした。時間をおいてやり直してください。",
      );
      return;
    }
    if (!listed) {
      await show();
      await notice(`\`${model}\` は選べなくなりました。最新の一覧でもう一度選んでください。`);
      return;
    }
  }
  const userId = interaction.user.id;
  const actor = await fetchSettingsActor(interaction.client, guildId, userId);
  let stale = false;
  try {
    await settingsService.setTranscriptionModel(guildId, model, { userId, actor }, action.version);
  } catch (error) {
    if (!(error instanceof SettingsConflictError)) throw error;
    stale = true;
  }
  await show();
  if (stale) await notice(STALE_PANEL_MESSAGE);
}
