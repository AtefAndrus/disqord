import { type Client, ComponentType, type Interaction } from "discord.js";
import { MCP_MODAL_FIELDS } from "../../src/utils/mcpPanel";

export const INTERACTION_PREFIX = "[e2e-interaction] ";

const SECRET_MCP_FIELDS: readonly string[] = [MCP_MODAL_FIELDS.token, MCP_MODAL_FIELDS.address];
/** The link to sign in to an MCP server. Whoever has it can have their own account registered. */
const SIGN_IN_LINK = /https?:\/\/[^\s)]*[?&]code_challenge=[^\s)]*/g;

const RESPONSES = [
  "reply",
  "followUp",
  "deferReply",
  "deferUpdate",
  "editReply",
  "update",
  "deleteReply",
  "showModal",
] as const;

/** The text a user reads in a response payload: texts, `[button labels]`, `field=` prefills. */
export function responseTexts(payload: unknown): string[] {
  const texts: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const part = node as Record<string, unknown>;
    for (const key of ["content", "title", "description"]) {
      if (typeof part[key] === "string") texts.push(part[key].replace(SIGN_IN_LINK, "(hidden)"));
    }
    if (part.type === ComponentType.Button && typeof part.label === "string") {
      texts.push(`[${part.label}]`);
    }
    if (part.type === ComponentType.TextInput) {
      texts.push(`${part.custom_id}=${JSON.stringify(part.value ?? null)}`);
    }
    Object.values(part).forEach(walk);
  };
  if (typeof payload === "string") return [payload];
  // Builders turn into plain components through toJSON; files hold only bytes.
  const json = JSON.stringify(payload, (key, value) => (key === "files" ? undefined : value));
  if (json !== undefined) walk(JSON.parse(json));
  return texts;
}

function received(interaction: Interaction): Record<string, unknown> | undefined {
  if (interaction.isCommand()) {
    const got = `/${interaction.commandName}`;
    return interaction.isChatInputCommand()
      ? { got, options: interaction.options.data.map(option) }
      : { got };
  }
  if (!interaction.isMessageComponent() && !interaction.isModalSubmit()) return undefined;
  const id = interaction.customId;
  // The OpenRouter connection carries an authorization code and the id of a pending request.
  const secret = id.startsWith("connect:");
  const got = secret ? id.split(":").slice(0, 3).join(":") : id;
  if (interaction.isModalSubmit()) {
    const input = interaction.fields.fields.map((field) => [
      field.customId,
      secret || (id.startsWith("mcp:") && SECRET_MCP_FIELDS.includes(field.customId))
        ? "(hidden)"
        : "value" in field
          ? field.value
          : "values" in field
            ? field.values
            : null,
    ]);
    return { got, input };
  }
  return interaction.isAnySelectMenu() ? { got, values: interaction.values } : { got };
}

function option({ name, value, options }: CommandOption): unknown {
  return options ? { name, options: options.map(option) } : { name, value };
}
interface CommandOption {
  name: string;
  value?: string | number | boolean;
  options?: readonly CommandOption[];
}

/** Logs what the user sent and, as the handler answers, the text or the error of each response. */
export function observeInteraction(interaction: Interaction, log: (line: string) => void): void {
  const entry = received(interaction);
  if (!entry) return;
  // A line that cannot be built is reported as such, so that recording never changes a response.
  const write = (fields: () => Record<string, unknown>): void => {
    let line: string;
    try {
      line = JSON.stringify(fields());
    } catch (error) {
      line = JSON.stringify({ unrecorded: String(error), for: entry.got });
    }
    log(`${INTERACTION_PREFIX}${line}`);
  };
  write(() => entry);
  const target = interaction as unknown as Record<string, unknown>;
  for (const name of RESPONSES) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = async (...args: unknown[]): Promise<unknown> => {
      let result: unknown;
      try {
        result = await original.apply(interaction, args);
      } catch (error) {
        write(() => ({ failed: name, for: entry.got, error: String(error) }));
        throw error;
      }
      write(() => ({ sent: name, for: entry.got, texts: responseTexts(args[0]) }));
      return result;
    };
  }
}

/** `target` is a client or `Client.prototype`; listeners it registers after this call are observed. */
export function observeClient(target: Client, log: (line: string) => void): void {
  const on = target.on as (event: string, listener: (...args: unknown[]) => void) => Client;
  // The preload runs before the bot creates its client, so it cannot register a listener ahead of
  // the bot's own; it wraps that one as it is registered.
  target.on = function (this: Client, event: string, listener: (...args: unknown[]) => void) {
    if (event !== "interactionCreate") return on.call(this, event, listener);
    return on.call(this, event, function (this: Client, ...args) {
      observeInteraction(args[0] as Interaction, log);
      return listener.apply(this, args);
    });
  } as typeof target.on;
}
