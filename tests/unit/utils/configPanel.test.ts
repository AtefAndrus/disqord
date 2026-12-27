import { describe, expect, test } from "bun:test";
import { ComponentType, MessageFlags } from "discord.js";
import { PARAMETER_FORMS } from "../../../src/llm/parameters";
import type { ResolvedSettings, ScopedSettings } from "../../../src/types/settings";
import {
  buildConfigPanel,
  buildPersonalSettingsPanel,
  buildSettingsModal,
  buildSwitchConfirmation,
  buildTranscriptionModelsPanel,
  CONFIG_PAGES,
  CONFIG_SWITCHES,
  type ConfigAction,
  type ConfigPage,
  type ConfigSwitch,
  configCustomId,
  parseConfigCustomId,
  parseScopedConfigId,
  scopedEditId,
} from "../../../src/utils/configPanel";
import { createMockGuildSettings } from "../../helpers/mockFactories";

function countParts(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const part = value as { type?: number; components?: unknown[]; accessory?: unknown };
  return (
    (part.type ? 1 : 0) +
    (part.components ?? []).reduce<number>((sum, child) => sum + countParts(child), 0) +
    countParts(part.accessory)
  );
}

interface ModalFieldJson {
  label?: string;
  description?: string;
  component?: {
    type?: number;
    custom_id?: string;
    style?: number;
    required?: boolean;
    value?: string;
    options?: Array<{ label: string; value: string; default?: boolean }>;
  };
}
interface ModalJson {
  custom_id: string;
  title: string;
  components: ModalFieldJson[];
}
function modalJson(modal: ReturnType<typeof buildSettingsModal>): ModalJson {
  return modal.toJSON() as unknown as ModalJson;
}

const actions: ConfigAction[] = [
  { action: "open" },
  { action: "page" },
  { page: "admin", action: "role" },
  { page: "admin", action: "clear" },
  { page: "admin", action: "release" },
  { page: "admin", action: "release-clear" },
  { page: "features", action: "stt-open" },
  { page: "features", action: "stt-list", index: 1 },
  { page: "features", action: "stt-pick", version: 12 },
  { page: "features", action: "stt-reset", version: 0 },
  ...(["auto", "allowed"] as const).flatMap((list): ConfigAction[] => [
    { page: "channels", action: "add", list },
    { page: "channels", action: "remove", list },
    { page: "channels", action: "list", list, index: 123 },
    { page: "channels", action: "add", list, autoPage: 1, allowedPage: 2 },
    { page: "channels", action: "remove", list, autoPage: 2, allowedPage: 1 },
    {
      page: "channels",
      action: "list",
      list,
      index: 123,
      autoPage: Number.MAX_SAFE_INTEGER,
      allowedPage: Number.MAX_SAFE_INTEGER,
    },
  ]),
  ...(Object.keys(CONFIG_SWITCHES) as ConfigSwitch[]).flatMap((key): ConfigAction[] =>
    [true, false].map((enabled) => ({
      action: "set",
      page: CONFIG_SWITCHES[key].page,
      key,
      enabled,
    })),
  ),
];

describe("config custom IDs", () => {
  test.each(actions)("round trip %j", (action) => {
    const id = configCustomId(action);
    expect(id.length).toBeLessThanOrEqual(100);
    expect(parseConfigCustomId(id)).toEqual(action);
  });
  test.each([
    "",
    "cfg",
    "cfg:open:extra",
    "cfg:page:extra",
    "cfg:features:set:free_only:on",
    "cfg:response:set:unknown:on",
    "cfg:response:set:free_only:yes",
    "cfg:response:set:free_only:on:extra",
    "cfg:channels:list:auto:-1",
    "cfg:channels:list:auto:1.2",
    "cfg:channels:list:auto:01",
    "cfg:channels:list:auto:9007199254740992",
    "cfg:channels:remove:unknown",
    "cfg:channels:add:auto:1",
    "cfg:channels:add:auto:01:0",
    "cfg:channels:remove:allowed:0:-1",
    "cfg:channels:list:auto:1:0:9007199254740992",
    "cfg:channels:list:auto:-1:0:0",
    "cfg:channels:list:allowed:1:1.2:0",
    "cfg:channels:list:auto:1:0:0:extra",
    "cfg:admin:role:extra",
    "cfg:features:stt-open:1",
    "cfg:features:stt-list",
    "cfg:features:stt-pick:01",
    "cfg:features:stt-reset:9007199254740992",
    "cfg:admin:stt-open",
    `cfg:${"a".repeat(100)}`,
  ])("reject %s", (id) => expect(parseConfigCustomId(id)).toBeUndefined());
});

