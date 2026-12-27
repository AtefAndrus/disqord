import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ContainerBuilder,
  Interaction,
} from "discord.js";
import { isSettingsRejection } from "../../errors";
import type { WebSearchEngine } from "../../llm/tools/webSearch";
import type { IApiKeyService } from "../../services/apiKeyService";
import type { IChatService } from "../../services/chatService";
import type { ICronService } from "../../services/cronService";
import type { McpService } from "../../services/mcpService";
import type { IMediaModelService } from "../../services/mediaModelService";
import type { IModelService } from "../../services/modelService";
import type { ISettingsService } from "../../services/settingsService";
import { REGENERATE_BUTTON_PREFIX } from "../../utils/buttonBuilder";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  toNoticeEditPayload,
  toNoticePayload,
} from "../../utils/chatContainerBuilder";
import type { HiddenSwitches } from "../../utils/configPanel";
import type { IInFlightTracker } from "../../utils/inFlight";
import { logger } from "../../utils/logger";
import { metrics } from "../../utils/metrics";
import { EXPLAIN_COMMAND_NAME, EXPLAIN_RESTARTING_MESSAGE } from "../commands/explain";
import { handleAutocomplete } from "../commands/handlers";
import { INSPECT_INPUT_COMMAND_NAME } from "../commands/inspectInput";
import { REPORT_REPLY_COMMAND_NAME } from "../commands/reportReply";
import { buildMcpNotice, MCP_APPROVAL_PREFIX, MCP_CARD_GONE_MESSAGE } from "../mcpApprovalCard";
import type { IMcpApprovals } from "../mcpApprovals";
import { createConfigPanelHandler } from "./configPanelHandler";
import { createConnectHandler, openAccountPanel } from "./connectHandler";
import { handleCronPanelInteraction, openCronPanel } from "./cronPanelHandler";
import { handleExplainCommand, type IExplainConversation } from "./explainCommand";
import { INSPECT_RETRY_PREFIX, type InspectInputInteraction } from "./inspectInputCommand";
import { createMcpPanelHandler } from "./mcpPanelHandler";
import { REPORT_REPLY_PREFIX, type ReportReplyInteraction } from "./reportReplyCommand";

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
  model: (interaction: ChatInputCommandInteraction) => Promise<void>;
  status: (interaction: ChatInputCommandInteraction) => Promise<void>;
  stats?: (interaction: ChatInputCommandInteraction) => Promise<void>;
  config: (interaction: ChatInputCommandInteraction) => Promise<void>;
  releaseNote: (interaction: ChatInputCommandInteraction) => Promise<void>;
  releaseNoteAutocomplete: (interaction: AutocompleteInteraction) => Promise<void>;
}

