import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  ChannelType,
  ComponentType,
  type Interaction,
  MessageFlags,
  MessageFlagsBitField,
  type ModalBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { createConfigPanelHandler } from "../../../../src/bot/events/configPanelHandler";
import {
  type CommandHandlers,
  createInteractionCreateHandler,
} from "../../../../src/bot/events/interactionCreate";
import { GuildSettingsRepository } from "../../../../src/db/repositories/guildSettings";
import { applyMigrations } from "../../../../src/db/schema";
import { describeSearchBilling } from "../../../../src/llm/tools/webSearch";
import type { IChatService } from "../../../../src/services/chatService";
import type { ICronService } from "../../../../src/services/cronService";
import type { McpServerView } from "../../../../src/services/mcpService";
import type { IModelService } from "../../../../src/services/modelService";
import { settingsPermissionDeniedMessage } from "../../../../src/services/settingsAuthorization";
import { SettingsService } from "../../../../src/services/settingsService";
import {
  buildConfigPanel,
  CONFIG_SWITCHES,
  type ConfigSwitch,
  configCustomId,
  needsConfirmation,
  scopedEditId,
} from "../../../../src/utils/configPanel";
import { createMockApiKeyService, createMockMediaModels } from "../../../helpers/mockFactories";

type FieldValues = string[] | Record<string, string | string[]>;

const SELECT_FIELDS = ["reasoning_effort", "verbosity"];

let followUpSeq = 0;

function interaction(
  customId: string,
  kind = "button",
  values: FieldValues = [],
  manage = true,
  roles: string[] = [],
) {
  const memberPermissions = new PermissionsBitField(
    manage ? [PermissionFlagsBits.ManageGuild] : [],
  );
  const fetchMember = mock(async () => ({
    id: "actor",
    permissions: memberPermissions,
    roles: { cache: new Map(roles.map((id) => [id, {}])) },
  }));
  const permissionsFor = mock(() => new PermissionsBitField(PermissionFlagsBits.ViewChannel));
  const fetchThreadMember = mock(async () => ({}));
  const fetchParent = mock(async () => ({}));
  const followUpMessage = { id: `follow-up-${++followUpSeq}` };
  const fixture = {
    customId,
    guildId: "guild",
    channelId: "100",
    channel: { guildId: "guild", isDMBased: () => false, isThread: () => false },
    guild: null as unknown,
    user: { id: "actor" },
    values: Array.isArray(values) ? values : [],
    roles: new Map<string, { managed: boolean }>(),
    member: { roles },
    memberPermissions,
    client: {
      user: { id: "bot" },
      channels: {
        fetch: mock(async (_id: string) => ({
          type: ChannelType.PublicThread as ChannelType,
          permissionsFor,
          members: { fetch: fetchThreadMember },
          guildId: "guild",
          isDMBased: () => false,
          isThread: () => true,
          parentId: "100",
        })),
      },
      guilds: {
        fetch: mock(async () => ({
          members: { fetch: fetchMember },
          channels: { fetch: fetchParent },
        })),
      },
    },
    fetchMember,
    permissionsFor,
    fetchThreadMember,
    fetchParent,
    isAutocomplete: () => false,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "string",
    isChannelSelectMenu: () => kind === "channel",
    isRoleSelectMenu: () => kind === "role",
    isModalSubmit: () => kind === "modal",
    message: undefined as unknown,
    isFromMessage: () => fixture.message !== undefined,
    fields: {
      getTextInputValue: mock((id: string) => {
        if (Array.isArray(values)) return values[0];
        // discord.js throws when a field is read as another kind of component.
        if (SELECT_FIELDS.includes(id)) throw new TypeError(`${id} is not a text input`);
        const value = values[id];
        return typeof value === "string" ? value : "";
      }),
      getStringSelectValues: mock((id: string) => {
        if (!SELECT_FIELDS.includes(id)) throw new TypeError(`${id} is not a select menu`);
        if (Array.isArray(values)) return [];
        const value = values[id];
        if (value === undefined) return [];
        return Array.isArray(value) ? value : [value];
      }),
    },
    showModal: mock(async (_modal: ModalBuilder): Promise<void> => {}),
    isChatInputCommand: () => false,
    replied: false,
    deferred: false,
    reply: mock(async (_payload: unknown): Promise<void> => {}),
    followUp: mock(async (_payload: unknown): Promise<{ id: string }> => followUpMessage),
    // discord.js marks the interaction replied once update() succeeds.
    update: mock(async (_payload: unknown): Promise<void> => {
      fixture.replied = true;
    }),
    editReply: mock(async (_payload: unknown): Promise<void> => {}),
    fetchReply: mock(async (): Promise<unknown> => fixture.message),
    deleteReply: mock(async (): Promise<void> => {}),
    deferUpdate: mock(async (): Promise<void> => {
      fixture.deferred = true;
    }),
    deferReply: mock(async (_payload: unknown): Promise<void> => {
      fixture.deferred = true;
    }),
  };
  return Object.assign(fixture, { followUpMessage });
}
/** A posted message as discord.js returns it, holding only the given buttons. */
function messageWithButtons(...customIds: string[]) {
  return {
    components: [
      {
        type: ComponentType.Container,
        components: [
          {
            type: ComponentType.ActionRow,
            components: customIds.map((customId) => ({ type: ComponentType.Button, customId })),
          },
        ],
      },
    ],
  };
}
function flags(payload: unknown): number {
  return (payload as { flags: number }).flags;
}