describe("config pages", () => {
  test("response page shows reply gate and explains the free-only bypass", () => {
    const json = JSON.stringify(buildConfigPanel("response", createMockGuildSettings()));
    expect(json).toContain("自動応答の取捨選択");
    expect(json).toContain("cfg:response:set:reply_gate:on");
    expect(json).toContain("無料モデル限定が有効なときは判定せず、すべてに返答します。");
  });
  test("a switch that is on offers a green 無効にする, one that is off a grey 有効にする", () => {
    const json = JSON.stringify(
      buildConfigPanel(
        "features",
        createMockGuildSettings({ webSearchEnabled: true, historyEnabled: false }),
      ),
    );
    const buttons = [
      ...json.matchAll(/"custom_id":"cfg:features:set:([^"]+)","label":"([^"]+)","style":(\d)/g),
    ].map(([, id, label, style]) => ({ id, label, style: Number(style) }));
    expect(buttons).toEqual([
      { id: "web_search:off", label: "無効にする", style: 3 },
      { id: "history:on", label: "有効にする", style: 2 },
      { id: "message_search:on", label: "有効にする", style: 2 },
      { id: "discord_tools:on", label: "有効にする", style: 2 },
      { id: "cron:on", label: "有効にする", style: 2 },
      { id: "image_generation:on", label: "有効にする", style: 2 },
      { id: "code_execution:on", label: "有効にする", style: 2 },
      { id: "code_execution_network:on", label: "有効にする", style: 2 },
      { id: "transcription:on", label: "有効にする", style: 2 },
    ]);
  });
  test("the MCP page is offered only when the operator turned MCP on", () => {
    const settings = createMockGuildSettings();
    const off = JSON.stringify(buildConfigPanel("response", settings));
    expect(off).not.toContain("MCP");
    expect(off).toContain('"value":"prompts"');
    const on = JSON.stringify(buildConfigPanel("response", settings, { mcpEnabled: true }));
    expect(on).toContain('{"label":"MCP","value":"mcp","default":false}');
    expect(on.replace(',{"label":"MCP","value":"mcp","default":false}', "")).toBe(off);
  });
  test("hiddenSwitches leaves exactly those switches out", () => {
    const settings = createMockGuildSettings({
      codeExecutionEnabled: true,
      codeExecutionNetworkEnabled: true,
    });
    const json = JSON.stringify(
      buildConfigPanel("features", settings, {
        hiddenSwitches: new Set<ConfigSwitch>(["code_execution", "code_execution_network"]),
      }),
    );
    expect(json).not.toContain("コード実行");
    expect(json).not.toContain("code_execution");
    expect(json).toContain("cfg:features:set:cron:on");
  });
  test.each([
    { codeExecutionEnabled: false, codeExecutionNetworkEnabled: true, idle: true },
    { codeExecutionEnabled: true, codeExecutionNetworkEnabled: true, idle: false },
    { codeExecutionEnabled: false, codeExecutionNetworkEnabled: false, idle: false },
  ])("shows the stored network value and whether it takes effect: %j", ({ idle, ...stored }) => {
    const json = JSON.stringify(buildConfigPanel("features", createMockGuildSettings(stored)));
    expect(json).toContain(
      `**コード実行からの通信: ${stored.codeExecutionNetworkEnabled ? "有効" : "無効"}**`,
    );
    expect(json.includes("実効値は無効です")).toBe(idle);
  });
  test("a confirmation ID names only a switch that needs one", () => {
    const action = {
      action: "confirm",
      page: "features",
      key: "code_execution_network",
    } as const;
    expect(configCustomId(action)).toBe("cfg:features:confirm:code_execution_network");
    expect(parseConfigCustomId(configCustomId(action))).toEqual(action);
    for (const id of [
      "cfg:features:confirm:web_search",
      "cfg:features:confirm:unknown",
      "cfg:response:confirm:code_execution",
      "cfg:features:confirm:code_execution:on",
    ]) {
      expect(parseConfigCustomId(id)).toBeUndefined();
    }
  });
  test("the confirmations say what turning the switch on means", () => {
    const execution = JSON.stringify(buildSwitchConfirmation("code_execution", []));
    expect(execution).toContain("OpenRouter のサンドボックスに渡ります");
    expect(execution).toContain("30 日間");
    expect(execution).toContain("費用");
    const network = JSON.stringify(
      buildSwitchConfirmation("code_execution_network", ["a.example", "b.example"]),
    );
    expect(network).toContain("`a.example`、`b.example`");
    expect(network).toContain("用途は制限できません");
  });

  test("a switch the deployment turned off is left out even while its stored value is on", () => {
    const settings = createMockGuildSettings({ imageGenerationEnabled: true });
    expect(JSON.stringify(buildConfigPanel("features", settings))).toContain("画像生成");
    const hidden = JSON.stringify(
      buildConfigPanel("features", settings, { hiddenSwitches: new Set(["image_generation"]) }),
    );
    expect(hidden).not.toContain("画像生成");
    expect(hidden).toContain("定期実行");
  });

  test("the Discord 操作 switch names every action it enables, event creation included", () => {
    const json = JSON.stringify(buildConfigPanel("features", createMockGuildSettings()));
    expect(json).toContain("リアクション、投票、スレッド作成、ピン留め、イベント作成");
  });

  test("an untouched guild does not claim a last change", () => {
    const settings = createMockGuildSettings({ updatedBy: null, settingsVersion: 0 });
    expect(JSON.stringify(buildConfigPanel("response", settings))).not.toContain("最終変更");
    expect(
      JSON.stringify(buildConfigPanel("response", { ...settings, settingsVersion: 1 })),
    ).toContain("最終変更");
  });
  test("uncached channels have unknown eligibility unless directly allowed", () => {
    const settings = createMockGuildSettings({
      autoReplyChannels: ["archived", "direct"],
      allowedChannels: ["parent", "direct"],
    });
    const json = JSON.stringify(buildConfigPanel("channels", settings));
    expect(json).not.toContain("許可チャンネル外のため応答しない");
    expect(json).toContain("<#archived> — 親チャンネルが不明のため応答可否を確認できません");
    expect(json).not.toContain("<#direct> —");
  });
  test("all list controls carry both clamped page positions", () => {
    const channels = Array.from({ length: 60 }, (_, i) => `channel-${i}`);
    const json = JSON.stringify(
      buildConfigPanel(
        "channels",
        createMockGuildSettings({
          autoReplyChannels: channels.slice(0, 30),
          allowedChannels: channels,
        }),
        { autoPage: 2, allowedPage: 1 },
      ),
    );
    for (const list of ["auto", "allowed"]) {
      expect(json).toContain(`cfg:channels:add:${list}:1:1`);
      expect(json).toContain(`cfg:channels:remove:${list}:1:1`);
      expect(json).toContain(`cfg:channels:list:${list}:0:1:1`);
      expect(json).toContain(`cfg:channels:list:${list}:2:1:1`);
    }
  });
  test("admin page exposes one text or announcement destination and the disabled clear button", () => {
    const empty = JSON.stringify(buildConfigPanel("admin", createMockGuildSettings()));
    expect(empty).toContain("通知しない");
    expect(empty).toContain('"channel_types":[0,5]');
    expect(empty).toContain('"min_values":1');
    expect(empty).toContain('"max_values":1');
    const selected = JSON.stringify(
      buildConfigPanel("admin", createMockGuildSettings({ releaseAnnounceChannelId: "channel" })),
    );
    expect(selected).toContain("<#channel>");
    expect(selected).toContain("cfg:admin:release-clear");
  });
  test.each(Object.keys(CONFIG_PAGES) as ConfigPage[])("%s has at most 40 components", (page) => {
    const channels = Array.from({ length: 80 }, (_, i) => `${100000000000000000n + BigInt(i)}`);
    const settings = createMockGuildSettings({
      autoReplyChannels: channels,
      allowedChannels: channels.map((id) => `${BigInt(id) + 1000n}`),
      updatedBy: "200000000000000000",
    });
    const panel = buildConfigPanel(page, settings, {
      usedTranscriptionModel: "demo/stt",
      mcpEnabled: true,
    });
    const json = panel.components[0].toJSON();
    expect(countParts(json)).toBeLessThanOrEqual(40);
    expect(panel.flags).toBe(MessageFlags.IsComponentsV2);
    expect(panel.allowedMentions).toEqual({ parse: [] });
    expect(json.components[0].type).toBe(ComponentType.ActionRow);
    expect(JSON.stringify(json)).toContain("<@200000000000000000>");
    const textLength = (value: unknown): number => {
      if (!value || typeof value !== "object") return 0;
      const part = value as { content?: string; components?: unknown[] };
      return (
        (part.content?.length ?? 0) +
        (part.components ?? []).reduce<number>((sum, child) => sum + textLength(child), 0)
      );
    };
    expect(textLength(json)).toBeLessThanOrEqual(4000);
  });
  test("channel pagination reaches item 26 and clamps after removals", () => {
    const channels = Array.from({ length: 26 }, (_, i) => `channel-${i}`);
    const settings = createMockGuildSettings({ autoReplyChannels: channels });
    const json = buildConfigPanel("channels", settings, { autoPage: 1 }).components[0].toJSON();
    expect(JSON.stringify(json)).toContain("channel-25");
    expect(JSON.stringify(json)).not.toContain('"value":"channel-0"');
    expect(
      JSON.stringify(
        buildConfigPanel(
          "channels",
          { ...settings, autoReplyChannels: channels.slice(0, 1) },
          { autoPage: 1 },
        ).components[0].toJSON(),
      ),
    ).toContain('"id":"channel-0"');
  });
  test("empty lists explain defaults and parent permission avoids a false warning", () => {
    const settings = createMockGuildSettings();
    const empty = JSON.stringify(buildConfigPanel("channels", settings).components[0].toJSON());
    expect(empty).toContain("自動応答なし");
    expect(empty).toContain("全チャンネルで応答");
    expect(empty).not.toContain("<@");
    const json = JSON.stringify(
      buildConfigPanel(
        "channels",
        { ...settings, autoReplyChannels: ["thread", "outside"], allowedChannels: ["parent"] },
        { channel: (id) => ({ name: id, parentId: id === "thread" ? "parent" : null }) },
      ).components[0].toJSON(),
    );
    expect(json).toContain("<#outside> — 許可チャンネル外のため応答しない");
    expect(json).not.toContain("<#thread> —");
    expect(json).not.toContain("cfg:channels:remove:");
    expect(JSON.stringify(buildConfigPanel("admin", settings).components[0].toJSON())).toContain(
      "の持ち主だけが変更できる",
    );
  });
  test("a long list names no channel the bot cannot view and says which line it is", () => {
    const ids = Array.from({ length: 27 }, (_, i) => `c${i}`);
    const json = JSON.stringify(
      buildConfigPanel("channels", createMockGuildSettings({ allowedChannels: ids }), {
        allowedPage: 1,
        channel: (id) => ({ name: id === "c26" ? null : `name-${id}`, parentId: null }),
      }).components[0].toJSON(),
    );
    expect(json).toContain('{"label":"name-c25","value":"c25"}');
    expect(json).toContain('{"label":"ID: c26","value":"c26","description":"上の一覧の 2 番目"}');
    expect(json).toContain("<#c26> — Bot が閲覧できないチャンネル");
  });
});
describe("transcription model", () => {
  const models = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `demo/stt-${i}`,
      name: `STT ${i}`,
      created: 0,
    }));
  const show = (
    overrides: Partial<Parameters<typeof buildTranscriptionModelsPanel>[0]> = {},
    selected: string | null = null,
  ): string =>
    JSON.stringify(
      buildTranscriptionModelsPanel({
        settings: createMockGuildSettings({ transcriptionModel: selected, settingsVersion: 7 }),
        used: selected ?? "default/stt",
        models: models(27),
        zdr: true,
        ...overrides,
      }).toJSON(),
    );

  test.each([
    [null, "default/stt", ["default/stt"]],
    ["demo/a", "demo/a", ["demo/a"]],
    ["demo/a", "default/stt", ["demo/a", "default/stt"]],
    ["demo/a", null, ["使えるモデルがありません"]],
  ])("the features page shows the choice %s used as %s", (transcriptionModel, used, expected) => {
    const page = JSON.stringify(
      buildConfigPanel("features", createMockGuildSettings({ transcriptionModel }), {
        usedTranscriptionModel: used,
      }).components[0].toJSON(),
    );
    for (const text of expected) expect(page).toContain(text);
    expect(page).toContain("cfg:features:stt-open");
  });

  test("the page without a resolved model offers no choice", () => {
    const page = JSON.stringify(
      buildConfigPanel("features", createMockGuildSettings()).components[0],
    );
    expect(page).toContain("cfg:features:set:transcription:");
    expect(page).not.toContain("stt-open");
  });

  test("lists 25 models a page, and opens on the page of the chosen one", () => {
    const first = show();
    expect(first).toContain('"demo/stt-24"');
    expect(first).not.toContain('"demo/stt-25"');
    expect(first).toContain("cfg:features:stt-pick:7");
    expect(first).toContain("cfg:features:stt-reset:7");
    for (const second of [show({ index: 1 }), show({ index: 99 }), show({}, "demo/stt-26")]) {
      expect(second).toContain('"demo/stt-26"');
      expect(second).not.toContain('"demo/stt-24"');
    }
    expect(show({ models: models(25) })).not.toContain("stt-list");
  });

  test("tells which part of a long list can be chosen", () => {
    expect(show()).toContain("全 27 件のうち、1〜25 件目");
    expect(show({ index: 1 })).toContain("全 27 件のうち、26〜27 件目");
    expect(show({ models: models(26), index: 1 })).toContain("全 26 件のうち、26 件目");
    expect(show({ models: models(25) })).not.toContain("件目");
  });

  test("says that providers keep nothing only while that is required", () => {
    expect(show()).toContain(
      "録音を保存しない事業者だけが提供するモデルを表示しています。([ZDR - OpenRouter](https://openrouter.ai/docs/guides/features/zdr))",
    );
    expect(show({ zdr: false })).not.toContain("録音を保存しない事業者");
  });

  test.each([
    ["cannot be read", null, "取得できませんでした"],
    ["is empty", [], "選べるモデルがありません"],
  ])("a list that %s leaves only the way back to the default", (_name, list, text) => {
    const panel = show({ models: list });
    expect(panel).toContain(text);
    expect(panel).toContain("stt-reset");
    expect(panel).not.toContain("stt-pick");
    expect(panel).not.toContain("stt-list");
  });
});

