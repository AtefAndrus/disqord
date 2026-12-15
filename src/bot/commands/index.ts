import { REST, Routes } from "discord.js";
import { configCommand } from "./config";
import { connectCommand, disconnectCommand } from "./connect";
import { cronCommand } from "./cron";
import { explainCommand } from "./explain";
import { helpCommand } from "./help";
import { inspectInputCommand } from "./inspectInput";
import { modelCommand } from "./model";
import { newtopicCommand } from "./newtopic";
import { releaseNoteCommand } from "./releaseNote";
import { statusCommand } from "./status";

export const commandDefinitions = [
  helpCommand,
  connectCommand,
  disconnectCommand,
  statusCommand,
  modelCommand,
  configCommand,
  cronCommand,
  newtopicCommand,
  releaseNoteCommand,
  inspectInputCommand,
  explainCommand,
];

export async function registerCommands(applicationId: string, token: string): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(token);
  const commands = commandDefinitions.map((command) => command.toJSON());

  await rest.put(Routes.applicationCommands(applicationId), { body: commands });
}