describe("config panel interactions", () => {
  let db: Database;
  let service: SettingsService;
  let model: IModelService;
  let handler: (value: Interaction) => Promise<void>;
  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    service = new SettingsService(new GuildSettingsRepository(db, "free/model"));
    model = {
      isFreeModel: mock(async () => true),
      isFreeModelWithFreshData: mock(async () => true),
      getModelDetails: mock(async () => null),
      refreshCache: mock(async () => {}),
    } as unknown as IModelService;
    handler = createInteractionCreateHandler(
      {} as CommandHandlers,
      service,
      model,
      { cancelAll: mock(() => {}), isClosing: false } as unknown as IChatService,
      "perplexity",
      {} as ICronService,
    );
  });
  afterEach(() => {
    db.close();
  });
  describe("the MCP page", () => {
    const registration: McpServerView = {
      server: {
        id: "00000000-0000-0000-0000-000000000000",
        guildId: "g",
        name: "docs",
        url: "https://private.example/mcp",
        registeredBy: "777",
        everyone: false,
        token: null,
        signInId: null,
        version: 1,
        createdAt: 0,
      },
      users: [],
      roles: [],
      tools: [],
      signedOut: false,
    };
    const withMcp = (): typeof handler =>
      createConfigPanelHandler(
        service,
        model,
        "perplexity",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { list: () => [registration], acceptsTokens: true },
      ) as typeof handler;
    const choose = async (
      handle: typeof handler,
      page: string,
      { manage = true, ephemeral = true } = {},
    ) => {
      const fixture = Object.assign(interaction("cfg:page", "string", [page], manage), {
        isMessageComponent: () => true,
      });
      fixture.message = {
        flags: new MessageFlagsBitField(ephemeral ? MessageFlags.Ephemeral : []),
      };
      await handle(fixture as unknown as Interaction);
      return fixture;
    };

    test("lists the registrations only on a panel that others cannot see, and needs the permission", async () => {
      const shown = JSON.stringify((await choose(withMcp(), "mcp")).update.mock.calls[0][0]);
      expect(shown).toContain("**登録** 1 / 5 件");
      expect(shown).toContain('"custom_id":"mcp:add"');
      for (const detail of ["private.example", "777"]) expect(shown).toContain(detail);
      const posted = await choose(withMcp(), "mcp", { ephemeral: false });
      const visible = JSON.stringify(posted.update.mock.calls[0][0]);
      expect(visible).toContain('"custom_id":"mcp:open"');
      for (const detail of ["**登録**", "private.example", "777", "docs"])
        expect(visible).not.toContain(detail);
      const refused = await choose(withMcp(), "mcp", { manage: false });
      expect(refused.update).not.toHaveBeenCalled();
      expect(JSON.stringify(refused.reply.mock.calls[0][0])).toContain("サーバーの管理");
    });

    test("stays in the menu of the other pages", async () => {
      const response = await choose(withMcp(), "response");
      expect(JSON.stringify(response.update.mock.calls[0][0])).toContain('"value":"mcp"');
      const prompts = await choose(withMcp(), "prompts");
      expect(JSON.stringify(prompts.editReply.mock.calls[0][0])).toContain('"value":"mcp"');
      const scope = interaction("cfg:prompts:scope", "string", ["channel"]);
      await withMcp()(scope as unknown as Interaction);
      expect(JSON.stringify(scope.editReply.mock.calls[0][0])).toContain('"value":"mcp"');
    });

    test("is neither offered nor opened while MCP is off", async () => {
      const refused = await choose(handler, "mcp");
      expect(refused.update).not.toHaveBeenCalled();
      expect(JSON.stringify(refused.reply.mock.calls[0][0])).toContain("無効です");
      const response = await choose(handler, "response");
      expect(JSON.stringify(response.update.mock.calls[0][0])).not.toContain("mcp");
    });
  });

  test("opens the channel page and shows inherited channel values without exposing personal values", async () => {
    const actor = {
      permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
      roleIds: [],
    };
    const parent = { scope: "channel", channelId: "100" } as const;
    await service.writeScopedSetting(
      "guild",
      parent,
      { item: "systemPrompt", value: "parent setting" },
      { userId: "actor", actor },
    );
    await service.writeScopedSetting(
      "guild",
      { scope: "user", userId: "200" },
      {
        item: "systemPrompt",
        value: "private setting",
      },
      { userId: "200" },
    );
    const page = interaction("cfg:page", "string", ["prompts"], false);
    await handler(page as unknown as Interaction);
    expect(JSON.stringify(page.editReply.mock.calls[0][0])).toContain("cfg:prompts:scope");
    const scope = interaction("cfg:prompts:scope", "string", ["channel"], false);
    await handler(scope as unknown as Interaction);
    expect(JSON.stringify(scope.editReply.mock.calls[0][0])).toContain("cfg:prompts:channel");
    const select = interaction("cfg:prompts:channel", "channel", ["101"], false);
    select.user.id = "200";
    await handler(select as unknown as Interaction);
    const reply = JSON.stringify(select.editReply.mock.calls[0][0]);
    expect(reply).toContain("parent setting（親チャンネル）");
    expect(reply).not.toContain("private setting");
    const personal = interaction("cfg:personal", "button", [], false);
    personal.user.id = "200";
    await handler(personal as unknown as Interaction);
    expect(personal.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(personal.editReply.mock.calls[0][0])).toContain(
      "private setting（自分）",
    );
  });

  test("a channel the presser cannot view is refused before reading its settings", async () => {
    const read = spyOn(service, "getScopedSettings");
    const select = interaction("cfg:prompts:channel", "channel", ["101"], false);
    select.permissionsFor.mockReturnValue(new PermissionsBitField());
    await handler(select as unknown as Interaction);
    expect(select.editReply).not.toHaveBeenCalled();
    expect(JSON.stringify(select.followUp.mock.calls)).toContain(
      "対象のチャンネルを確認できませんでした。",
    );
    expect(read).not.toHaveBeenCalled();
    expect(select.client.guilds.fetch).toHaveBeenCalledWith({ guild: "guild", force: true });
    expect(select.fetchParent).toHaveBeenCalledWith("100", { force: true });
  });

  test("a channel that cannot be fetched gets the same notice", async () => {
    const select = interaction("cfg:prompts:channel", "channel", ["101"], false);
    select.client.channels.fetch.mockRejectedValue({ status: 404 });
    await handler(select as unknown as Interaction);
    expect(select.editReply).not.toHaveBeenCalled();
    expect(JSON.stringify(select.followUp.mock.calls)).toContain(
      "対象のチャンネルを確認できませんでした。",
    );
  });

  test("private threads refuse nonmembers without ManageThreads even with access to the parent", async () => {
    const select = interaction("cfg:prompts:channel", "channel", ["101"], false);
    const channel = await select.client.channels.fetch("101");
    select.client.channels.fetch.mockResolvedValue({ ...channel, type: ChannelType.PrivateThread });
    select.fetchThreadMember.mockRejectedValue({ status: 404 });
    await handler(select as unknown as Interaction);
    expect(select.editReply).not.toHaveBeenCalled();
    expect(JSON.stringify(select.followUp.mock.calls)).toContain(
      "対象のチャンネルを確認できませんでした。",
    );
    expect(select.fetchThreadMember).toHaveBeenCalledWith({ member: "actor", force: true });
  });

  test("thread managers can view a private thread without joining", async () => {
    const select = interaction("cfg:prompts:channel", "channel", ["101"], false);
    const channel = await select.client.channels.fetch("101");
    select.client.channels.fetch.mockResolvedValue({ ...channel, type: ChannelType.PrivateThread });
    select.permissionsFor.mockReturnValue(
      new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageThreads]),
    );
    await handler(select as unknown as Interaction);
    expect(select.fetchThreadMember).not.toHaveBeenCalled();
    expect(select.editReply).toHaveBeenCalledTimes(1);
  });

  test("a private thread member can see the settings without managing the guild", async () => {
    const select = interaction("cfg:prompts:channel", "channel", ["101"], false);
    const channel = await select.client.channels.fetch("101");
    select.client.channels.fetch.mockResolvedValue({ ...channel, type: ChannelType.PrivateThread });
    await handler(select as unknown as Interaction);
    expect(select.fetchThreadMember).toHaveBeenCalledWith({ member: "actor", force: true });
    expect(select.editReply).toHaveBeenCalledTimes(1);
  });

  test("channel access is checked again before editing, saving and removing", async () => {
    const target = { scope: "channel", channelId: "101" } as const;
    const open = interaction(scopedEditId("systemPrompt", target));
    await handler(open as unknown as Interaction);
    const modal = open.showModal.mock.calls[0][0].toJSON().custom_id;
    for (const event of [
      interaction(scopedEditId("systemPrompt", target)),
      interaction(modal, "modal", ["draft"]),
      interaction("cfg:prompts:remove:systemPrompt:channel:101:0"),
    ]) {
      event.permissionsFor.mockReturnValue(new PermissionsBitField());
      await handler(event as unknown as Interaction);
      expect(event.showModal).not.toHaveBeenCalled();
      expect(
        JSON.stringify([
          ...event.reply.mock.calls,
          ...event.editReply.mock.calls,
          ...event.followUp.mock.calls,
        ]),
      ).toContain("対象のチャンネルを確認できませんでした。");
      expect((await service.getScopedSettings("guild", target)).version).toBe(0);
    }
  });

  test("removing an override from a stale channel panel preserves another administrator's prompt", async () => {
    const target = { scope: "channel", channelId: "101" } as const;
    const actor = {
      permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
      roleIds: [],
    };
    await service.writeScopedSetting(
      "guild",
      target,
      { item: "systemPrompt", value: "original prompt" },
      { userId: "actor", actor },
    );
    const select = interaction("cfg:prompts:channel", "channel", [target.channelId]);
    await handler(select as unknown as Interaction);
    const { components } = select.editReply.mock.calls[0][0] as { components: unknown[] };
    const panel = JSON.stringify(components);
    const customId = /cfg:prompts:remove:systemPrompt:[^"]+/.exec(panel)?.[0];
    if (!customId) throw new Error("Missing remove button for the system prompt");

    await service.writeScopedSetting(
      "guild",
      target,
      { item: "systemPrompt", value: "new prompt" },
      { userId: "other-admin", actor },
    );
    const remove = interaction(customId, "button");
    await handler(remove as unknown as Interaction);
    expect((await service.getScopedSettings("guild", target)).systemPrompt).toBe("new prompt");
    expect(JSON.stringify(remove.followUp.mock.calls)).toContain(
      "パネルを表示した後に設定が変わったため、削除しませんでした。",
    );
  });

  test("pins a modal to its channel and rechecks guild authorization on submit and removal", async () => {
    const target = { scope: "channel", channelId: "101" } as const;
    await service.setAdminRoleId("guild", "admin");
    const edit = interaction(scopedEditId("systemPrompt", target), "button", [], false, ["admin"]);
    await handler(edit as unknown as Interaction);
    const id = edit.showModal.mock.calls[0][0].toJSON().custom_id;
    expect(id).toBe("cfg:modal:systemPrompt:channel:101:0");
    const denied = interaction(id, "modal", ["forbidden"], false, ["admin"]);
    denied.fetchMember.mockResolvedValue({
      id: "actor",
      permissions: new PermissionsBitField(),
      roles: { cache: new Map() },
    });
    await handler(denied as unknown as Interaction);
    expect(denied.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(denied.editReply.mock.calls[0][0])).toContain("管理");
    expect(await service.getScopedSettings("guild", target)).toMatchObject({
      version: 0,
      systemPrompt: null,
    });

    const submit = interaction(id, "modal", ["new prompt"], false, ["admin"]);
    await handler(submit as unknown as Interaction);
    expect(await service.getScopedSettings("guild", target)).toMatchObject({
      version: 1,
      systemPrompt: "new prompt",
    });
    expect(
      await service.getScopedSettings("guild", { scope: "channel", channelId: "100" }),
    ).toMatchObject({ version: 0, systemPrompt: null });
    const stale = interaction(
      "cfg:prompts:remove:systemPrompt:channel:101:0",
      "button",
      [],
      false,
      ["admin"],
    );
    await handler(stale as unknown as Interaction);
    expect(JSON.stringify(stale.followUp.mock.calls)).toContain(
      "パネルを表示した後に設定が変わったため、削除しませんでした。最新の内容を確かめて、必要ならもう一度押してください。",
    );
    const remove = interaction(
      "cfg:prompts:remove:systemPrompt:channel:101:1",
      "button",
      [],
      false,
    );
    await handler(remove as unknown as Interaction);
    expect(await service.getScopedSettings("guild", target)).toMatchObject({
      version: 1,
      systemPrompt: "new prompt",
    });
    const authorized = interaction(
      "cfg:prompts:remove:systemPrompt:channel:101:1",
      "button",
      [],
      false,
      ["admin"],
    );
    await handler(authorized as unknown as Interaction);
    expect(await service.getScopedSettings("guild", target)).toMatchObject({
      version: 2,
      systemPrompt: null,
    });
  });

  test("a version conflict exposes both values privately and retries the draft at the current version", async () => {
    const target = { scope: "user", userId: "200" } as const;
    const event = (id: string, kind: string, values: string[] = []) => {
      const press = interaction(id, kind, values, false);
      press.user.id = target.userId;
      return press;
    };
    const open = event(scopedEditId("systemPrompt", target), "button");
    await handler(open as unknown as Interaction);
    const modal = open.showModal.mock.calls[0][0].toJSON();
    await service.writeScopedSetting(
      "guild",
      target,
      { item: "systemPrompt", value: "stored after opening" },
      { userId: target.userId },
    );
    const submit = event(modal.custom_id, "modal", ["draft from the modal"]);
    await handler(submit as unknown as Interaction);
    expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const rejection = JSON.stringify(submit.editReply.mock.calls[0][0]);
    expect(rejection).toContain("stored after opening");
    expect(rejection).toContain("draft from the modal");
    expect((await service.getScopedSettings("guild", target)).systemPrompt).toBe(
      "stored after opening",
    );
    const draftId = rejection.match(/cfg:draft:[\w-]{12}/)?.[0] ?? "";
    const retry = event(draftId, "button");
    await handler(retry as unknown as Interaction);
    const retryModal = retry.showModal.mock.calls[0][0].toJSON();
    expect(retryModal.custom_id).toBe("cfg:modal:systemPrompt:user:1");
    expect(JSON.stringify(retryModal)).toContain("draft from the modal");
    const valid = event(retryModal.custom_id, "modal", ["draft from the modal"]);
    await handler(valid as unknown as Interaction);
    expect(await service.getScopedSettings("guild", target)).toMatchObject({
      version: 2,
      systemPrompt: "draft from the modal",
    });
  });

  test.each([
    ["empty", ""],
    ["whitespace-only", " \n\t "],
    ["omitted", undefined],
  ] as const)(
    "a %s system prompt submission clears the override and shows the inherited prompt",
    async (_label, input) => {
      const actor = {
        userId: "actor",
        actor: {
          permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
          roleIds: [],
        },
      };
      const target = { scope: "channel", channelId: "101" } as const;
      await service.writeScopedSetting(
        "guild",
        { scope: "channel", channelId: "100" },
        { item: "systemPrompt", value: "parent prompt" },
        actor,
      );
      await service.writeScopedSetting(
        "guild",
        target,
        { item: "systemPrompt", value: "thread prompt" },
        actor,
      );

      const submit = interaction(
        "cfg:modal:systemPrompt:channel:101:1",
        "modal",
        input === undefined ? [] : [input],
      );
      await handler(submit as unknown as Interaction);

      expect(await service.getScopedSettings("guild", target)).toMatchObject({
        version: 2,
        systemPrompt: null,
      });
      expect(JSON.stringify(submit.editReply.mock.calls[0][0])).toContain(
        "parent prompt（親チャンネル）",
      );
    },
  );

  describe("saving a corrected draft", () => {
    const guild = { scope: "guild" } as const;
    const editId = scopedEditId("sampling", guild);
    const draftIdIn = (payload: unknown): string =>
      JSON.stringify(payload).match(/cfg:draft:[\w-]{12}/)?.[0] ?? "";
    test("a saved channel draft cannot be reopened after losing visibility", async () => {
      const invalid = interaction("cfg:modal:sampling:channel:101:0", "modal", {
        temperature: "5",
      });
      await handler(invalid as unknown as Interaction);
      const retry = interaction(draftIdIn(invalid.editReply.mock.calls[0][0]));
      retry.permissionsFor.mockReturnValue(new PermissionsBitField());
      await handler(retry as unknown as Interaction);
      expect(retry.showModal).not.toHaveBeenCalled();
      expect(JSON.stringify(retry.reply.mock.calls)).toContain(
        "対象のチャンネルを確認できませんでした。",
      );
    });
    /** Submits from the panel, and returns the submission and the draft button of its notice. */
    const failFromPanel = async (fields: Record<string, string> = { temperature: "5" }) => {
      const panel = interaction("cfg:modal:sampling:guild:0", "modal", fields);
      panel.message = messageWithButtons(editId);
      await handler(panel as unknown as Interaction);
      expect(panel.editReply).not.toHaveBeenCalled();
      return { panel, draftId: draftIdIn(panel.followUp.mock.calls[0][0]) };
    };
    const submitFromNotice = async (draftId: string, fields: Record<string, string>) => {
      const press = interaction(draftId);
      await handler(press as unknown as Interaction);
      const submit = interaction(
        press.showModal.mock.calls[0][0].toJSON().custom_id,
        "modal",
        fields,
      );
      submit.message = messageWithButtons(draftId);
      await handler(submit as unknown as Interaction);
      expect(submit.deferReply).not.toHaveBeenCalled();
      return submit;
    };

    test("updates the panel it came from and removes the notice", async () => {
      const { panel, draftId } = await failFromPanel();
      const submit = await submitFromNotice(draftId, { temperature: "0.5" });
      expect(panel.editReply).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(panel.editReply.mock.calls[0][0])).toContain("0.5");
      expect(submit.deleteReply).toHaveBeenCalledTimes(1);
      expect(submit.editReply).not.toHaveBeenCalled();
      expect(submit.followUp).not.toHaveBeenCalled();
    });

    test("still updates that panel after a second rejected input", async () => {
      const { panel, draftId } = await failFromPanel();
      const second = await submitFromNotice(draftId, { temperature: "6" });
      expect(panel.editReply).not.toHaveBeenCalled();
      expect(second.deleteReply).not.toHaveBeenCalled();
      await submitFromNotice(draftIdIn(second.followUp.mock.calls[0][0]), { temperature: "0.5" });
      expect(JSON.stringify(panel.editReply.mock.calls[0][0])).toContain("0.5");
    });

    test("reports the save as done when the notice is already dismissed", async () => {
      const { panel, draftId } = await failFromPanel();
      const press = interaction(draftId);
      await handler(press as unknown as Interaction);
      const submit = interaction(press.showModal.mock.calls[0][0].toJSON().custom_id, "modal", {
        temperature: "0.5",
      });
      submit.message = messageWithButtons(draftId);
      submit.deleteReply.mockRejectedValue(new Error("Unknown Message"));
      await handler(submit as unknown as Interaction);
      expect(submit.deleteReply).toHaveBeenCalledTimes(1);
      expect(submit.followUp).not.toHaveBeenCalled();
      expect(JSON.stringify(panel.editReply.mock.calls[0][0])).toContain("0.5");
      expect(await service.getScopedSettings("guild", guild)).toMatchObject({ version: 1 });
    });

    test("reopens with the typed invalid text instead of the saved value", async () => {
      const manager = {
        userId: "actor",
        actor: {
          permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
          roleIds: [],
        },
      };
      await service.writeScopedSetting(
        "guild",
        guild,
        { item: "llmParams", value: '{"temperature":0.2}' },
        manager,
      );
      const panel = interaction("cfg:modal:sampling:guild:1", "modal", { temperature: "0x10" });
      panel.message = messageWithButtons(editId);
      await handler(panel as unknown as Interaction);
      const draftId = draftIdIn(panel.followUp.mock.calls[0][0]);
      const retry = interaction(draftId);
      await handler(retry as unknown as Interaction);
      const modal = retry.showModal.mock.calls[0][0].toJSON();
      expect(modal.custom_id).toBe("cfg:modal:sampling:guild:1");
      expect(JSON.stringify(modal)).toContain('"value":"0x10"');
      expect(JSON.stringify(modal)).not.toContain('"value":"0.2"');
    });

    test.each([
      [
        "shows another page by now",
        (panel: ReturnType<typeof interaction>) =>
          panel.fetchReply.mockResolvedValue(messageWithButtons("cfg:page")),
      ],
      [
        "shows the same setting of a channel by now",
        (panel: ReturnType<typeof interaction>) =>
          panel.fetchReply.mockResolvedValue(
            messageWithButtons(scopedEditId("sampling", { scope: "channel", channelId: "101" })),
          ),
      ],
      [
        "can no longer be edited",
        (panel: ReturnType<typeof interaction>) =>
          panel.editReply.mockRejectedValue(new Error("Invalid Webhook Token")),
      ],
    ] as const)("turns the notice into a panel when the first panel %s", async (_label, change) => {
      const { panel, draftId } = await failFromPanel();
      change(panel);
      const submit = await submitFromNotice(draftId, { temperature: "0.5" });
      expect(JSON.stringify(submit.editReply.mock.calls[0][0])).toContain("0.5");
      expect(submit.deleteReply).not.toHaveBeenCalled();
      expect(await service.getScopedSettings("guild", guild)).toMatchObject({ version: 1 });
    });
  });

  test("keeps each invalid form draft separately and rejects other people, expiry and restart", async () => {
    let now = 1000;
    const config = createConfigPanelHandler(service, model, "perplexity", undefined, () => now);
    const draftIds: string[] = [];
    const invalidInputs: Array<Record<string, string>> = [
      { temperature: "0x10" },
      { top_k: "1.5" },
    ];
    for (const fields of invalidInputs) {
      const submit = interaction("cfg:modal:sampling:guild:0", "modal", fields);
      await config(submit as unknown as Parameters<typeof config>[0]);
      expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const reply = JSON.stringify(submit.editReply.mock.calls[0][0]);
      expect(reply).toContain("入力を修正する");
      draftIds.push(reply.match(/cfg:draft:[\w-]{12}/)?.[0] ?? "");
    }
    expect(draftIds[0]).not.toBe(draftIds[1]);
    expect(await service.getScopedSettings("guild", { scope: "guild" })).toMatchObject({
      version: 0,
      llmParams: null,
    });
    const impostor = interaction(draftIds[0]);
    impostor.user.id = "300";
    await config(impostor as unknown as Parameters<typeof config>[0]);
    expect(impostor.showModal).not.toHaveBeenCalled();
    expect(JSON.stringify(impostor.reply.mock.calls[0][0])).toContain("本人");
    for (const [index, fields] of invalidInputs.entries()) {
      const retry = interaction(draftIds[index]);
      await config(retry as unknown as Parameters<typeof config>[0]);
      expect(JSON.stringify(retry.showModal.mock.calls[0][0].toJSON())).toContain(
        Object.values(fields)[0],
      );
    }
    for (const scenario of ["restart", "expiry"]) {
      const resumed =
        scenario === "restart" ? createConfigPanelHandler(service, model, "perplexity") : config;
      if (scenario === "expiry") now += 15 * 60 * 1000;
      const expired = interaction(draftIds[0]);
      await resumed(expired as unknown as Parameters<typeof config>[0]);
      expect(expired.showModal).not.toHaveBeenCalled();
      expect(JSON.stringify(expired.reply.mock.calls[0][0])).toContain("/config");
    }
  });

  describe("LLM parameter form submissions", () => {
    const manager = {
      userId: "actor",
      actor: {
        permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
        roleIds: [],
      },
    };
    const writeParams = async (value: string | null): Promise<void> => {
      await service.writeScopedSetting(
        "guild",
        { scope: "guild" },
        { item: "llmParams", value },
        manager,
      );
    };
    const savedParams = async (): Promise<Record<string, unknown> | null> => {
      const raw = (await service.getScopedSettings("guild", { scope: "guild" })).llmParams;
      return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
    };

    test("submits each form, keeps the other form's keys, normalizes full-width digits, and clears empty overrides", async () => {
      await writeParams('{"temperature":0.2,"max_output_tokens":120}');
      let version = (await service.getScopedSettings("guild", { scope: "guild" })).version;
      const sampling = interaction(`cfg:modal:sampling:guild:${version}`, "modal", {
        temperature: "０．７",
        top_p: "0.9",
      });
      await handler(sampling as unknown as Interaction);
      expect(await savedParams()).toEqual({
        max_output_tokens: 120,
        temperature: 0.7,
        top_p: 0.9,
      });

      version = (await service.getScopedSettings("guild", { scope: "guild" })).version;
      const output = interaction(`cfg:modal:output:guild:${version}`, "modal", {
        reasoning_effort: "high",
        verbosity: "unset",
      });
      await handler(output as unknown as Interaction);
      expect(await savedParams()).toEqual({
        temperature: 0.7,
        top_p: 0.9,
        reasoning_effort: "high",
      });

      version = (await service.getScopedSettings("guild", { scope: "guild" })).version;
      const clearOutput = interaction(`cfg:modal:output:guild:${version}`, "modal", {});
      await handler(clearOutput as unknown as Interaction);
      expect(await savedParams()).toEqual({ temperature: 0.7, top_p: 0.9 });

      version = (await service.getScopedSettings("guild", { scope: "guild" })).version;
      const clearAll = interaction(`cfg:modal:sampling:guild:${version}`, "modal", {});
      await handler(clearAll as unknown as Interaction);
      expect((await service.getScopedSettings("guild", { scope: "guild" })).llmParams).toBeNull();
    });

    test("reports every invalid field with its accepted range and saves nothing", async () => {
      const submit = interaction("cfg:modal:sampling:guild:0", "modal", {
        temperature: "0x10",
        top_p: "3",
        top_k: "1.5",
        presence_penalty: "Infinity",
        frequency_penalty: "1e3",
      });
      await handler(submit as unknown as Interaction);
      const reply = JSON.stringify(submit.editReply.mock.calls[0][0]);
      for (const line of [
        "`temperature` は 0 から 2 の数で入力してください。",
        "`top_p` は 0 から 1 の数で入力してください。",
        "`top_k` は 0 以上の整数で入力してください。",
        "`presence_penalty` は -2 から 2 の数で入力してください。",
        "`frequency_penalty` は -2 から 2 の数で入力してください。",
      ]) {
        expect(reply).toContain(line);
      }
      expect(reply).toContain("入力を修正する");
      expect(await savedParams()).toBeNull();
      expect((await service.getScopedSettings("guild", { scope: "guild" })).version).toBe(0);
    });

    test("prefills the modal from the selected scope rather than inherited values", async () => {
      await service.writeScopedSetting(
        "guild",
        { scope: "channel", channelId: "100" },
        { item: "llmParams", value: '{"temperature":0.2,"reasoning_effort":"low"}' },
        manager,
      );
      await service.writeScopedSetting(
        "guild",
        { scope: "channel", channelId: "101" },
        { item: "llmParams", value: '{"temperature":0.7,"reasoning_effort":"high"}' },
        manager,
      );
      const sampling = interaction(
        scopedEditId("sampling", { scope: "channel", channelId: "101" }),
        "button",
      );
      await handler(sampling as unknown as Interaction);
      const samplingModal = JSON.stringify(sampling.showModal.mock.calls[0][0].toJSON());
      expect(samplingModal).toContain('"value":"0.7"');
      expect(samplingModal).not.toContain('"value":"0.2"');

      const output = interaction(
        scopedEditId("output", { scope: "channel", channelId: "101" }),
        "button",
      );
      await handler(output as unknown as Interaction);
      const outputModal = JSON.stringify(output.showModal.mock.calls[0][0].toJSON());
      expect(outputModal).toContain('"value":"high","default":true');
      expect(outputModal).not.toContain('"value":"low","default":true');

      const inheritedOnly = interaction(
        scopedEditId("sampling", { scope: "channel", channelId: "102" }),
        "button",
      );
      await handler(inheritedOnly as unknown as Interaction);
      expect(JSON.stringify(inheritedOnly.showModal.mock.calls[0][0].toJSON())).not.toContain(
        '"value":"0.2"',
      );
    });

    test("refuses llmParams after edit or modal while keeping removal", async () => {
      const edit = interaction("cfg:prompts:edit:llmParams:guild", "button");
      await handler(edit as unknown as Interaction);
      expect(edit.showModal).not.toHaveBeenCalled();
      expect(JSON.stringify(edit.reply.mock.calls[0][0])).toContain(
        "この操作は無効です。`/config` から開き直してください。",
      );
      const modal = interaction("cfg:modal:llmParams:guild:0", "modal", ['{"temperature":0.5}']);
      await handler(modal as unknown as Interaction);
      expect(JSON.stringify(modal.reply.mock.calls[0][0])).toContain(
        "この操作は無効です。`/config` から開き直してください。",
      );
      expect(await savedParams()).toBeNull();

      await writeParams('{"temperature":0.7}');
      const stale = interaction("cfg:prompts:remove:llmParams:guild:0", "button");
      await handler(stale as unknown as Interaction);
      expect(await savedParams()).toEqual({ temperature: 0.7 });
      expect(JSON.stringify(stale.editReply.mock.calls)).toContain(
        "cfg:prompts:remove:llmParams:guild:1",
      );
      const remove = interaction("cfg:prompts:remove:llmParams:guild:1", "button");
      await handler(remove as unknown as Interaction);
      expect(await savedParams()).toBeNull();
    });

    test("a form conflict shows field lines and retries the typed draft at the current version", async () => {
      const target = { scope: "user", userId: "200" } as const;
      const event = (id: string, kind: string, fields: FieldValues = []) => {
        const press = interaction(id, kind, fields, false);
        press.user.id = target.userId;
        return press;
      };
      await service.writeScopedSetting(
        "guild",
        target,
        { item: "llmParams", value: '{"temperature":0.2,"max_output_tokens":120}' },
        { userId: target.userId },
      );
      const open = event(scopedEditId("sampling", target), "button");
      await handler(open as unknown as Interaction);
      const modal = open.showModal.mock.calls[0][0].toJSON();
      await service.writeScopedSetting(
        "guild",
        target,
        {
          item: "llmParams",
          value: '{"temperature":0.2,"max_output_tokens":120,"top_p":0.9}',
        },
        { userId: target.userId },
      );
      const submit = event(modal.custom_id, "modal", { temperature: "0.7" });
      await handler(submit as unknown as Interaction);
      expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const rejection = JSON.stringify(submit.editReply.mock.calls[0][0]);
      expect(rejection).toContain("現在の保存値");
      expect(rejection).toContain("`temperature` 0.2");
      expect(rejection).toContain("`top_p` 0.9");
      expect(rejection).toContain("送信した下書き");
      expect(rejection).toContain("`temperature` 0.7");
      expect(rejection).not.toContain("`max_output_tokens` 120");
      expect(
        JSON.parse((await service.getScopedSettings("guild", target)).llmParams ?? "{}"),
      ).toEqual({ temperature: 0.2, max_output_tokens: 120, top_p: 0.9 });

      const draftId = rejection.match(/cfg:draft:[\w-]{12}/)?.[0] ?? "";
      const retry = event(draftId, "button");
      await handler(retry as unknown as Interaction);
      const retryModal = retry.showModal.mock.calls[0][0].toJSON();
      expect(retryModal.custom_id).toBe("cfg:modal:sampling:user:2");
      expect(JSON.stringify(retryModal)).toContain('"value":"0.7"');
      expect(JSON.stringify(retryModal)).not.toContain('"value":"0.2"');
      const valid = event(retryModal.custom_id, "modal", { temperature: "0.7" });
      await handler(valid as unknown as Interaction);
      expect(
        JSON.parse((await service.getScopedSettings("guild", target)).llmParams ?? "{}"),
      ).toEqual({ temperature: 0.7, max_output_tokens: 120 });
    });

    test.each(["before", "after"])(
      "a change made %s a refused value is still a conflict for the corrected draft",
      async (when) => {
        const change = () => writeParams('{"temperature":0.2,"top_p":0.5}');
        if (when === "before") await change();
        const refused = interaction("cfg:modal:sampling:guild:0", "modal", { temperature: "99" });
        await handler(refused as unknown as Interaction);
        const draftOf = (submit: typeof refused) =>
          JSON.stringify(submit.editReply.mock.calls[0][0]).match(/cfg:draft:[\w-]{12}/)?.[0] ?? "";
        if (when === "after") await change();
        const correct = async (draftId: string) => {
          const press = interaction(draftId);
          await handler(press as unknown as Interaction);
          const { custom_id } = press.showModal.mock.calls[0][0].toJSON();
          const submit = interaction(custom_id, "modal", { temperature: "0.7" });
          await handler(submit as unknown as Interaction);
          return submit;
        };
        const conflict = await correct(draftOf(refused));
        expect(JSON.stringify(conflict.editReply.mock.calls[0][0])).toContain("`top_p` 0.5");
        expect(await savedParams()).toEqual({ temperature: 0.2, top_p: 0.5 });
        await correct(draftOf(conflict));
        expect(await savedParams()).toEqual({ temperature: 0.7 });
      },
    );

    test("a conflict notice says 未設定 when only the other form has saved values", async () => {
      await writeParams('{"max_output_tokens":120}');
      const submit = interaction("cfg:modal:sampling:guild:1", "modal", { temperature: "0.7" });
      await writeParams('{"max_output_tokens":120,"reasoning_effort":"high"}');
      await handler(submit as unknown as Interaction);
      const rejection = JSON.stringify(submit.editReply.mock.calls[0][0]);
      expect(rejection).toContain("**現在の保存値**\\n未設定");
      expect(rejection).toContain("送信した下書き");
      expect(rejection).toContain("`temperature` 0.7");
    });
  });

  test.each(
    (Object.keys(CONFIG_SWITCHES) as ConfigSwitch[]).flatMap((key) =>
      [true, false]
        .filter((enabled) => !(enabled && needsConfirmation(key)))
        .map((enabled) => ({ key, enabled })),
    ),
  )("sets explicit value %j and records actor", async ({ key, enabled }) => {
    const action = { action: "set" as const, page: CONFIG_SWITCHES[key].page, key, enabled };
    const press = interaction(configCustomId(action));
    await handler(press as unknown as Interaction);
    const settings = await service.getGuildSettings("guild");
    expect(settings[CONFIG_SWITCHES[key].field]).toBe(enabled);
    expect(settings.settingsVersion).toBe(1);
    expect(settings.updatedBy).toBe("actor");
    expect(press.update.mock.calls.length + press.editReply.mock.calls.length).toBe(1);
    expect(press.reply).not.toHaveBeenCalled();
    const second = interaction(configCustomId(action));
    await handler(second as unknown as Interaction);
    expect((await service.getGuildSettings("guild"))[CONFIG_SWITCHES[key].field]).toBe(enabled);
    expect((await service.getGuildSettings("guild")).settingsVersion).toBe(2);
  });
  describe.each(["code_execution", "code_execution_network"] as const)("%s", (key) => {
    const { field } = CONFIG_SWITCHES[key];
    const on = `cfg:features:set:${key}:on`;
    const off = `cfg:features:set:${key}:off`;
    const confirm = `cfg:features:confirm:${key}`;
    /** The panel as Discord returns it: the switch buttons are accessories of sections. */
    async function panelShowing(page: "response" | "features"): Promise<{ components: unknown }> {
      const settings = await service.getGuildSettings("guild");
      return { components: buildConfigPanel(page, settings).components };
    }
    async function press(
      customId: string,
      options: { manage?: boolean; roles?: string[]; messageId?: string } = {},
      handle = handler,
    ): Promise<ReturnType<typeof interaction>> {
      const value = interaction(
        customId,
        "button",
        [],
        options.manage ?? true,
        options.roles ?? [],
      );
      if (options.messageId !== undefined) value.message = { id: options.messageId };
      await handle(value as unknown as Interaction);
      return value;
    }

    test("takes a private confirmation and updates the panel before deleting the card", async () => {
      const first = await press(on);
      expect(first.deferUpdate).toHaveBeenCalledTimes(1);
      expect(first.reply).not.toHaveBeenCalled();
      expect(first.update).not.toHaveBeenCalled();
      expect((await service.getGuildSettings("guild"))[field]).toBe(false);
      const reply = first.followUp.mock.calls[0][0];
      expect(flags(reply) & MessageFlags.Ephemeral).toBeTruthy();
      expect(JSON.stringify(reply)).toContain(confirm);

      first.fetchReply.mockResolvedValue(await panelShowing("features"));
      const second = await press(confirm, { messageId: first.followUpMessage.id });
      expect(second.deferUpdate).toHaveBeenCalledTimes(1);
      const enabled = await service.getGuildSettings("guild");
      expect(enabled[field]).toBe(true);
      expect(enabled.updatedBy).toBe("actor");
      expect(JSON.stringify(first.editReply.mock.calls[0][0])).toContain(
        `cfg:features:set:${key}:off`,
      );
      expect(second.deleteReply).toHaveBeenCalledTimes(1);
      expect(second.editReply).not.toHaveBeenCalled();
      expect(second.update).not.toHaveBeenCalled();

      await press(off);
      expect((await service.getGuildSettings("guild"))[field]).toBe(false);
    });

    test("shows the success notice when the panel is gone", async () => {
      const second = await press(confirm, { messageId: "gone-confirmation" });
      expect(second.deferUpdate).toHaveBeenCalledTimes(1);
      expect(second.deleteReply).not.toHaveBeenCalled();
      expect(JSON.stringify(second.editReply.mock.calls[0][0])).toContain(
        `${CONFIG_SWITCHES[key].label}を **有効** にしました。`,
      );
      expect((await service.getGuildSettings("guild"))[field]).toBe(true);
    });

    test("shows the success notice when the panel shows another page", async () => {
      const first = await press(on);
      first.fetchReply.mockResolvedValue(await panelShowing("response"));
      const second = await press(confirm, { messageId: first.followUpMessage.id });
      expect(first.editReply).not.toHaveBeenCalled();
      expect(second.deleteReply).not.toHaveBeenCalled();
      expect(JSON.stringify(second.editReply.mock.calls[0][0])).toContain(
        `${CONFIG_SWITCHES[key].label}を **有効** にしました。`,
      );
      expect((await service.getGuildSettings("guild"))[field]).toBe(true);
    });

    test("does not take text on another page for a switch button", async () => {
      const first = await press(on);
      first.fetchReply.mockResolvedValue({
        components: [
          {
            type: ComponentType.Container,
            components: [
              { type: ComponentType.TextDisplay, content: `"custom_id":"cfg:features:set:` },
            ],
          },
        ],
      });
      await press(confirm, { messageId: first.followUpMessage.id });
      expect(first.editReply).not.toHaveBeenCalled();
    });

    test("shows the success notice and warns when the panel cannot be read or edited", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const unreadable = await press(on);
        unreadable.fetchReply.mockRejectedValue(new Error("gone"));
        const afterRead = await press(confirm, { messageId: unreadable.followUpMessage.id });
        expect(afterRead.deleteReply).not.toHaveBeenCalled();
        expect(JSON.stringify(afterRead.editReply.mock.calls[0][0])).toContain(
          `${CONFIG_SWITCHES[key].label}を **有効** にしました。`,
        );

        await service.setSwitch("guild", field, false);
        const uneditable = await press(on);
        uneditable.fetchReply.mockResolvedValue(await panelShowing("features"));
        uneditable.editReply.mockRejectedValue(new Error("gone"));
        const afterEdit = await press(confirm, { messageId: uneditable.followUpMessage.id });
        expect(afterEdit.deleteReply).not.toHaveBeenCalled();
        expect(JSON.stringify(afterEdit.editReply.mock.calls[0][0])).toContain(
          `${CONFIG_SWITCHES[key].label}を **有効** にしました。`,
        );
        expect(
          warn.mock.calls.filter(([line]) =>
            String(line).includes("Failed to update the settings panel after confirming a switch"),
          ),
        ).toHaveLength(2);
      } finally {
        warn.mockRestore();
      }
    });

    test("keeps the updated panel when the confirmation card is already gone", async () => {
      const debug = spyOn(console, "debug").mockImplementation(() => {});
      try {
        const first = await press(on);
        first.fetchReply.mockResolvedValue(await panelShowing("features"));
        const second = interaction(confirm, "button", [], true, []);
        second.message = { id: first.followUpMessage.id };
        second.deleteReply.mockRejectedValue(new Error("Unknown Message"));
        await handler(second as unknown as Interaction);
        expect(first.editReply).toHaveBeenCalledTimes(1);
        expect(second.editReply).not.toHaveBeenCalled();
        expect(
          debug.mock.calls.filter(([line]) =>
            String(line).includes("Failed to delete the switch confirmation card"),
          ),
        ).toHaveLength(1);
      } finally {
        debug.mockRestore();
      }
    });

    test("refuses both presses to someone who cannot manage the settings", async () => {
      await service.setAdminRoleId("guild", "admin");
      const first = await press(on, { manage: false, roles: ["admin"] });
      expect(JSON.stringify(first.followUp.mock.calls[0][0])).toContain(confirm);
      expect(first.reply).not.toHaveBeenCalled();
      await service.setAdminRoleId("guild", "replacement");
      const before = await service.getGuildSettings("guild");
      for (const customId of [on, confirm]) {
        const refused = await press(customId, { manage: false, roles: ["admin"] });
        expect(refused.update).not.toHaveBeenCalled();
        const reply = JSON.stringify(refused.reply.mock.calls[0][0]);
        expect(reply).toContain(
          JSON.stringify(settingsPermissionDeniedMessage(before)).slice(1, -1),
        );
        expect(reply).not.toContain(confirm);
      }
      expect(await service.getGuildSettings("guild")).toEqual(before);
    });

    test("refuses the presses of a panel older than the deployment turning it off", async () => {
      const hidden = createInteractionCreateHandler(
        {} as CommandHandlers,
        service,
        model,
        { cancelAll: mock(() => {}), isClosing: false } as unknown as IChatService,
        "perplexity",
        {} as ICronService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new Set([key]),
      );
      const before = await service.getGuildSettings("guild");
      for (const customId of [on, off, confirm]) {
        const refused = await press(customId, {}, hidden);
        expect(refused.update).not.toHaveBeenCalled();
        expect(JSON.stringify(refused.reply.mock.calls[0][0])).toContain("無効です");
      }
      expect(await service.getGuildSettings("guild")).toEqual(before);
      const page = interaction("cfg:page", "string", ["features"]);
      await hidden(page as unknown as Interaction);
      expect(JSON.stringify(page.update.mock.calls[0][0])).not.toContain(`:${key}:`);
    });
  });
  test("turning code execution off keeps the stored network value", async () => {
    await service.setSwitch("guild", "codeExecutionEnabled", true);
    await service.setSwitch("guild", "codeExecutionNetworkEnabled", true);
    const press = interaction("cfg:features:set:code_execution:off");
    await handler(press as unknown as Interaction);
    expect(await service.getGuildSettings("guild")).toMatchObject({
      codeExecutionEnabled: false,
      codeExecutionNetworkEnabled: true,
    });
    expect(JSON.stringify(press.update.mock.calls[0][0])).toContain("実効値は無効です");
  });
  test("reads authorization on each press after the delegated role changes", async () => {
    await service.setAdminRoleId("guild", "admin");
    const first = interaction("cfg:features:set:history:on", "button", [], false, ["admin"]);
    await handler(first as unknown as Interaction);
    expect((await service.getGuildSettings("guild")).historyEnabled).toBe(true);
    expect((await service.getGuildSettings("guild")).updatedBy).toBe("actor");
    expect(first.update).toHaveBeenCalledTimes(1);
    expect(first.reply).not.toHaveBeenCalled();
    await service.setAdminRoleId("guild", "replacement");
    const before = await service.getGuildSettings("guild");
    const second = interaction("cfg:features:set:history:off", "button", [], false, ["admin"]);
    await handler(second as unknown as Interaction);
    expect(await service.getGuildSettings("guild")).toEqual(before);
    expect(second.update).not.toHaveBeenCalled();
    expect(flags(second.reply.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
  });
  test.each(["role", "clear"])(
    "delegated administrator cannot %s the admin role",
    async (action) => {
      await service.setAdminRoleId("guild", "admin");
      const before = await service.getGuildSettings("guild");
      const press = interaction(
        `cfg:admin:${action}`,
        action === "role" ? "role" : "button",
        ["replacement"],
        false,
        ["admin"],
      );
      await handler(press as unknown as Interaction);
      expect(await service.getGuildSettings("guild")).toEqual(before);
      expect(flags(press.reply.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
    },
  );
  test("ManageGuild can assign and clear the role", async () => {
    await handler(interaction("cfg:admin:role", "role", ["admin"]) as unknown as Interaction);
    expect((await service.getGuildSettings("guild")).adminRoleId).toBe("admin");
    await handler(interaction("cfg:admin:clear") as unknown as Interaction);
    expect((await service.getGuildSettings("guild")).adminRoleId).toBeNull();
  });
  test.each(["guild", "managed"])("rejects unsafe admin role %s privately", async (id) => {
    const before = await service.getGuildSettings("guild");
    const press = interaction("cfg:admin:role", "role", [id]);
    press.roles.set(id, { managed: id === "managed" });
    await handler(press as unknown as Interaction);
    expect(await service.getGuildSettings("guild")).toEqual(before);
    expect(press.update).not.toHaveBeenCalled();
    expect(flags(press.reply.mock.calls[0]?.[0]) & MessageFlags.Ephemeral).toBeTruthy();
    expect(JSON.stringify(press.reply.mock.calls[0][0])).toContain(
      id === "guild" ? "@everyone" : "連携",
    );
  });
  test("enabling native search explains its uncapped billing privately", async () => {
    handler = createInteractionCreateHandler(
      {} as CommandHandlers,
      service,
      model,
      { cancelAll: mock(() => {}), isClosing: false } as unknown as IChatService,
      "native",
      {} as ICronService,
    );
    const press = interaction("cfg:features:set:web_search:on");
    await handler(press as unknown as Interaction);
    expect((await service.getGuildSettings("guild")).webSearchEnabled).toBe(true);
    expect(press.update).toHaveBeenCalledTimes(1);
    expect(press.followUp).toHaveBeenCalledTimes(1);
    expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
    expect(JSON.stringify(press.followUp.mock.calls[0][0])).toContain(
      describeSearchBilling("native"),
    );
    expect(JSON.stringify(press.followUp.mock.calls[0][0])).toContain(
      "読む URL は OpenRouter を通して取得サービスの Exa に送られる",
    );
    const off = interaction("cfg:features:set:web_search:off");
    await handler(off as unknown as Interaction);
    expect(off.followUp).not.toHaveBeenCalled();
  });
  test.each(["auto", "allowed"])(
    "%s add/remove and navigation preserve both lists",
    async (list) => {
      for (let i = 0; i < 60; i++) {
        await service.addAutoReplyChannel("guild", `auto-${i}`);
        await service.addAllowedChannel("guild", `allowed-${i}`);
      }
      const add = interaction(`cfg:channels:add:${list}:1:1`, "channel", ["extra"]);
      await handler(add as unknown as Interaction);
      expect(
        (await service.getGuildSettings("guild"))[
          list === "auto" ? "autoReplyChannels" : "allowedChannels"
        ],
      ).toContain("extra");
      const remove = interaction(`cfg:channels:remove:${list}:1:1`, "string", [`${list}-26`]);
      await handler(remove as unknown as Interaction);
      for (const press of [add, remove]) {
        const json = JSON.stringify(press.update.mock.calls[0]?.[0]);
        expect(json).toContain('"value":"auto-25"');
        expect(json).toContain('"value":"allowed-25"');
        expect(json).not.toContain('"value":"auto-0"');
        expect(json).not.toContain('"value":"allowed-0"');
      }
      const next = interaction(`cfg:channels:list:${list}:2:1:1`);
      await handler(next as unknown as Interaction);
      const json = JSON.stringify(next.update.mock.calls[0]?.[0]);
      expect(json).toContain(`"value":"${list}-51"`);
      expect(json).toContain(`"value":"${list === "auto" ? "allowed" : "auto"}-25"`);
    },
  );
  test.each(["auto", "allowed"])(
    "removing the final item on %s page clamps only that list",
    async (list) => {
      for (let i = 0; i < 26; i++) {
        await service.addAutoReplyChannel("guild", `auto-${i}`);
        await service.addAllowedChannel("guild", `allowed-${i}`);
      }
      const press = interaction(`cfg:channels:remove:${list}:1:1`, "string", [`${list}-25`]);
      await handler(press as unknown as Interaction);
      const json = JSON.stringify(press.update.mock.calls[0]?.[0]);
      expect(json).toContain(`"value":"${list}-0"`);
      expect(json).toContain(`"value":"${list === "auto" ? "allowed" : "auto"}-25"`);
    },
  );
  test.each([
    ["cfg:response:set:free_only:on", "button"],
    ["cfg:response:set:llm_details:off", "button"],
    ["cfg:response:set:reasoning_display:on", "button"],
    ["cfg:response:set:twitter_expand:off", "button"],
    ["cfg:features:set:web_search:on", "button"],
    ["cfg:features:set:history:on", "button"],
    ["cfg:channels:edit:auto:2", "channel"],
    ["cfg:channels:edit:allowed:2", "channel"],
    ["cfg:channels:add:auto", "channel"],
    ["cfg:channels:remove:auto", "string"],
    ["cfg:channels:add:allowed", "channel"],
    ["cfg:channels:remove:allowed", "string"],
    ["cfg:admin:release", "channel"],
    ["cfg:admin:release-clear", "button"],
  ])("lost member permission rejects %s without editing the panel", async (id, kind) => {
    await service.addAutoReplyChannel("guild", "channel");
    await service.addAllowedChannel("guild", "channel");
    const before = await service.getGuildSettings("guild");
    const press = interaction(id, kind, ["channel"], false);
    await handler(press as unknown as Interaction);
    expect(await service.getGuildSettings("guild")).toEqual(before);
    expect(press.update).not.toHaveBeenCalled();
    expect(press.editReply).not.toHaveBeenCalled();
    expect(flags(press.reply.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
  });
  test("paid model rule error is private and leaves the panel unchanged", async () => {
    model.isFreeModel = mock(async () => false);
    const before = await service.getGuildSettings("guild");
    const press = interaction("cfg:response:set:free_only:on");
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    const warnLog = spyOn(console, "warn").mockImplementation(() => {});
    // spyOn returns the spy an earlier test in this file left on console, calls included.
    errorLog.mockClear();
    warnLog.mockClear();
    try {
      await handler(press as unknown as Interaction);
      // A refused change is the user's input, not a fault: logged as a warning.
      expect(errorLog).not.toHaveBeenCalled();
      expect(String(warnLog.mock.calls[0]?.[0])).toContain(
        "[WARN] Config panel interaction failed",
      );
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
    }
    expect(await service.getGuildSettings("guild")).toEqual(before);
    expect(press.editReply).not.toHaveBeenCalled();
    expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
    expect(JSON.stringify(press.followUp.mock.calls[0][0])).toContain("無料モデルではありません");
  });
  test.each(["auto", "allowed"])(
    "%s channels use differences and last allowed removal resets to null",
    async (list) => {
      const field = list === "auto" ? "autoReplyChannels" : "allowedChannels";
      await Promise.all(
        ["a", "b"].map((id) =>
          handler(
            interaction(`cfg:channels:add:${list}`, "channel", [id]) as unknown as Interaction,
          ),
        ),
      );
      expect((await service.getGuildSettings("guild"))[field]).toEqual(["a", "b"]);
      await handler(
        interaction(`cfg:channels:remove:${list}`, "string", ["a"]) as unknown as Interaction,
      );
      expect((await service.getGuildSettings("guild"))[field]).toEqual(["b"]);
      await handler(
        interaction(`cfg:channels:remove:${list}`, "string", ["b"]) as unknown as Interaction,
      );
      expect((await service.getGuildSettings("guild"))[field]).toEqual(list === "auto" ? [] : null);
    },
  );
  test.each([
    [
      ChannelType.GuildText,
      [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      true,
    ],
    [
      ChannelType.GuildAnnouncement,
      [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      true,
    ],
    [
      ChannelType.PublicThread,
      [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      false,
    ],
    [ChannelType.GuildText, [PermissionFlagsBits.ViewChannel], false],
    [ChannelType.GuildText, [PermissionFlagsBits.SendMessages], false],
  ] as const)(
    "release destination validates type %s and permissions %s",
    async (type, permissions, valid) => {
      await service.setAdminRoleId("guild", "admin");
      const before = await service.getGuildSettings("guild");
      const press = Object.assign(
        interaction("cfg:admin:release", "channel", ["channel"], false, ["admin"]),
        {
          guild: {
            id: "guild",
            channels: {
              cache: new Map(),
              fetch: mock(async () => ({
                id: "channel",
                guildId: "guild",
                type,
                permissionsFor: () => new PermissionsBitField([...permissions]),
              })),
            },
            members: { fetchMe: mock(async () => ({})) },
          },
        },
      );
      await handler(press as unknown as Interaction);
      const after = await service.getGuildSettings("guild");
      if (valid) {
        expect(after.releaseAnnounceChannelId).toBe("channel");
        expect(after.settingsVersion).toBe(before.settingsVersion + 1);
        expect(after.updatedBy).toBe("actor");
        expect(press.editReply).toHaveBeenCalledTimes(1);
        const clear = interaction("cfg:admin:release-clear", "button", [], false, ["admin"]);
        await handler(clear as unknown as Interaction);
        expect((await service.getGuildSettings("guild")).releaseAnnounceChannelId).toBeNull();
        expect(clear.update).toHaveBeenCalledTimes(1);
      } else {
        expect(after).toEqual(before);
        expect(press.editReply).not.toHaveBeenCalled();
        expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
      }
    },
  );
  test.each([
    [50001, "Missing Access", "「チャンネルを見る」と「メッセージを送信」の権限が必要"],
    [50013, "Missing Permissions", "「チャンネルを見る」と「メッセージを送信」の権限が必要"],
    [10003, "Unknown Channel", "通知先のチャンネルが見つかりません"],
    [0, "Unexpected API error", "通知先を確認できませんでした"],
    [undefined, "Network failure", "通知先を確認できませんでした"],
  ])(
    "release destination fetch failure %s is localized without saving",
    async (code, message, reason) => {
      await service.setReleaseAnnounceChannelId("guild", "existing", "previous");
      const before = await service.getGuildSettings("guild");
      const errorLog = spyOn(console, "error").mockImplementation(() => {});
      try {
        const press = Object.assign(interaction("cfg:admin:release", "channel", ["channel"]), {
          guild: {
            id: "guild",
            channels: {
              fetch: async () => {
                throw Object.assign(new Error(message), { code });
              },
            },
          },
        });
        await handler(press as unknown as Interaction);
        expect(await service.getGuildSettings("guild")).toEqual(before);
        expect(press.editReply).not.toHaveBeenCalled();
        expect(press.followUp).toHaveBeenCalledTimes(1);
        const payload = press.followUp.mock.calls[0][0];
        expect(flags(payload) & MessageFlags.Ephemeral).toBeTruthy();
        expect(JSON.stringify(payload)).toContain(reason);
        expect(JSON.stringify(payload)).not.toContain(message);
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining(message));
      } finally {
        errorLog.mockRestore();
      }
    },
  );
  test("release destination rechecks authorization after fetching the channel", async () => {
    await service.setAdminRoleId("guild", "admin");
    const press = Object.assign(
      interaction("cfg:admin:release", "channel", ["channel"], false, ["admin"]),
      {
        guild: {
          id: "guild",
          channels: {
            cache: new Map(),
            fetch: async () => {
              await service.setAdminRoleId("guild", "replacement");
              return {
                id: "channel",
                guildId: "guild",
                type: ChannelType.GuildText,
                permissionsFor: () =>
                  new PermissionsBitField([
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.SendMessages,
                  ]),
              };
            },
          },
          members: { fetchMe: async () => ({}) },
        },
      },
    );
    await handler(press as unknown as Interaction);
    expect((await service.getGuildSettings("guild")).releaseAnnounceChannelId).toBeNull();
    expect(press.editReply).not.toHaveBeenCalled();
    expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
  });
  test("read operations do not write and the panel button opens it privately", async () => {
    const open = interaction("cfg:open", "button", [], false);
    await handler(open as unknown as Interaction);
    expect(flags(open.reply.mock.calls[0][0])).toBe(
      MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    );
    const page = interaction("cfg:page", "string", ["channels"], false);
    await handler(page as unknown as Interaction);
    expect(page.update).toHaveBeenCalledTimes(1);
    const next = interaction("cfg:channels:list:auto:1", "button", [], false);
    await handler(next as unknown as Interaction);
    expect(next.update).toHaveBeenCalledTimes(1);
    expect((await service.getGuildSettings("guild")).settingsVersion).toBe(0);
  });
  test.each(["connected", "unreadable"] as const)(
    "admin page renders the %s connection controls",
    async (status) => {
      const keys = createMockApiKeyService();
      keys.getConnection = mock(() =>
        status === "connected"
          ? { status, revision: "iv", keyHash: "key-hash" }
          : { status, revision: "iv" },
      );
      handler = createInteractionCreateHandler(
        {} as CommandHandlers,
        service,
        model,
        {} as IChatService,
        "perplexity",
        {} as ICronService,
        undefined,
        keys,
      );
      const page = interaction("cfg:page", "string", ["admin"], false);
      await handler(page as unknown as Interaction);
      const payload = page.update.mock.calls[0][0];
      expect(flags(payload)).toBe(MessageFlags.IsComponentsV2);
      const serialized = JSON.stringify(payload);
      expect(serialized).toContain("connect:start:guild:iv");
      expect(serialized).toContain("connect:remove:guild:iv");
      expect(serialized.includes("残額を見る")).toBe(status === "connected");
      expect(serialized).not.toContain("**残額**");
      expect(serialized).not.toContain("key-hash");
      expect(keys.resolveForGuild).not.toHaveBeenCalled();
    },
  );
  test("free-only is refused when the actor loses guild permissions while the model check is pending", async () => {
    const press = interaction("cfg:response:set:free_only:on");
    model.isFreeModel = mock(async () => {
      press.fetchMember.mockResolvedValueOnce({
        id: "actor",
        permissions: new PermissionsBitField(),
        roles: { cache: new Map() },
      });
      return true;
    });
    await handler(press as unknown as Interaction);
    const settings = await service.getGuildSettings("guild");
    const notice = press.followUp.mock.calls[0][0];
    expect(settings.freeModelsOnly).toBe(false);
    expect(flags(notice) & MessageFlags.Ephemeral).toBeTruthy();
    expect(JSON.stringify(notice)).toContain(settingsPermissionDeniedMessage(settings));
  });
  test("free model validation defers before network and reports a conflict privately", async () => {
    const press = interaction("cfg:response:set:free_only:on");
    model.isFreeModel = mock(async () => {
      expect(press.deferUpdate).toHaveBeenCalledTimes(1);
      await service.setGuildModel("guild", { model: "paid/model", isFree: false });
      return true;
    });
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      await handler(press as unknown as Interaction);
    } finally {
      errorLog.mockRestore();
    }
    expect((await service.getGuildSettings("guild")).freeModelsOnly).toBe(false);
    expect(press.editReply).not.toHaveBeenCalled();
    expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
  });
  test.each([
    "status_set:history:on",
    "status_set:unknown:on",
    "status_toggle_free_only",
    "status_toggle_llm_details",
  ])("old %s only directs to config", async (id) => {
    const before = await service.getGuildSettings("guild");
    const press = interaction(id);
    await handler(press as unknown as Interaction);
    expect(await service.getGuildSettings("guild")).toEqual(before);
    expect(JSON.stringify(press.reply.mock.calls[0][0])).toContain("/config");
    expect(flags(press.reply.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
    expect(press.update).not.toHaveBeenCalled();
  });
  describe("single channel select", () => {
    type Channel = {
      name: string;
      isThread: () => boolean;
      permissionsFor: (subject: string) => { has: (permission: bigint) => boolean };
    };
    const channel = (id: string, viewers: string[], name = id): Channel => ({
      name,
      isThread: () => false,
      permissionsFor: (subject) => ({
        has: (permission) =>
          permission === PermissionFlagsBits.ViewChannel && viewers.includes(subject),
      }),
    });
    function withGuild(
      press: ReturnType<typeof interaction>,
      visible: string[],
      hidden: string[] = [],
      obfuscated: string[] = [],
    ) {
      const cache = new Map<string, Channel>();
      for (const id of visible) cache.set(id, channel(id, ["bot", "actor"]));
      for (const id of hidden) cache.set(id, channel(id, ["bot"]));
      // An interaction that carries the channel restores its name in the cache, not its overwrites.
      for (const id of obfuscated) cache.set(id, channel(id, [], "restored-name"));
      press.guild = {
        channels: {
          cache,
          fetch: mock(async () => {
            throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
          }),
        },
      };
      return press;
    }
    async function edit(list: "auto" | "allowed", values: string[], version?: number) {
      const current = (await service.getGuildSettings("guild")).settingsVersion;
      return interaction(
        configCustomId({ page: "channels", action: "edit", list, version: version ?? current }),
        "channel",
        values,
      );
    }
    test("checking adds and unchecking removes, as one write by the actor", async () => {
      await service.changeChannelList("guild", "auto", { added: ["a", "b"], removed: [] });
      const press = withGuild(await edit("auto", ["b", "c"]), ["a", "b", "c"]);
      await handler(press as unknown as Interaction);
      const settings = await service.getGuildSettings("guild");
      expect(settings.autoReplyChannels).toEqual(["b", "c"]);
      expect(settings.settingsVersion).toBe(2);
      expect(settings.updatedBy).toBe("actor");
      expect(press.deferUpdate).toHaveBeenCalledTimes(1);
      expect(press.editReply).toHaveBeenCalledTimes(1);
      expect(press.followUp).not.toHaveBeenCalled();
    });
    test("a write that lands while unchecked channels are looked up is not overwritten", async () => {
      await service.changeChannelList("guild", "auto", { added: ["a", "gone"], removed: [] });
      const press = withGuild(await edit("auto", ["a"]), ["a"]);
      const guild = press.guild as { channels: { fetch: unknown } };
      guild.channels.fetch = mock(async () => {
        await service.changeChannelList("guild", "auto", { added: ["late"], removed: [] });
        throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      });
      await handler(press as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).autoReplyChannels).toEqual([
        "a",
        "gone",
        "late",
      ]);
      expect(JSON.stringify(press.editReply.mock.calls[0]?.[0])).toContain('"id":"late"');
      expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
    });
    test("a select drawn before another change saves nothing and redraws the panel", async () => {
      await service.changeChannelList("guild", "auto", { added: ["a"], removed: [] });
      const press = withGuild(await edit("auto", ["c"]), ["a", "c"]);
      await service.addAutoReplyChannel("guild", "other");
      await handler(press as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).autoReplyChannels).toEqual(["a", "other"]);
      expect(JSON.stringify(press.update.mock.calls[0]?.[0])).toContain('"id":"other"');
      expect(flags(press.followUp.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
    });
    test("a channel the presser cannot see stays when it is missing from the values", async () => {
      await service.changeChannelList("guild", "auto", { added: ["a", "secret"], removed: [] });
      const press = withGuild(await edit("auto", ["a", "c"]), ["a", "c"], ["secret"]);
      await handler(press as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).autoReplyChannels).toEqual([
        "a",
        "secret",
        "c",
      ]);
    });
    test("a channel the bot cannot view stays when unchecked and can be removed on its own", async () => {
      await service.changeChannelList("guild", "allowed", { added: ["a", "secret"], removed: [] });
      const press = withGuild(await edit("allowed", ["a"]), ["a"], [], ["secret"]);
      await handler(press as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).allowedChannels).toEqual(["a", "secret"]);
      const panel = JSON.stringify(press.editReply.mock.calls[0]?.[0]);
      expect(panel).toContain("<#secret> — Bot が閲覧できないチャンネル");
      expect(panel).toContain('"label":"ID: secret"');
      expect(panel).not.toContain("restored-name");
      const customId = /cfg:channels:remove:allowed[:\d]*/.exec(panel)?.[0] ?? "";
      const removal = withGuild(
        interaction(customId, "string", ["secret"], false, ["admin"]),
        ["a"],
        [],
        ["secret"],
      );
      await service.setAdminRoleId("guild", "admin", "owner");
      await handler(removal as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).allowedChannels).toEqual(["a"]);
      expect(JSON.stringify(removal.update.mock.calls[0]?.[0])).not.toContain(
        "cfg:channels:remove:",
      );
    });
    test("a deleted channel goes when it is missing from the values", async () => {
      await service.changeChannelList("guild", "auto", { added: ["a", "gone"], removed: [] });
      const press = withGuild(await edit("auto", ["a"]), ["a"]);
      await handler(press as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).autoReplyChannels).toEqual(["a"]);
    });
    test("an allowed list left empty lifts the restriction", async () => {
      await service.changeChannelList("guild", "allowed", { added: ["x"], removed: [] });
      const press = withGuild(await edit("allowed", []), ["x"]);
      await handler(press as unknown as Interaction);
      expect((await service.getGuildSettings("guild")).allowedChannels).toBeNull();
    });
    test("lists of 25 or more keep the add and remove pair instead", async () => {
      const ids = Array.from({ length: 25 }, (_, i) => `c${i}`);
      await service.changeChannelList("guild", "auto", { added: ids.slice(0, 24), removed: [] });
      const below = JSON.stringify(
        buildConfigPanel("channels", await service.getGuildSettings("guild")),
      );
      expect(below).toContain("cfg:channels:edit:auto:");
      await service.addAutoReplyChannel("guild", "c24");
      const full = JSON.stringify(
        buildConfigPanel("channels", await service.getGuildSettings("guild")),
      );
      expect(full).not.toContain("cfg:channels:edit:auto:");
      expect(full).toContain("cfg:channels:add:auto");
      expect(full).toContain("cfg:channels:edit:allowed:");
    });
  });
  describe("transcription model", () => {
    const listed = { id: "demo/stt", name: "Demo STT", created: 0 };
    function withModels(overrides: Parameters<typeof createMockMediaModels>[0] = {}) {
      const mediaModels = createMockMediaModels({
        getTranscriptionModels: mock(async () => [listed]),
        getFreshTranscriptionModel: mock(async (id: string) => (id === listed.id ? listed : null)),
        ...overrides,
      });
      const run = createInteractionCreateHandler(
        {} as CommandHandlers,
        service,
        model,
        { cancelAll: mock(() => {}), isClosing: false } as unknown as IChatService,
        "perplexity",
        {} as ICronService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mediaModels,
      );
      return { mediaModels, run: (press: unknown) => run(press as Interaction) };
    }
    const saved = async () => (await service.getGuildSettings("guild")).transcriptionModel;
    const version = async () => (await service.getGuildSettings("guild")).settingsVersion;
    const pick = async (id = listed.id) =>
      interaction(`cfg:features:stt-pick:${await version()}`, "string", [id]);

    test("the features page names the model in use", async () => {
      const { run } = withModels();
      const page = interaction("cfg:page", "string", ["features"], false);
      await run(page);
      expect(page.deferUpdate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(page.editReply.mock.calls[0][0])).toContain(
        "**モデル** `default/stt`（既定）",
      );
    });

    test("every step that can wait for the lists answers Discord first", async () => {
      const answered: string[] = [];
      let acknowledged = false;
      const note =
        <T>(name: string, result: T) =>
        async (): Promise<T> => {
          answered.push(acknowledged ? name : `${name} too early`);
          return result;
        };
      const { run } = withModels({
        resolveTranscriptionModel: mock(note("resolve", "default/stt")),
        getTranscriptionModels: mock(note("list", [listed])),
        getFreshTranscriptionModel: mock(note("fresh", listed)),
      });
      const steps: [ReturnType<typeof interaction>, string[]][] = [
        [interaction("cfg:page", "string", ["features"], false), ["resolve"]],
        [interaction("cfg:features:stt-open"), ["resolve", "list"]],
        [interaction("cfg:features:stt-list:0"), ["resolve", "list"]],
        [await pick(), ["fresh", "resolve", "list"]],
      ];
      for (const [step, expected] of steps) {
        acknowledged = false;
        answered.length = 0;
        for (const defer of [step.deferUpdate, step.deferReply]) {
          const respond = defer.getMockImplementation() as (payload: unknown) => Promise<void>;
          defer.mockImplementation(async (payload?: unknown) => {
            await respond(payload);
            await Bun.sleep(1);
            acknowledged = true;
          });
        }
        await run(step);
        expect(answered).toEqual(expected);
      }
    });

    test("the features page shows the model beside the choice it was worked out from", async () => {
      const { run } = withModels({
        resolveTranscriptionModel: mock(async (selected: string | null) => {
          await service.setTranscriptionModel(
            "guild",
            "newer/stt",
            {
              userId: "other",
              actor: {
                permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
                roleIds: [],
              },
            },
            await version(),
          );
          return selected ?? "default/stt";
        }),
      });
      const page = interaction("cfg:page", "string", ["features"], false);
      await run(page);
      expect(JSON.stringify(page.editReply.mock.calls[0][0])).toContain(
        "**モデル** `default/stt`（既定）",
      );
    });

    test("the list opens for the presser alone", async () => {
      const { run } = withModels();
      const open = interaction("cfg:features:stt-open");
      await run(open);
      expect(flags(open.deferReply.mock.calls[0][0]) & MessageFlags.Ephemeral).toBeTruthy();
      expect(open.update).not.toHaveBeenCalled();
      expect(JSON.stringify(open.editReply.mock.calls[0][0])).toContain(listed.id);
    });

    test("a choice is saved and shown, and the reset removes it", async () => {
      const { run } = withModels();
      const press = await pick();
      await run(press);
      expect(await saved()).toBe(listed.id);
      expect(JSON.stringify(press.editReply.mock.calls[0][0])).toContain(
        `**今のモデル** \`${listed.id}\`\\n`,
      );
      const reset = interaction(`cfg:features:stt-reset:${await version()}`);
      await run(reset);
      expect(await saved()).toBeNull();
    });

    test.each(["stt-open", "stt-pick:0", "stt-reset:0"])(
      "%s is refused to a member who may not manage",
      async (id) => {
        const { run, mediaModels } = withModels();
        const values = id.startsWith("stt-pick") ? [listed.id] : [];
        const press = interaction(
          `cfg:features:${id}`,
          values.length ? "string" : "button",
          values,
          false,
        );
        await run(press);
        expect(await saved()).toBeNull();
        expect(mediaModels.getFreshTranscriptionModel).not.toHaveBeenCalled();
        expect(JSON.stringify(press.reply.mock.calls[0]?.[0])).toContain("「サーバーの管理」権限");
      },
    );

    test.each(["pick", "reset"])("a %s is refused once the permission is gone", async (kind) => {
      const { run } = withModels();
      await run(await pick());
      const press =
        kind === "pick" ? await pick() : interaction(`cfg:features:stt-reset:${await version()}`);
      const before = await service.getGuildSettings("guild");
      press.fetchMember.mockImplementation(async () => ({
        id: "actor",
        permissions: new PermissionsBitField(),
        roles: { cache: new Map() },
      }));
      await run(press);
      expect(await service.getGuildSettings("guild")).toEqual(before);
      const notice = press.followUp.mock.calls[0]?.[0];
      expect(flags(notice) & MessageFlags.Ephemeral).toBeTruthy();
      expect(JSON.stringify(notice)).toContain("「サーバーの管理」権限");
    });

    test.each(["pick", "reset"])(
      "a %s from a panel drawn before another change saves nothing",
      async (kind) => {
        const { run } = withModels();
        await run(await pick());
        const press =
          kind === "pick" ? await pick() : interaction(`cfg:features:stt-reset:${await version()}`);
        await service.setTranscriptionModel(
          "guild",
          "other/stt",
          {
            userId: "other",
            actor: {
              permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
              roleIds: [],
            },
          },
          await version(),
        );
        await run(press);
        expect(await saved()).toBe("other/stt");
        expect(JSON.stringify(press.editReply.mock.calls[0][0])).toContain("other/stt");
        expect(press.followUp).toHaveBeenCalledTimes(1);
      },
    );

    test("a model that left the list, or a list that cannot be read, saves nothing", async () => {
      const gone = await pick("demo/gone");
      await withModels().run(gone);
      expect(JSON.stringify(gone.followUp.mock.calls[0]?.[0])).toContain("選べなくなりました");
      const offline = await pick();
      await withModels({
        getFreshTranscriptionModel: mock(async () => {
          throw new Error("offline");
        }),
      }).run(offline);
      expect(JSON.stringify(offline.followUp.mock.calls[0]?.[0])).toContain("取得できませんでした");
      expect(await saved()).toBeNull();
    });
  });
});
