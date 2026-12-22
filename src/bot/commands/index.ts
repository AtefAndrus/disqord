import { REST, Routes } from "discord.js";
import { accountCommand } from "./account";
import { configCommand } from "./config";
import { cronCommand } from "./cron";
import { explainCommand } from "./explain";
import { helpCommand } from "./help";
import { inspectInputCommand } from "./inspectInput";
import { modelCommand } from "./model";
import { releaseNoteCommand } from "./releaseNote";
import { reportReplyCommand } from "./reportReply";
import { statsCommand } from "./stats";
import { statusCommand } from "./status";

export const commandDefinitions = [
  helpCommand,
  accountCommand,
  statusCommand,
  modelCommand,
  configCommand,
  cronCommand,
  releaseNoteCommand,
  statsCommand,
  inspectInputCommand,
  explainCommand,
  reportReplyCommand,
];

export async function registerCommands(applicationId: string, token: string): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(token);
  const commands = commandDefinitions.map((command) => command.toJSON());

  await rest.put(Routes.applicationCommands(applicationId), { body: commands });
}
