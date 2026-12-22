import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  ContextMenuCommandBuilder,
  InteractionContextType,
} from "discord.js";

export const REPORT_REPLY_COMMAND_NAME = "返答を報告";

export const reportReplyCommand = new ContextMenuCommandBuilder()
  .setName(REPORT_REPLY_COMMAND_NAME)
  .setType(ApplicationCommandType.Message)
  .setContexts(InteractionContextType.Guild)
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall);
