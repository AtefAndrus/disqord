import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ContainerBuilder,
  Interaction,
} from "discord.js";
import packageJson from "../../../package.json";
import type { IConversationBoundaryRepository } from "../../db/repositories/conversationBoundary";
import { isSettingsRejection } from "../../errors";
import type { ILLMClient } from "../../llm/openrouter";
import type { WebSearchEngine } from "../../llm/tools/webSearch";
import type { IApiKeyService } from "../../services/apiKeyService";
import type { IChatService } from "../../services/chatService";
import type { ICronService } from "../../services/cronService";
import type { IModelService } from "../../services/modelService";
import type { ISettingsService } from "../../services/settingsService";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  formatAutoReplyChannelList,
  toNoticePayload,
} from "../../utils/chatContainerBuilder";
import type { IInFlightTracker } from "../../utils/inFlight";
import { logger } from "../../utils/logger";
import { metrics } from "../../utils/metrics";
import { buildStatusMessage } from "../../utils/statusMessage";
import { EXPLAIN_COMMAND_NAME, EXPLAIN_RESTARTING_MESSAGE } from "../commands/explain";
import { handleAutocomplete } from "../commands/handlers";
import { INSPECT_INPUT_COMMAND_NAME } from "../commands/inspectInput";
import {
  placeConversationBoundary,
  REMOVE_BOUNDARY_PREFIX,
  removeConversationBoundary,
} from "../commands/newtopic";
import { handleConfigPanelInteraction } from "./configPanelHandler";
import { createConnectHandler, guildBalanceText } from "./connectHandler";
import { handleCronPanelInteraction, openCronPanel } from "./cronPanelHandler";
import { handleExplainCommand } from "./explainCommand";
import { INSPECT_RETRY_PREFIX, type InspectInputInteraction } from "./inspectInputCommand";

/**
 * A rejected settings change carries text meant for the user (a conflict
 * says to retry, a free-only violation says what to change), shown under the
 * title the free-only checks used before they moved into the service. Other
 * failures keep their generic reply.
 */
function settingsErrorContainer(error: unknown): ContainerBuilder | undefined {
  return isSettingsRejection(error)
    ? buildErrorContainer(error.userMessage, "設定エラー")
    : undefined;
}

export interface CommandHandlers {
  help: (interaction: ChatInputCommandInteraction) => Promise<void>;
  modelCurrent: (interaction: ChatInputCommandInteraction) => Promise<void>;
  modelSet: (interaction: ChatInputCommandInteraction) => Promise<void>;
  modelList: (interaction: ChatInputCommandInteraction) => Promise<void>;
  modelRefresh: (interaction: ChatInputCommandInteraction) => Promise<void>;
  status: (interaction: ChatInputCommandInteraction) => Promise<void>;
  config: (interaction: ChatInputCommandInteraction) => Promise<void>;
  releaseNote: (interaction: ChatInputCommandInteraction) => Promise<void>;
  releaseNoteAutocomplete: (interaction: AutocompleteInteraction) => Promise<void>;
}