describe("LLM parameter forms", () => {
  test("uses form-specific custom IDs and refuses llmParams as an edit or modal form", () => {
    const targets = [
      { scope: "guild" } as const,
      { scope: "channel", channelId: "12345678901234567890" } as const,
      { scope: "user", userId: "12345678901234567890" } as const,
    ];
    const forms = ["systemPrompt", "sampling", "output"] as const;
    for (const target of targets) {
      for (const form of forms) {
        const editId = scopedEditId(form, target);
        expect(editId.length).toBeLessThanOrEqual(100);
        expect(parseScopedConfigId(editId, "actor")).toEqual({ action: "edit", form, target });
        const modal = modalJson(buildSettingsModal(form, target, 7, null));
        expect(modal.custom_id.length).toBeLessThanOrEqual(100);
        expect(parseScopedConfigId(modal.custom_id, "actor")).toEqual({
          action: "submit",
          form,
          target: target.scope === "user" ? { scope: "user", userId: "actor" } : target,
          version: 7,
        });
      }
    }
    expect(parseScopedConfigId("cfg:prompts:edit:llmParams:guild", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:modal:llmParams:guild:0", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:modal:sampling:guild", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:edit:sampling:user", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:remove:systemPrompt:guild:4:5", "200")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:edit:systemPrompt:user:200:4", "200")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:remove:systemPrompt:user:200:4", "200")).toEqual({
      version: 4,
      action: "remove",
      item: "systemPrompt",
      target: { scope: "user", userId: "200" },
    });
    expect(parseScopedConfigId("cfg:prompts:remove:systemPrompt:user:200", "200")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:remove:sampling:guild", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:remove:model:guild", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:remove:llmParams:guild", "actor")).toBeUndefined();
    expect(parseScopedConfigId("cfg:prompts:remove:llmParams:guild:4", "actor")).toEqual({
      version: 4,
      action: "remove",
      item: "llmParams",
      target: { scope: "guild" },
    });
  });

  test("builds one optional field per parameter and selects the saved enum value", () => {
    const output = modalJson(
      buildSettingsModal(
        "output",
        { scope: "guild" },
        3,
        JSON.stringify({ reasoning_effort: "high", max_output_tokens: 120 }),
      ),
    );
    expect(output.title).toBe("長さと推論を編集");
    expect(output.components.map((field) => field.label)).toEqual([...PARAMETER_FORMS.output]);
    expect(Array.from(output.title).length).toBeLessThanOrEqual(45);
    for (const field of output.components) {
      expect(Array.from(field.label ?? "").length).toBeLessThanOrEqual(45);
      expect(Array.from(field.description ?? "").length).toBeLessThanOrEqual(100);
      expect(field.component?.required).toBe(false);
    }
    expect(output.components[0].component).toMatchObject({
      type: 4,
      custom_id: "max_output_tokens",
      style: 1,
      required: false,
      value: "120",
    });
    expect(output.components[1].component?.type).toBe(3);
    expect(output.components[1].component?.options).toEqual([
      { label: "上書きしない", value: "unset", default: false },
      { label: "none", value: "none", default: false },
      { label: "minimal", value: "minimal", default: false },
      { label: "low", value: "low", default: false },
      { label: "medium", value: "medium", default: false },
      { label: "high", value: "high", default: true },
      { label: "xhigh", value: "xhigh", default: false },
      { label: "max", value: "max", default: false },
    ]);
    expect(output.components[3].component?.options?.[0]).toEqual({
      label: "上書きしない",
      value: "unset",
      default: true,
    });

    const sampling = modalJson(
      buildSettingsModal(
        "sampling",
        { scope: "guild" },
        0,
        JSON.stringify({ temperature: 0.7, top_p: 0.9 }),
      ),
    );
    expect(sampling.components).toHaveLength(5);
    expect(sampling.components[0].component?.value).toBe("0.7");
    expect(sampling.components[1].component?.value).toBe("0.9");
    expect(JSON.stringify(sampling)).not.toContain('{\\"temperature\\":0.7');

    const invalidDraft = modalJson(
      buildSettingsModal("output", { scope: "guild" }, 0, null, {
        reasoning_effort: "bogus",
        max_output_tokens: "0x10",
      }),
    );
    expect(invalidDraft.components[0].component?.value).toBe("0x10");
    expect(invalidDraft.components[1].component?.options?.[0].default).toBe(true);

    const draft = modalJson(
      buildSettingsModal("output", { scope: "guild" }, 0, JSON.stringify({ verbosity: "low" }), {
        reasoning_effort: "high",
        verbosity: "unset",
      }),
    );
    const chosen = (index: number) =>
      draft.components[index].component?.options?.filter((option) => option.default);
    expect(chosen(1)).toEqual([expect.objectContaining({ value: "high" })]);
    expect(chosen(3)).toEqual([expect.objectContaining({ value: "unset" })]);

    const systemPrompt = modalJson(
      buildSettingsModal("systemPrompt", { scope: "user", userId: "200" }, 4, "keep this"),
    );
    expect(systemPrompt).toMatchObject({
      custom_id: "cfg:modal:systemPrompt:user:4",
      title: "システムプロンプトを編集",
    });
    expect(systemPrompt.components[0].component).toMatchObject({
      type: 4,
      custom_id: "value",
      style: 2,
      required: false,
      value: "keep this",
    });
  });

  test("shows saved LLM parameters as fields and offers both form buttons", () => {
    const stored: ScopedSettings = {
      model: null,
      imageModel: null,
      llmParams: '{"temperature":0.7,"top_p":0.9}',
      systemPrompt: null,
      version: 4,
    };
    const resolved: ResolvedSettings = {
      model: { value: "test-model:fixture", source: "channel" },
      imageModel: null,
      llmParams: {
        temperature: { value: 0.7, source: "channel" },
        top_p: { value: 0.9, source: "channel" },
      },
      systemPrompt: null,
    };
    const target = { scope: "channel", channelId: "101" } as const;
    const json = JSON.stringify(
      buildConfigPanel("prompts", createMockGuildSettings(), {
        scopedSettings: { target, stored, resolved },
      }),
    );
    expect(json).toContain("**保存値** `temperature` 0.7、`top_p` 0.9");
    expect(json).not.toContain('{\\"temperature\\":0.7');
    expect(json).toContain('"custom_id":"cfg:prompts:edit:sampling:channel:101"');
    expect(json).toContain('"label":"応答の傾向を編集"');
    expect(json).toContain('"custom_id":"cfg:prompts:edit:output:channel:101"');
    expect(json).toContain('"label":"長さと推論を編集"');
    expect(json).toContain('"custom_id":"cfg:prompts:remove:llmParams:channel:101:4"');
    expect(json).toContain('"custom_id":"cfg:prompts:edit:systemPrompt:channel:101"');
    expect(json).toContain('"custom_id":"cfg:prompts:remove:systemPrompt:channel:101:4"');
    expect(json).not.toContain("cfg:prompts:edit:llmParams");
    const personal = JSON.stringify(
      buildPersonalSettingsPanel({
        target: { scope: "user", userId: "200" },
        stored,
        resolved,
      }),
    );
    expect(personal).toContain('"custom_id":"cfg:prompts:remove:systemPrompt:user:200:4"');
    expect(personal).toContain('"custom_id":"cfg:prompts:edit:sampling:user:200"');
    expect(personal).toContain('"label":"応答の傾向を編集"');
  });

  test("shows unparsable saved LLM parameters as raw text and null as unset", () => {
    const stored: ScopedSettings = {
      model: null,
      imageModel: null,
      llmParams: "{broken",
      systemPrompt: null,
      version: 0,
    };
    const resolved: ResolvedSettings = {
      model: { value: "test-model:fixture", source: "guild" },
      imageModel: null,
      llmParams: {},
      systemPrompt: null,
    };
    const raw = JSON.stringify(
      buildConfigPanel("prompts", createMockGuildSettings(), {
        scopedSettings: { target: { scope: "guild" }, stored, resolved },
      }),
    );
    expect(raw).toContain("**保存値** `{broken`");
    const empty = JSON.stringify(
      buildConfigPanel("prompts", createMockGuildSettings(), {
        scopedSettings: {
          target: { scope: "guild" },
          stored: { ...stored, llmParams: null },
          resolved,
        },
      }),
    );
    expect(empty).toContain("**保存値** 未設定");
  });
});
