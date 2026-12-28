import {
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type ContainerBuilder,
  type InteractionReplyOptions,
  MessageFlags,
} from "discord.js";
import packageJson from "../../../package.json";
import { ApiKeyUnreadableError, isSettingsRejection } from "../../errors";
import type { MediaModel } from "../../llm/openrouter";
import type { IApiKeyService } from "../../services/apiKeyService";
import type { IMediaModelService } from "../../services/mediaModelService";
import type { IModelService, ModelDetails } from "../../services/modelService";
import {
  buildReleaseNotePages,
  formatVersion,
  parseVersion,
  type ReleaseNotes,
} from "../../services/releaseNotes";
import {
  canManageGuildSettings,
  fetchSettingsActor,
  type SettingsActor,
  settingsActorFromInteraction,
  settingsPermissionDeniedMessage,
} from "../../services/settingsAuthorization";
import type { ISettingsService } from "../../services/settingsService";
import type { StatsService } from "../../services/statsService";
import type { ScopedSettingsTarget } from "../../types/settings";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  toNoticeEditPayload,
  toNoticePayload,
} from "../../utils/chatContainerBuilder";
import { buildConfigPanel, type HiddenSwitches } from "../../utils/configPanel";
import { logger } from "../../utils/logger";
import {
  buildCurrentModelContainer,
  buildImageModelChangeContainer,
  buildModelChangeContainer,
} from "../../utils/modelDetailsContainer";
import { buildStatusMessage, type GuildPayer } from "../../utils/statusMessage";
import type { CommandHandlers } from "../events/interactionCreate";
import { commandDefinitions } from ".";
import { flattenCommandDefinitions } from "./commandRows";
import { createStatsHandler } from "./stats";

function errorNotice(message: string, title?: string, ephemeral = false): InteractionReplyOptions {
  return toNoticePayload(buildErrorContainer(message, title), ephemeral);
}

export function buildHelpContainer(): ContainerBuilder {
  const commands = flattenCommandDefinitions(commandDefinitions.map((command) => command.toJSON()));
  return buildSuccessNoticeContainer(
    [
      "**使い方**",
      "- `@DisQord` のように Bot にメンションして話しかけてください。",
      "- 自動応答が設定されたチャンネルでは、メンションがない発言にも返答します。",
      "- サーバーとチャンネルの設定を変更するには「サーバーの管理」権限か管理ロールが必要です。管理ロールの変更には「サーバーの管理」権限が必要です。",
      "- メッセージを右クリックして「アプリ」を開くと、そのメッセージに使える操作が表示されます。「解説する」は、そのメッセージの用語や背景の解説を、自分にだけ見える返信で出します。「返答を報告」は、Bot の返答の困った点を運営者に伝えます。",
      "",
      "**コマンド**",
      ...commands.map(({ command, description }) => `- \`${command}\` — ${description}`),
    ].join("\n"),
    "DisQord ヘルプ",
  );
}