export function createInteractionCreateHandler(
  handlers: CommandHandlers,
  settingsService: ISettingsService,
  modelService: IModelService,
  llmClient: ILLMClient,
  chatService: IChatService,
  webSearchEngine: WebSearchEngine,
  cronService: ICronService,
  inspectInput?: (interaction: InspectInputInteraction) => Promise<void>,
  apiKeyService?: IApiKeyService,
  boundaries?: IConversationBoundaryRepository,
  tracker?: IInFlightTracker,
): (interaction: Interaction) => Promise<void> {
  return async function onInteractionCreate(interaction: Interaction): Promise<void> {
    if (
      apiKeyService &&
      ((interaction.isChatInputCommand() &&
        ["connect", "disconnect"].includes(interaction.commandName)) ||
        ((interaction.isButton() || interaction.isModalSubmit()) &&
          interaction.customId.startsWith("connect:")))
    ) {
      await createConnectHandler(apiKeyService, settingsService)(interaction);
      return;
    }
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === "release-note") {
        await handlers.releaseNoteAutocomplete(interaction);
        return;
      }
      await handleAutocomplete(interaction, settingsService, modelService);
      return;
    }

    if (
      (interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isChannelSelectMenu() ||
        interaction.isRoleSelectMenu()) &&
      interaction.customId.startsWith("cfg:")
    ) {
      await handleConfigPanelInteraction(
        interaction,
        settingsService,
        modelService,
        webSearchEngine,
      );
      return;
    }

    if (
      (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) &&
      interaction.customId.startsWith("cron:")
    ) {
      await handleCronPanelInteraction(interaction, cronService, settingsService, webSearchEngine);
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(INSPECT_RETRY_PREFIX)) {
      if (!inspectInput) return;
      try {
        await inspectInput(interaction);
      } catch (error) {
        // As with the command below, only the deferral itself can fail here without a reply.
        logger.error("LLM input retry failed", { error });
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(REMOVE_BOUNDARY_PREFIX)) {
      if (!boundaries) return;
      try {
        await removeConversationBoundary(interaction, boundaries);
      } catch (error) {
        logger.error("Conversation boundary button response failed", { error });
      }
      return;
    }

    if (interaction.isButton()) {
      await handleButtonInteraction(
        interaction,
        settingsService,
        modelService,
        llmClient,
        chatService,
        webSearchEngine,
        cronService,
        apiKeyService,
      );
      return;
    }

    if (interaction.isMessageContextMenuCommand()) {
      if (interaction.commandName === EXPLAIN_COMMAND_NAME && apiKeyService) {
        if (chatService.isClosing) {
          try {
            await interaction.reply(
              toNoticePayload(buildErrorContainer(EXPLAIN_RESTARTING_MESSAGE), true),
            );
          } catch (error) {
            logger.warn("Failed to show the explanation restart notice", {
              error,
              requestId: interaction.id,
            });
          }
          return;
        }
        metrics.increment(`command.${interaction.commandName}`);
        const explanation = handleExplainCommand(
          interaction,
          settingsService,
          modelService,
          chatService,
          apiKeyService,
          webSearchEngine,
        );
        tracker?.track(explanation);
        await explanation;
        return;
      }
      if (interaction.commandName === INSPECT_INPUT_COMMAND_NAME && inspectInput) {
        metrics.increment(`command.${interaction.commandName}`);
        try {
          await inspectInput(interaction);
        } catch (error) {
          // The handler reports its own failures once deferred; what reaches here is the defer itself
          // (an expired or already acknowledged interaction), which leaves nothing to reply to.
          metrics.increment("command.errors");
          logger.error("Command execution failed", { commandName: interaction.commandName, error });
        }
      }
      return;
    }

    if (!interaction.isChatInputCommand()) {
      return;
    }

    try {
      const { commandName } = interaction;
      metrics.increment(`command.${commandName}`);

      switch (commandName) {
        case "help":
          await handlers.help(interaction);
          break;

        case "status":
          await handlers.status(interaction);
          break;

        case "release-note":
          await handlers.releaseNote(interaction);
          break;

        case "model": {
          const subcommand = interaction.options.getSubcommand();
          switch (subcommand) {
            case "current":
              await handlers.modelCurrent(interaction);
              break;
            case "set":
              await handlers.modelSet(interaction);
              break;
            case "list":
              await handlers.modelList(interaction);
              break;
            case "refresh":
              await handlers.modelRefresh(interaction);
              break;
          }
          break;
        }

        case "config":
          await handlers.config(interaction);
          break;

        case "cron":
          await openCronPanel(interaction, cronService);
          break;

        case "newtopic":
          if (boundaries) await placeConversationBoundary(interaction, settingsService, boundaries);
          break;

        default:
          logger.warn("Unknown command", { commandName });
      }
    } catch (error) {
      metrics.increment("command.errors");
      (isSettingsRejection(error) ? logger.warn : logger.error)("Command execution failed", {
        error,
      });
      try {
        const reply =
          interaction.replied || interaction.deferred
            ? interaction.followUp.bind(interaction)
            : interaction.reply.bind(interaction);
        const settingsError = settingsErrorContainer(error);
        const container =
          settingsError ?? buildErrorContainer("コマンドの実行中にエラーが発生しました。");
        await reply(
          toNoticePayload(
            container,
            ["config", "cron", "newtopic"].includes(interaction.commandName),
          ),
        );
      } catch (replyError) {
        logger.error("Failed to send error message", { replyError });
      }
    }
  };
}

