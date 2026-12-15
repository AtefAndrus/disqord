import type {
  APIApplicationCommandOption,
  RESTPostAPIApplicationCommandsJSONBody,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import { ApplicationCommandOptionType, ApplicationCommandType } from "discord.js";

interface CommandRow {
  command: string;
  description: string;
}

function flattenCommand(cmd: RESTPostAPIChatInputApplicationCommandsJSONBody): CommandRow[] {
  const rows: CommandRow[] = [];
  const options = (cmd.options ?? []) as APIApplicationCommandOption[];

  const hasSubcommands = options.some(
    (opt) =>
      opt.type === ApplicationCommandOptionType.Subcommand ||
      opt.type === ApplicationCommandOptionType.SubcommandGroup,
  );

  if (!hasSubcommands) {
    rows.push({
      command: `/${cmd.name}${formatOptionHints(options)}`,
      description: cmd.description,
    });
    return rows;
  }

  for (const opt of options) {
    if (opt.type === ApplicationCommandOptionType.Subcommand) {
      const optionHints = formatOptionHints(opt.options);
      rows.push({
        command: `/${cmd.name} ${opt.name}${optionHints}`,
        description: opt.description,
      });
    } else if (opt.type === ApplicationCommandOptionType.SubcommandGroup) {
      const groupOptions = (opt.options ?? []) as APIApplicationCommandOption[];
      for (const sub of groupOptions) {
        if (sub.type === ApplicationCommandOptionType.Subcommand) {
          const optionHints = formatOptionHints(sub.options);
          rows.push({
            command: `/${cmd.name} ${opt.name} ${sub.name}${optionHints}`,
            description: sub.description,
          });
        }
      }
    }
  }

  return rows;
}

function formatOptionHints(options?: APIApplicationCommandOption[]): string {
  if (!options) return "";
  const params = options.filter(
    (o) =>
      o.type !== ApplicationCommandOptionType.Subcommand &&
      o.type !== ApplicationCommandOptionType.SubcommandGroup,
  );
  if (params.length === 0) return "";
  return ` ${params.map((p) => (p.required ? `<${p.name}>` : `[${p.name}]`)).join(" ")}`;
}

export function flattenCommandDefinitions(
  commands: readonly RESTPostAPIApplicationCommandsJSONBody[],
): CommandRow[] {
  return commands.flatMap((command) =>
    command.type === undefined || command.type === ApplicationCommandType.ChatInput
      ? flattenCommand(command)
      : [],
  );
}