export function createCommandHandlers(
  settingsService: ISettingsService,
  modelService: IModelService,
  /** Undefined when CHANGELOG.md could not be read at startup. */
  releaseNotes?: ReleaseNotes,
  apiKeyService?: IApiKeyService,
  statsService?: StatsService,
  hiddenSwitches?: HiddenSwitches,
  mediaModels?: IMediaModelService,
  mcpEnabled = false,
): CommandHandlers {
  return {
    stats: statsService && createStatsHandler(settingsService, statsService),
    async help(interaction: ChatInputCommandInteraction): Promise<void> {
      await interaction.reply(toNoticePayload(buildHelpContainer()));
    },

    async model(interaction: ChatInputCommandInteraction): Promise<void> {
      const guildId = interaction.guildId;
      if (!guildId) {
        await interaction.reply(
          errorNotice("このコマンドはサーバー内でのみ使用できます。", undefined, true),
        );
        return;
      }

      const image = interaction.options.getString("kind") === "image";
      if (image && !mediaModels?.defaultImageModel) {
        await interaction.reply(
          errorNotice("この Bot では画像生成を使えません。", "モデル設定エラー", true),
        );
        return;
      }
      const model = interaction.options.getString("model");
      const scope = interaction.options.getString("scope");
      const target: ScopedSettingsTarget =
        scope === "user"
          ? { scope, userId: interaction.user.id }
          : scope === "channel"
            ? { scope, channelId: interaction.channelId }
            : { scope: "guild" };
      if (target.scope === "user") await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      else await interaction.deferReply();
      if (image && mediaModels) {
        await handleImageModel(
          interaction,
          guildId,
          target,
          model,
          settingsService,
          mediaModels,
          apiKeyService,
        );
        return;
      }
      const settings = await settingsService.getGuildSettings(guildId);
      if (model === null) {
        const currentModel =
          target.scope === "guild"
            ? settings.defaultModel
            : (await settingsService.getScopedSettings(guildId, target)).model;
        if (!currentModel) {
          await interaction.editReply(
            toNoticeEditPayload(
              buildSuccessNoticeContainer(
                "この範囲ではモデルを継承しています。実際に使うモデルは `/config` で確認できます。",
                "モデル設定",
              ),
            ),
          );
          return;
        }
        let details: ModelDetails | null = null;
        try {
          details = await modelService.getModelDetails(currentModel);
        } catch (error) {
          logger.warn("Failed to fetch current model details", {
            error,
            model: currentModel,
          });
        }
        await interaction.editReply(
          toNoticeEditPayload(buildCurrentModelContainer(currentModel, details)),
        );
        return;
      }

      const rejectChange = async (message: string): Promise<void> => {
        await interaction.editReply(
          toNoticeEditPayload(buildErrorContainer(message, "モデル設定エラー")),
        );
      };
      if (
        target.scope !== "user" &&
        !canManageGuildSettings(settingsActorFromInteraction(interaction), settings)
      ) {
        await rejectChange(settingsPermissionDeniedMessage(settings));
        return;
      }
      let details: ModelDetails | null;
      let previous: ModelDetails | null;
      const previousModel =
        target.scope === "guild"
          ? settings.defaultModel
          : (await settingsService.getScopedSettings(guildId, target)).model;
      try {
        details = await modelService.getFreshModelDetails(model);
        previous = previousModel ? await modelService.getModelDetails(previousModel) : null;
      } catch (error) {
        logger.warn("Failed to fetch models for model change", { error });
        await rejectChange(
          "OpenRouter のモデル一覧を取得できませんでした。時間をおいてやり直してください。",
        );
        return;
      }
      if (!details) {
        await rejectChange(
          `モデル \`${model}\` は見つかりませんでした。引数なしの \`/model\` から [OpenRouter のモデル一覧](https://openrouter.ai/models) を開けます。`,
        );
        return;
      }
      let actor: SettingsActor | undefined;
      try {
        if (target.scope !== "user")
          actor = await fetchSettingsActor(interaction.client, guildId, interaction.user.id);
      } catch (error) {
        logger.warn("Failed to verify model change permissions", { error });
        await rejectChange("サーバーを管理する権限を確認できませんでした。");
        return;
      }
      try {
        const check = { model, isFree: details.isFree };
        if (target.scope === "guild") {
          await settingsService.setGuildModel(guildId, check, interaction.user.id, actor);
        } else {
          const userPays =
            target.scope === "user" && hasPersonalKey(apiKeyService, target.userId, guildId);
          await settingsService.writeScopedSetting(
            guildId,
            target,
            { item: "model", value: check },
            { userId: interaction.user.id, actor, ...(userPays && { keySource: "user" }) },
          );
        }
      } catch (error) {
        if (!isSettingsRejection(error)) throw error;
        await rejectChange(error.userMessage);
        return;
      }
      await interaction.editReply(
        toNoticeEditPayload(
          previousModel
            ? buildModelChangeContainer(details, previousModel, previous)
            : buildSuccessNoticeContainer(
                `モデルを \`${details.id}\` に変更しました。`,
                "モデル変更",
              ),
        ),
      );
    },

    async status(interaction: ChatInputCommandInteraction): Promise<void> {
      const guildId = interaction.guildId;
      if (!guildId) {
        await interaction.reply(buildStatusMessage({ version: packageJson.version }));
        return;
      }
      const cachedChannel = interaction.channel;
      if (!cachedChannel) await interaction.deferReply();
      const channel =
        cachedChannel ??
        (await interaction.client.channels.fetch(interaction.channelId).catch((error: unknown) => {
          logger.warn("Failed to fetch channel for status", {
            channelId: interaction.channelId,
            error,
          });
          return null;
        }));
      if (!channel) {
        await interaction.editReply(
          toNoticeEditPayload(buildErrorContainer("このチャンネルの情報を取得できませんでした。")),
        );
        return;
      }
      const settings = await settingsService.getGuildSettings(guildId);
      let payer: GuildPayer = "default";
      if (apiKeyService) {
        try {
          const resolved = apiKeyService.resolveForGuild(guildId);
          payer = resolved?.source === "guild" ? "guild" : resolved ? "default" : "none";
        } catch (error) {
          if (!(error instanceof ApiKeyUnreadableError)) throw error;
          payer = "unreadable";
        }
      }
      const status = buildStatusMessage({
        version: packageJson.version,
        guild: {
          settings,
          channelId: interaction.channelId,
          parentChannelId: channel.isThread() ? channel.parentId : null,
          channelOverride: await settingsService.getScopedSettings(guildId, {
            scope: "channel",
            channelId: interaction.channelId,
          }),
          payer,
          hiddenSwitches,
          defaultImageModel: mediaModels?.defaultImageModel,
        },
      });
      if (cachedChannel) await interaction.reply(status);
      else await interaction.editReply(status);
    },

    async config(interaction: ChatInputCommandInteraction): Promise<void> {
      if (!interaction.guildId) {
        await interaction.reply(
          errorNotice("このコマンドはサーバー内でのみ使用できます。", undefined, true),
        );
        return;
      }
      const payload = buildConfigPanel(
        "response",
        await settingsService.getGuildSettings(interaction.guildId),
        {
          hiddenSwitches,
          mcpEnabled,
        },
      );
      await interaction.reply({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
    },

    async releaseNote(interaction: ChatInputCommandInteraction): Promise<void> {
      const input = interaction.options.getString("version") ?? packageJson.version;
      const version = parseVersion(input);
      if (!version) {
        await interaction.reply(
          errorNotice("版は 1.2.3 の形で指定してください。", "リリースノート", true),
        );
        return;
      }
      if (!releaseNotes) {
        await interaction.reply(
          errorNotice("リリースノートを読み込めませんでした。", "リリースノート", true),
        );
        return;
      }
      const section = releaseNotes.section(version);
      const label = `v${formatVersion(version)}`;
      if (!section) {
        await interaction.reply(
          errorNotice(`${label} の変更点は CHANGELOG にありません。`, "リリースノート", true),
        );
        return;
      }
      if (section.status !== "ok") {
        await interaction.reply(
          errorNotice(
            section.status === "duplicate"
              ? `${label} の節が CHANGELOG に 2 つあるため表示できません。`
              : `${label} の節が CHANGELOG で壊れているため表示できません。`,
            "リリースノート",
            true,
          ),
        );
        return;
      }
      const [first, ...rest] = buildReleaseNotePages(version, section.body);
      if (!first) return;
      await interaction.reply(first);
      for (const page of rest) {
        await interaction.followUp(page);
      }
    },

    async releaseNoteAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
      if (!releaseNotes) {
        await interaction.respond([]);
        return;
      }
      const focused = interaction.options.getFocused().trim().replace(/^v/i, "");
      const choices = releaseNotes
        .versions()
        .map(formatVersion)
        .filter((version) => version.includes(focused))
        .slice(0, 25)
        .map((version) => ({ name: `v${version}`, value: version }));
      await interaction.respond(choices);
    },
  };
}

async function handleImageModel(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  target: ScopedSettingsTarget,
  model: string | null,
  settingsService: ISettingsService,
  mediaModels: IMediaModelService,
  apiKeys?: IApiKeyService,
): Promise<void> {
  const show = async (container: ContainerBuilder): Promise<void> => {
    await interaction.editReply(toNoticeEditPayload(container));
  };
  if (model === null) {
    const { imageModel } = await settingsService.getScopedSettings(guildId, target);
    const current =
      imageModel ?? (target.scope === "guild" ? mediaModels.defaultImageModel : undefined);
    await show(
      buildSuccessNoticeContainer(
        current
          ? `現在の画像生成のモデルは \`${current}\` です。`
          : "この範囲では画像生成のモデルを継承しています。実際に使うモデルは `/config` で確認できます。",
        "画像生成のモデル",
      ),
    );
    return;
  }

  const reject = (message: string): Promise<void> =>
    show(buildErrorContainer(message, "モデル設定エラー"));
  const settings = await settingsService.getGuildSettings(guildId);
  if (
    target.scope !== "user" &&
    !canManageGuildSettings(settingsActorFromInteraction(interaction), settings)
  ) {
    await reject(settingsPermissionDeniedMessage(settings));
    return;
  }
  let selected: MediaModel | null;
  try {
    selected = await mediaModels.getFreshImageModel(model);
    if (!selected) {
      await reject(
        `\`${model}\` は画像生成に選べるモデルにありません。\`model\` の入力中に出る候補から選んでください。`,
      );
      return;
    }
  } catch (error) {
    logger.warn("Failed to fetch image models for model change", { error });
    await reject(
      "OpenRouter の画像生成のモデル一覧を取得できませんでした。時間をおいてやり直してください。",
    );
    return;
  }
  let actor: SettingsActor | undefined;
  try {
    if (target.scope !== "user")
      actor = await fetchSettingsActor(interaction.client, guildId, interaction.user.id);
  } catch (error) {
    logger.warn("Failed to verify model change permissions", { error });
    await reject("サーバーを管理する権限を確認できませんでした。");
    return;
  }
  const previousId =
    (await settingsService.getScopedSettings(guildId, target)).imageModel ??
    (target.scope === "guild" ? mediaModels.defaultImageModel : undefined);
  try {
    await settingsService.writeScopedSetting(
      guildId,
      target,
      { item: "imageModel", value: model },
      { userId: interaction.user.id, actor },
    );
  } catch (error) {
    if (!isSettingsRejection(error)) throw error;
    await reject(error.userMessage);
    return;
  }
  const [price, previousPrice] = await Promise.all([
    mediaModels.describeImagePrice(model),
    previousId && previousId !== model ? mediaModels.describeImagePrice(previousId) : undefined,
  ]);
  const previous = previousId
    ? {
        id: previousId,
        name: mediaModels.getAutocompleteImageModels().find(({ id }) => id === previousId)?.name,
        price: previousPrice,
      }
    : null;
  const notes =
    target.scope === "user" && !hasPersonalKey(apiKeys, target.userId, guildId)
      ? [
          "このモデルは、自分の OpenRouter を接続しているときだけ使います。接続するには `/account` を使います。",
        ]
      : [];
  await show(buildImageModelChangeContainer({ ...selected, price }, previous, notes));
}

function hasPersonalKey(
  apiKeys: IApiKeyService | undefined,
  userId: string,
  guildId: string,
): boolean {
  try {
    return apiKeys?.resolveForMention(userId, guildId)?.source === "user";
  } catch (error) {
    if (error instanceof ApiKeyUnreadableError) return false;
    throw error;
  }
}

export async function handleAutocomplete(
  interaction: AutocompleteInteraction,
  settingsService: ISettingsService,
  modelService: IModelService,
  apiKeys?: IApiKeyService,
  mediaModels?: IMediaModelService,
): Promise<void> {
  try {
    const guildId = interaction.guildId;
    if (!guildId || interaction.commandName !== "model") {
      await interaction.respond([]);
      return;
    }

    const focusedValue = interaction.options.getFocused().toLowerCase();
    let models: readonly MediaModel[] = [];
    if (interaction.options.getString("kind") !== "image") {
      const settings = await settingsService.getGuildSettings(guildId);
      const userPays =
        interaction.options.getString("scope") === "user" &&
        hasPersonalKey(apiKeys, interaction.user.id, guildId);
      models = modelService.getAutocompleteModels(settings.freeModelsOnly && !userPays);
    } else if (mediaModels?.defaultImageModel) {
      models = mediaModels.getAutocompleteImageModels();
    }
    const filtered = models
      .filter(
        (model) =>
          model.id.length <= 100 &&
          (model.name.toLowerCase().includes(focusedValue) ||
            model.id.toLowerCase().includes(focusedValue)),
      )
      .sort((a, b) => b.created - a.created)
      .slice(0, 25)
      .map((model) => ({
        name: `${model.name} (${model.id})`.slice(0, 100).replace(/[\uD800-\uDBFF]$/u, ""),
        value: model.id,
      }));

    await interaction.respond(filtered);
  } catch (error) {
    logger.error("Autocomplete error", { error });
    await interaction.respond([]);
  }
}