async function handleButtonInteraction(
  interaction: ButtonInteraction,
  settingsService: ISettingsService,
  modelService: IModelService,
  llmClient: ILLMClient,
  chatService: IChatService,
  webSearchEngine: WebSearchEngine,
  cronService: ICronService,
  apiKeyService?: IApiKeyService,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply(
      toNoticePayload(buildErrorContainer("このボタンはサーバー内でのみ使用できます。"), true),
    );
    return;
  }

  try {
    const { customId } = interaction;

    // 停止ボタン処理
    if (customId.startsWith("stop_response_")) {
      const messageId = customId.replace("stop_response_", "");
      const cancelled = chatService.cancelRequest(messageId);

      if (cancelled) {
        // キャンセル成功 - メッセージはmessageCreate.tsのAbortError処理で更新される
        await interaction.deferUpdate();
      } else {
        await interaction.reply(
          toNoticePayload(
            buildErrorContainer("既に完了しているか、該当するリクエストが見つかりません。"),
            true,
          ),
        );
      }
      return;
    }

    if (
      customId.startsWith("status_set:") ||
      customId === "status_toggle_free_only" ||
      customId === "status_toggle_llm_details"
    ) {
      await interaction.reply(
        toNoticePayload(
          buildSuccessNoticeContainer("設定の変更には /config を使ってください。", "設定パネル"),
          true,
        ),
      );
      return;
    }
    if (customId === "status_model_refresh") {
      await interaction.deferUpdate();
      await modelService.refreshCache();
    } else if (customId === "status_auto_reply_list") {
      // 自動応答チャンネル一覧は別メッセージで表示
      const settings = await settingsService.getGuildSettings(interaction.guildId);
      const channels = settings.autoReplyChannels;

      if (channels.length === 0) {
        await interaction.reply(
          toNoticePayload(
            buildSuccessNoticeContainer(
              "自動応答チャンネルは設定されていません。",
              "自動応答チャンネル一覧",
            ),
          ),
        );
      } else {
        await interaction.reply(
          toNoticePayload(
            buildSuccessNoticeContainer(
              formatAutoReplyChannelList(channels),
              "自動応答チャンネル一覧",
            ),
          ),
        );
      }
      return;
    } else {
      logger.warn("Unknown button customId", { customId });
      return;
    }

    // メッセージ再構築
    const guildKeyBalance = apiKeyService
      ? await guildBalanceText(apiKeyService, interaction.guildId)
      : undefined;
    const credits = guildKeyBalance === undefined ? await llmClient.getCredits() : { remaining: 0 };
    const cacheStatus = modelService.getCacheStatus();
    const updatedSettings = await settingsService.getGuildSettings(interaction.guildId);

    const message = buildStatusMessage({
      guildKeyBalance,
      credits,
      cacheStatus,
      settings: updatedSettings,
      webSearchEngine,
      version: packageJson.version,
      cronJobCount: cronService.countJobs(interaction.guildId),
    });

    await interaction.editReply(message);
  } catch (error) {
    (isSettingsRejection(error) ? logger.warn : logger.error)("Button interaction failed", {
      error,
      customId: interaction.customId,
    });
    try {
      const reply =
        interaction.replied || interaction.deferred
          ? interaction.followUp.bind(interaction)
          : interaction.reply.bind(interaction);
      const settingsError = settingsErrorContainer(error);
      const container = settingsError ?? buildErrorContainer("操作中にエラーが発生しました。");
      await reply(toNoticePayload(container, !settingsError));
    } catch (replyError) {
      logger.error("Failed to send error message", { replyError });
    }
  }
}