export function createInteractionCreateHandler(
  handlers: CommandHandlers,
  settingsService: ISettingsService,
  modelService: IModelService,
  chatService: IChatService,
  webSearchEngine: WebSearchEngine,
  cronService: ICronService,
  inspectInput?: (interaction: InspectInputInteraction) => Promise<void>,
  apiKeyService?: IApiKeyService,
  tracker?: IInFlightTracker,
  explainConversation?: IExplainConversation,
  reportReply?: (interaction: ReportReplyInteraction) => Promise<void>,
  hiddenSwitches?: HiddenSwitches,
  codeExecutionAllowedDomains?: readonly string[],
  regenerate?: (interaction: ButtonInteraction) => Promise<void>,
  mediaModels?: IMediaModelService,
  /** Absent while the operator has MCP turned off. */
  mcpService?: McpService,
  mcpApprovals?: Pick<IMcpApprovals, "press">,
): (interaction: Interaction) => Promise<void> {
  const handleConnect = createConnectHandler(apiKeyService, settingsService);
  const handleConfig = createConfigPanelHandler(
    settingsService,
    modelService,
    webSearchEngine,
    apiKeyService,
    undefined,
    hiddenSwitches,
    codeExecutionAllowedDomains,
    mediaModels,
    mcpService !== undefined,
  );
  const handleMcp = mcpService && createMcpPanelHandler(mcpService, settingsService);
  return async function onInteractionCreate(interaction: Interaction): Promise<void> {
    if (
      (interaction.isButton() || interaction.isModalSubmit()) &&
      interaction.customId.startsWith("connect:")
    ) {
      await handleConnect(interaction);
      return;
    }
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === "release-note") {
        await handlers.releaseNoteAutocomplete(interaction);
        return;
      }
      await handleAutocomplete(
        interaction,
        settingsService,
        modelService,
        apiKeyService,
        mediaModels,
      );
      return;
    }

    if (
      (interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isChannelSelectMenu() ||
        interaction.isRoleSelectMenu() ||
        interaction.isModalSubmit()) &&
      interaction.customId.startsWith("cfg:")
    ) {
      await handleConfig(interaction);
      return;
    }

    if (
      handleMcp &&
      (interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isUserSelectMenu() ||
        interaction.isModalSubmit()) &&
      interaction.customId.startsWith("mcp:")
    ) {
      await handleMcp(interaction);
      return;
    }

    if (
      (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) &&
      interaction.customId.startsWith("cron:")
    ) {
      await handleCronPanelInteraction(interaction, cronService, settingsService, webSearchEngine);
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(MCP_APPROVAL_PREFIX)) {
      // Without the feature, a card from before it was turned off can still be pressed.
      const pressing =
        mcpApprovals?.press(interaction) ??
        interaction.reply(buildMcpNotice(MCP_CARD_GONE_MESSAGE)).catch((error: unknown) => {
          logger.warn("Failed to answer a press on an MCP confirmation card", { error });
        });
      tracker?.track(pressing);
      await pressing;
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

    if (interaction.isButton() && interaction.customId.startsWith(REGENERATE_BUTTON_PREFIX)) {
      if (!regenerate) return;
      const regeneration = regenerate(interaction);
      tracker?.track(regeneration);
      await regeneration;
      return;
    }

    if (
      reportReply &&
      (((interaction.isButton() || interaction.isStringSelectMenu()) &&
        interaction.customId.startsWith(REPORT_REPLY_PREFIX)) ||
        (interaction.isMessageContextMenuCommand() &&
          interaction.commandName === REPORT_REPLY_COMMAND_NAME))
    ) {
      if (interaction.isMessageContextMenuCommand())
        metrics.increment(`command.${interaction.commandName}`);
      try {
        await reportReply(interaction);
      } catch (error) {
        // The handler turns its own failures into a notice; what reaches here is sending the notice.
        logger.error("Failed to answer a reply report", { error });
      }
      return;
    }

    if (interaction.isButton()) {
      await handleButtonInteraction(interaction, chatService);
      return;
    }

    if (interaction.isMessageContextMenuCommand()) {
      if (interaction.commandName === EXPLAIN_COMMAND_NAME && apiKeyService && mediaModels) {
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
          mediaModels,
          explainConversation,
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

        case "stats":
          await handlers.stats?.(interaction);
          break;

        case "release-note":
          await handlers.releaseNote(interaction);
          break;

        case "model":
          await handlers.model(interaction);
          break;

        case "account":
          await openAccountPanel(interaction, apiKeyService);
          break;

        case "config":
          await handlers.config(interaction);
          break;

        case "cron":
          await openCronPanel(interaction, cronService);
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
        if (
          interaction.deferred &&
          !interaction.replied &&
          ["model", "account"].includes(interaction.commandName)
        ) {
          await interaction.editReply(toNoticeEditPayload(container));
          return;
        }
        await reply(
          toNoticePayload(
            container,
            ["account", "model", "config", "cron", "stats"].includes(interaction.commandName),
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
  chatService: IChatService,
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
    const guidance =
      customId === "status_model_refresh"
        ? {
            title: "モデルの確認と変更",
            text: "モデルキャッシュ更新は廃止しました。現在のモデルは `/model` で確認できます。管理者は `/model` の model オプションで変更できます。",
          }
        : customId === "status_auto_reply_list"
          ? {
              title: "設定パネル",
              text: "自動応答チャンネルは `/config` の「チャンネル」ページで確認できます。",
            }
          : null;
    if (guidance) {
      await interaction.reply(
        toNoticePayload(buildSuccessNoticeContainer(guidance.text, guidance.title), true),
      );
      return;
    }
    logger.warn("Unknown button customId", { customId });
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
