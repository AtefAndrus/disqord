import { expect, mock, test } from "bun:test";
import { ButtonBuilder, ButtonStyle, Client, ComponentType, type Interaction } from "discord.js";
import {
  INTERACTION_PREFIX,
  observeClient,
  responseTexts,
} from "../../../scripts/e2e/interactions";

const user = { id: "1", username: "u", discriminator: "0", avatar: null };

/** Delivers a raw gateway interaction to `handler` through a real client whose REST is a mock. */
async function deliver(
  raw: Record<string, unknown>,
  handler: (interaction: Interaction) => Promise<unknown>,
  post: () => Promise<unknown> = async () => undefined,
): Promise<unknown[]> {
  const client = new Client({ intents: [] });
  client.rest.post = mock(post) as typeof client.rest.post;
  const lines: string[] = [];
  observeClient(client, (line) => lines.push(line));
  let handled: Promise<unknown> | undefined;
  client.on("interactionCreate", (interaction) => {
    handled = handler(interaction);
  });
  const { actions } = client as unknown as {
    actions: { InteractionCreate: { handle: (data: unknown) => void } };
  };
  actions.InteractionCreate.handle({
    id: "10",
    application_id: "11",
    token: "interaction-token",
    version: 1,
    channel_id: "12",
    user,
    entitlements: [],
    authorizing_integration_owners: {},
    attachment_size_limit: 0,
    locale: "ja",
    ...raw,
  });
  await handled;
  expect(lines.every((line) => line.startsWith(INTERACTION_PREFIX))).toBe(true);
  return lines.map((line) => JSON.parse(line.slice(INTERACTION_PREFIX.length)));
}

const message = {
  id: "20",
  channel_id: "12",
  author: user,
  content: "",
  timestamp: "2026-01-01T00:00:00Z",
  attachments: [],
  embeds: [],
  mentions: [],
  mention_roles: [],
  type: 0,
};
const modal = (custom_id: string, field: string, value: string): Record<string, unknown> => ({
  type: 5,
  data: {
    custom_id,
    components: [{ type: 18, id: 1, component: { type: 4, id: 2, custom_id: field, value } }],
  },
});

test("a command is logged with its options, then the text of the reply", async () => {
  const lines = await deliver(
    {
      type: 2,
      data: {
        id: "30",
        name: "model",
        type: 1,
        options: [{ name: "kind", type: 3, value: "画像生成" }],
      },
    },
    async (interaction) => {
      if (interaction.isChatInputCommand()) await interaction.reply({ content: "変更しました" });
    },
  );
  expect(lines).toEqual([
    { got: "/model", options: [{ name: "kind", value: "画像生成" }] },
    { sent: "reply", for: "/model", texts: ["変更しました"] },
  ]);
});

test("a selection is logged with its values", async () => {
  const lines = await deliver(
    {
      type: 3,
      message,
      data: { custom_id: "cfg:pick", component_type: ComponentType.StringSelect, values: ["high"] },
    },
    async () => undefined,
  );
  expect(lines).toEqual([{ got: "cfg:pick", values: ["high"] }]);
});

test("a submitted form is logged with its input, and a failed response with its error", async () => {
  const lines = await deliver(
    modal("cfg:modal:sampling", "temperature", "3"),
    async (interaction) => {
      if (!interaction.isModalSubmit()) return;
      // The handler still sees the failure.
      await expect(interaction.reply({ content: "x" })).rejects.toThrow("Unknown interaction");
    },
    async () => {
      throw new Error("Unknown interaction");
    },
  );
  expect(lines).toEqual([
    { got: "cfg:modal:sampling", input: [["temperature", "3"]] },
    { failed: "reply", for: "cfg:modal:sampling", error: "Error: Unknown interaction" },
  ]);
});

test("a response that cannot be recorded still succeeds for the handler", async () => {
  const lines = await deliver(
    { type: 2, data: { id: "30", name: "help", type: 1 } },
    async (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      const payload = { content: "x", unknown: 1n };
      await expect(interaction.reply(payload)).resolves.toBeDefined();
    },
  );
  expect(lines).toEqual([
    { got: "/help", options: [] },
    { unrecorded: expect.stringContaining("BigInt"), for: "/help" },
  ]);
});

test("the authorization code of the OpenRouter connection is not logged", async () => {
  const lines = await deliver(
    modal("connect:code:user:pending-id", "code", "auth-code"),
    async (interaction) => {
      if (interaction.isModalSubmit()) await interaction.deferUpdate();
    },
  );
  expect(lines).toEqual([
    { got: "connect:code:user", input: [["code", "(hidden)"]] },
    { sent: "deferUpdate", for: "connect:code:user", texts: [] },
  ]);
});

test("the token of an MCP server is not logged, and the other fields are", async () => {
  const form = (field: string, value: string): Promise<unknown[]> =>
    deliver(modal("mcp:register", field, value), async () => undefined);
  expect(await form("token", "secret-token")).toEqual([
    { got: "mcp:register", input: [["token", "(hidden)"]] },
  ]);
  expect(await form("address", "http://127.0.0.1:47631/callback?code=secret")).toEqual([
    { got: "mcp:register", input: [["address", "(hidden)"]] },
  ]);
  expect(await form("name", "docs")).toEqual([{ got: "mcp:register", input: [["name", "docs"]] }]);
});

test("response texts cover nested components, button labels, and prefilled fields, not files", () => {
  const button = new ButtonBuilder()
    .setCustomId("retry")
    .setLabel("もう一度入力")
    .setStyle(ButtonStyle.Primary);
  expect(
    responseTexts({
      components: [
        { type: 17, components: [{ type: 10, content: "**temperature**: 0〜2" }] },
        { type: 1, components: [button] },
        { type: 18, label: "seed", component: { type: 4, custom_id: "seed", value: "7" } },
      ],
      files: [{ name: "a.md", description: "bytes" }],
    }),
  ).toEqual(["**temperature**: 0〜2", "[もう一度入力]", 'seed="7"']);
  expect(
    responseTexts({
      content: "1. [開く](https://auth.example/authorize?state=a&code_challenge=b&x=c)を押す",
    }),
  ).toEqual(["1. [開く]((hidden))を押す"]);
  expect(responseTexts("plain")).toEqual(["plain"]);
  expect(responseTexts(undefined)).toEqual([]);
});
