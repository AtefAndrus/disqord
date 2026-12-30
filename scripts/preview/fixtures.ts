/**
 * プレビュー対象の代表的な Bot UI 状態（fixture）。
 *
 * 重要: ここでは「実際の Bot UI 生成関数」をそのまま呼び出してペイロードを
 * 得る。プレビューが本物のコードを反映するため、UI 関数を改修すれば
 * `bun run preview` の出力に即反映される。
 */

import { ComponentType, type ContainerBuilder } from "discord.js";
import { EXPLAIN_RESTARTING_MESSAGE } from "../../src/bot/commands/explain";
import { buildHelpContainer } from "../../src/bot/commands/handlers";
import { buildStatsContainers } from "../../src/bot/commands/stats";
import { buildConnectionNotice } from "../../src/bot/events/connectHandler";
import { MCP_ERROR_MESSAGES } from "../../src/bot/events/mcpPanelHandler";
import { buildReportedNotice, buildReportPanel } from "../../src/bot/events/reportReplyCommand";
import {
  describeServerToolOutcome,
  formatShellProgress,
  layoutFinalMessages,
  SHELL_RUNNING,
} from "../../src/bot/events/streamingUpdater";
import { buildMcpApprovalCard, type McpCard } from "../../src/bot/mcpApprovalCard";
import {
  buildAttachmentMessages,
  buildShellRunContainer,
} from "../../src/bot/shellResultPublisher";
import type { CronJob, CronProposal } from "../../src/db/repositories/cronRepository";
import type { ShellCommandOutput, ShellItem } from "../../src/llm/serverTools/shell";
import type { ConnectionStatus } from "../../src/services/apiKeyService";
import { nextThreeRuns } from "../../src/services/cronSchedule";
import { buildScheduledPages } from "../../src/services/cronService";
import type { McpGrant } from "../../src/services/mcpService";
import {
  type McpServerView,
  type McpSignInView,
  serializeDefinition,
} from "../../src/services/mcpService";
import type { ModelDetails } from "../../src/services/modelService";
import { buildReleaseNotePages } from "../../src/services/releaseNotes";
import type { GuildSettings, ResponseArtifact } from "../../src/types";
import type { ResolvedSettings, ScopedSettings } from "../../src/types/settings";
import {
  badgeText,
  buildErrorContainer,
  buildStoppedContainer,
  buildStoppedFooterText,
  buildStreamingContainer,
  buildSuccessNoticeContainer,
  type FinalMetadata,
  measureTextBudget,
  STREAMING_LABEL,
  splitTextIntoMessages,
} from "../../src/utils/chatContainerBuilder";
import {
  buildAccountPanel,
  buildConfigPanel,
  buildPersonalSettingsPanel,
  buildTranscriptionModelsPanel,
  CONFIG_PAGES,
  type ConfigPage,
} from "../../src/utils/configPanel";
import { buildCronDetail, buildCronList, buildCronProposalCard } from "../../src/utils/cronPanel";
import { getColorForModel } from "../../src/utils/embedBuilder";
import {
  buildMcpDetail,
  buildMcpRemoval,
  buildMcpSignIn,
  buildMcpUsers,
} from "../../src/utils/mcpPanel";
import {
  buildCurrentModelContainer,
  buildModelChangeContainer,
} from "../../src/utils/modelDetailsContainer";
import type { PlannedMessage, ResponseLayoutInput } from "../../src/utils/responseLayoutPlanner";
import { buildStatusMessage } from "../../src/utils/statusMessage";
import type { IRenderMessage } from "./payloadToMarkup";

export interface IFixture {
  id: string;
  title: string;
  note: string;
  messages: IRenderMessage[];
}

/** Components V2: Container 1 個が message 1 通（toComponentsV2Payload と同じ構造） */
function packContainers(containers: ContainerBuilder[]): IRenderMessage[] {
  return containers.map((c) => ({ embeds: [], components: [c.toJSON()] }));
}

const DEMO_MODEL = "demo/preview-model:placeholder";
const DEMO_COLOR = getColorForModel(DEMO_MODEL);
const TRIGGER_MESSAGE_ID = "400000000000000000";

const settings: GuildSettings = {
  guildId: "100000000000000000",
  adminRoleId: null,
  releaseAnnounceChannelId: "300000000000000000",
  allowedChannels: null,
  settingsVersion: 1,
  updatedBy: "200000000000000000",
  defaultModel: DEMO_MODEL,
  imageModel: null,
  transcriptionModel: null,
  llmParams: null,
  systemPrompt: null,
  freeModelsOnly: true,
  showLlmDetails: false,
  autoReplyChannels: ["300000000000000000"],
  webSearchEnabled: true,
  reasoningDisplayEnabled: true,
  twitterExpandEnabled: true,
  historyEnabled: false,
  messageSearchEnabled: false,
  discordToolsEnabled: false,
  cronEnabled: true,
  replyGateEnabled: false,
  imageGenerationEnabled: false,
  codeExecutionEnabled: false,
  codeExecutionNetworkEnabled: false,
  transcriptionEnabled: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const CONNECTED: ConnectionStatus = {
  status: "connected",
  revision: "preview-iv",
  keyHash: "preview-hash",
};

const RELEASE_NOTE_BODY = (() => {
  const items = Array.from(
    { length: 100 },
    (_, i) =>
      `- 会話履歴を Discord から読み、窓の外は tool で取りに行く変更の ${i + 1} 番目の項目 ([#${100 + i}](https://github.com/AtefAndrus/disqord/pull/${100 + i}))`,
  );
  return `### Added\n\n${items.slice(0, 70).join("\n")}\n\n### Fixed\n\n${items.slice(70).join("\n")}`;
})();

const LONG_ANSWER = (() => {
  const para =
    "OpenRouter は複数の LLM プロバイダを単一 API で扱えるルーティング層です。" +
    "モデル ID を切り替えるだけで DeepSeek・Llama・GPT 系などへリクエストを振り分けられます。\n";
  const code =
    '```ts\nconst res = await client.chat({\n  model: "provider/model-id",\n  messages,\n});\n```\n';
  let body = "## 長文応答の分割プレビュー\n\n";
  // ページ番号フッターと「詳細は末尾 message のみ」の分岐を描画させるため、1 message の本文予算
  // （MAX_TOTAL_CHARS_PER_MESSAGE からバッジと footer 見積りを引いた残り）を超える段落数にする。
  // 予算が変われば必要な段落数も変わるので、実際に 2 message 以上へ割れることは
  // tests/unit/scripts/previewFixtures.test.ts が検証する。
  for (let i = 0; i < 34; i++) {
    body += `${i + 1}. ${para}`;
    if (i === 6) body += code;
  }
  return body;
})();

/** 添付のうち、中身が PNG のものだけを絵として描く（ほかは枠で代用する） */
function pngDataUrls(files: PlannedMessage["files"]): Record<string, string> {
  return Object.fromEntries(
    files.flatMap(({ name, attachment }) =>
      name && Buffer.isBuffer(attachment) && attachment.subarray(1, 4).toString() === "PNG"
        ? [[name, `data:image/png;base64,${attachment.toString("base64")}`]]
        : [],
    ),
  );
}

async function buildFinalMessages(
  text: string,
  metadata: FinalMetadata,
  rest: Partial<
    Pick<
      ResponseLayoutInput,
      "usedTools" | "searchLinks" | "artifacts" | "warnings" | "reasoning" | "regenerateMessageId"
    >
  > = {},
): Promise<IRenderMessage[]> {
  const messages = await layoutFinalMessages(TRIGGER_MESSAGE_ID, text, {
    modelName: DEMO_MODEL,
    color: DEMO_COLOR,
    metadata,
    regenerateMessageId: TRIGGER_MESSAGE_ID,
    ...rest,
  });
  return messages.map(({ container, files }) => ({
    embeds: [],
    components: [container.toJSON()],
    images: pngDataUrls(files),
  }));
}

/** The same messages with every Collapsible open, as after a press. */
function withOpenCollapsibles(messages: readonly IRenderMessage[]): IRenderMessage[] {
  return messages.map((message) => ({
    ...message,
    components: message.components.map((component) =>
      component.type === ComponentType.Container
        ? {
            ...component,
            components: component.components.map((child) =>
              child.type === ComponentType.Collapsible
                ? { ...child, items: child.items.map((item) => ({ ...item, expanded: true })) }
                : child,
            ),
          }
        : component,
    ),
  }));
}

function demoImages(count: number): ResponseArtifact[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: "image",
    bytes: new Uint8Array(1),
    filename: `img_${TRIGGER_MESSAGE_ID}_${i + 1}.png`,
    description: "夕焼けの海辺を歩く柴犬の水彩画",
  }));
}

function shellRun(commands: string[], output: ShellCommandOutput[]): ShellItem {
  return {
    type: "openrouter:shell",
    status: "completed",
    container_id: "run_preview",
    action: { commands },
    output,
  };
}

function shellProgress(statuses: string[]): ContainerBuilder {
  return buildStreamingContainer({
    text: "1 から 100 までの素数を数えます。",
    modelName: DEMO_MODEL,
    color: DEMO_COLOR,
    isFirst: true,
    isLast: true,
    triggerMessageId: TRIGGER_MESSAGE_ID,
    label: `${STREAMING_LABEL}${formatShellProgress(statuses)}`,
  });
}

/** 別行立ての 3 式、文中の数式、描けない式（色の指定）、区切り線を 1 つの返答に入れる */
const MATH_ANSWER = [
  "2 次方程式 $ax^2 + bx + c = 0$ の解は、平方完成で求められます。",
  "",
  "$$",
  "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}",
  "$$",
  "",
  "判別式 \\(D = b^2 - 4ac\\) の符号で、実数解の数が決まります。",
  "\\[",
  "N = \\begin{cases} 2 & (D > 0) \\\\ 1 & (D = 0) \\\\ 0 & (D < 0) \\end{cases}",
  "\\]",
  "---",
  "行列の形では、次のように書けます。",
  "$$",
  "\\begin{pmatrix} x & 1 \\end{pmatrix} \\begin{pmatrix} a & b/2 \\\\ b/2 & c \\end{pmatrix} \\begin{pmatrix} x \\\\ 1 \\end{pmatrix} = 0 \\tag{1}",
  "$$",
  "画像にできない式は、TeX のまま表示します。",
  "$$",
  "\\color{red}{E} = mc^2",
  "$$",
].join("\n");

export async function buildFixtures(): Promise<IFixture[]> {
  const fixtures: IFixture[] = [];
  fixtures.push({
    id: "message-explain",
    title: "アプリ → 解説する",
    note: "実行した本人にだけ見える解説",
    messages: await buildFinalMessages(
      "**WAL（先行書き込みログ）**\nSQLite がデータベース本体を更新する前に、変更を記録するログです。\nほかの接続が書き込み中でも、読み取りを続けられます。",
      { showDetails: false },
      { regenerateMessageId: undefined },
    ),
  });
  fixtures.push({
    id: "message-explain-deadline",
    title: "解説の時間切れ",
    note: "締め切りに達したときの表示",
    messages: packContainers([
      buildStoppedContainer({
        text: "解説が制限時間に達しました。",
        modelName: DEMO_MODEL,
        color: DEMO_COLOR,
        isFirst: true,
        isLast: true,
        elapsedSeconds: 780,
        receivedChars: 0,
        reason: "deadline",
      }),
    ]),
  });
  fixtures.push({
    id: "message-explain-restarting",
    title: "再起動中に解説を実行",
    note: "実行した本人にだけ見える案内",
    messages: packContainers([buildErrorContainer(EXPLAIN_RESTARTING_MESSAGE)]),
  });
  fixtures.push({
    id: "message-report",
    title: "アプリ → 返答を報告",
    note: "実行した本人にだけ見える、理由を選ぶ画面と報告した後の表示",
    messages: packContainers([
      buildReportPanel(TRIGGER_MESSAGE_ID),
      buildReportedNotice(TRIGGER_MESSAGE_ID, "wrong_facts"),
    ]),
  });
  for (const page of Object.keys(CONFIG_PAGES) as ConfigPage[]) {
    if (page === "prompts") continue;
    fixtures.push({
      id: `config-${page}`,
      title: `/config · ${CONFIG_PAGES[page]}`,
      note: "公開の設定パネル",
      messages: packContainers(
        buildConfigPanel(page, settings, {
          guildConnection: CONNECTED,
          usedTranscriptionModel: "demo/preview-stt-0",
          mcpEnabled: true,
        }).components,
      ),
    });
  }
  const transcriptionModels = Array.from({ length: 27 }, (_, i) => ({
    id: `demo/preview-stt-${i}`,
    name: `Demo: Preview STT ${i}`,
    created: 0,
  }));
  fixtures.push({
    id: "config-transcription-models",
    title: "/config · 文字起こしのモデルを選ぶ",
    note: "押した人だけに見える一覧、選んだモデルを使えないとき、一覧を取得できないとき",
    messages: packContainers([
      buildTranscriptionModelsPanel({
        settings,
        used: "demo/preview-stt-0",
        models: transcriptionModels,
        zdr: true,
      }),
      buildTranscriptionModelsPanel({
        settings: { ...settings, transcriptionModel: "demo/removed-stt" },
        used: "demo/preview-stt-0",
        models: transcriptionModels.slice(0, 3),
        zdr: true,
      }),
      buildTranscriptionModelsPanel({
        settings,
        used: "demo/preview-stt-0",
        models: null,
        zdr: true,
      }),
    ]),
  });
  const stored: ScopedSettings = {
    model: DEMO_MODEL,
    imageModel: "demo/preview-image:placeholder",
    llmParams: '{"temperature":0.3}',
    systemPrompt: "技術用語には短い説明を添えてください。",
    version: 2,
  };
  const resolved: ResolvedSettings = {
    model: { value: DEMO_MODEL, source: "channel" },
    imageModel: { value: "demo/preview-image:placeholder", source: "channel" },
    llmParams: {
      temperature: { value: 0.3, source: "channel" },
      top_p: { value: 0.9, source: "model_default" },
    },
    systemPrompt: { value: stored.systemPrompt ?? "", source: "channel" },
  };
  fixtures.push({
    id: "config-prompts",
    title: "/config · プロンプトとパラメータ",
    note: "チャンネルの保存値、実効値と由来",
    messages: packContainers(
      buildConfigPanel("prompts", settings, {
        scopedSettings: {
          target: { scope: "channel", channelId: "300000000000000000" },
          stored,
          resolved,
          payerNote: "サーバーまたは Bot の既定のキーで支払う場合の実効値",
          defaultImageModel: "demo/default-image:placeholder",
        },
      }).components,
    ),
  });
  fixtures.push({
    id: "config-personal",
    title: "自分の設定",
    note: "本人に表示する保存値、実効値と由来",
    messages: packContainers(
      buildPersonalSettingsPanel({
        target: { scope: "user", userId: "200000000000000000" },
        stored: { ...stored, systemPrompt: null, llmParams: null },
        resolved: { ...resolved, model: { value: DEMO_MODEL, source: "user" } },
        payerNote: "自分の OpenRouter アカウントで支払う場合の実効値",
        defaultImageModel: "demo/default-image:placeholder",
      }).components,
    ),
  });
  fixtures.push({
    id: "config-admin-unreadable",
    title: "/config · 管理（キーを読み取れない接続）",
    note: "接続し直すボタンと解除ボタンを表示",
    messages: packContainers(
      buildConfigPanel("admin", settings, {
        guildConnection: { status: "unreadable", revision: "preview-iv" },
      }).components,
    ),
  });
  fixtures.push({
    id: "account",
    title: "/account",
    note: "本人に表示する接続状態、残額、操作ボタン",
    messages: packContainers([buildAccountPanel(CONNECTED, "$4.20（上限 $5.00）")]),
  });
  fixtures.push({
    id: "connection-error",
    title: "OpenRouter の接続に失敗したとき",
    note: "見出し、状態、やり直し方を表示",
    messages: packContainers([
      buildConnectionNotice(
        "**状態**: 接続できませんでした。\n-# `/account` からやり直してください。",
        true,
      ),
    ]),
  });

  const mcpServer = (
    name: string,
    names: readonly string[],
    server: Partial<McpServerView["server"]> = {},
    users: string[] = [],
    roles: string[] = [],
  ): McpServerView => ({
    server: {
      id: "11111111-2222-3333-4444-555555555555",
      guildId: settings.guildId,
      name,
      url: `https://${name}.example.com/mcp`,
      registeredBy: "200000000000000000",
      everyone: false,
      token: null,
      signInId: null,
      version: 1,
      createdAt: 0,
      ...server,
    },
    signedOut: false,
    users,
    roles,
    tools: names.map((tool, i) => ({
      name: tool,
      definition: serializeDefinition({
        name: tool,
        description: `Runs ${tool} on the workspace. Takes an **id** and returns the text with its last update, or an empty list when nothing matches.`,
        inputSchema: { type: "object" },
        ...(i % 4 !== 2 && {
          annotations: { readOnlyHint: i % 4 === 0, ...(i % 4 === 1 && { destructiveHint: true }) },
        }),
      }),
      access: i % 4 === 0 ? "read" : i % 4 === 1 ? "write" : "unused",
      changed: i === 2,
    })),
  });
  const mcpDocs = mcpServer("docs", [
    "search_pages",
    "update_page",
    "get_page",
    "list_comments",
    "get_database",
  ]);
  const mcpLarge = mcpServer(
    "tracker",
    Array.from({ length: 60 }, (_, i) => `project_tracker_operation_with_a_long_name_${i + 1}`),
    {},
    ["200000000000000001", "200000000000000002"],
    ["300000000000000001"],
  );
  const registrant = mcpDocs.server.registeredBy;
  const mcpSignedOut: McpServerView = {
    ...mcpServer(
      "notion",
      ["search", "create-page"],
      { signInId: "s", token: { ciphertext: "", iv: "", authTag: "" } },
      ["200000000000000001"],
    ),
    signedOut: true,
  };
  const mcpSignIn: McpSignInView = {
    id: "11111111-2222-3333-4444-555555555555",
    name: "notion",
    serverHost: "mcp.notion.example",
    signInHost: "auth.notion.example",
    url: "https://auth.notion.example/authorize?state=1",
    expiresAt: Date.now() + 15 * 60_000,
  };
  const mcpList = (servers: McpServerView[], acceptsTokens = true): ContainerBuilder =>
    buildConfigPanel("mcp", settings, { mcpEnabled: true, mcpList: { servers, acceptsTokens } })
      .components[0];
  fixtures.push(
    {
      id: "config-mcp-list",
      title: "/config · MCP · 登録の一覧",
      note: "登録があるとき、上限の 5 件のとき、登録が無く token を保存できないとき",
      messages: packContainers([
        mcpList([mcpDocs, mcpLarge]),
        mcpList([
          mcpDocs,
          mcpLarge,
          ...["wiki", "calendar", "search"].map((name) =>
            mcpServer(name, ["lookup"], { everyone: true }),
          ),
        ]),
        mcpList([], false),
      ]),
    },
    {
      id: "config-mcp-detail",
      title: "/config · MCP · 登録の詳細",
      note: "登録した人の画面、使うツールが多いときのほかの管理者の画面、削除の確認",
      messages: packContainers([
        buildMcpDetail(mcpDocs, registrant),
        buildMcpDetail(mcpLarge, "200000000000000009"),
        buildMcpRemoval(mcpDocs),
      ]),
    },
    {
      id: "config-mcp-signin",
      title: "/config · MCP · サインイン",
      note: "登録するとき、リンクがボタンに収まらない長さのとき、サインインし直すとき",
      messages: packContainers([
        buildMcpSignIn(
          mcpSignIn,
          "**この MCP サーバを使うには、サインインが要ります。** まだ登録していません。",
        ),
        buildMcpSignIn({ ...mcpSignIn, url: `${mcpSignIn.url}${"0".repeat(600)}` }),
        buildMcpSignIn({ ...mcpSignIn, current: mcpSignedOut }),
      ]),
    },
    {
      id: "config-mcp-signed-out",
      title: "/config · MCP · サインインが切れたとき",
      note: "一覧、登録した人の詳細、使える人",
      messages: packContainers([
        mcpList([mcpSignedOut]),
        buildMcpDetail(mcpSignedOut, registrant),
        buildMcpUsers(mcpSignedOut),
      ]),
    },
    {
      id: "config-mcp-users",
      title: "/config · MCP · 使える人",
      note: "登録した人だけのとき、人とロールを選んだとき",
      messages: packContainers([buildMcpUsers(mcpDocs), buildMcpUsers(mcpLarge)]),
    },
    {
      id: "config-mcp-error",
      title: "/config · MCP · エラー",
      note: "登録に失敗したとき、古い画面から操作したとき",
      messages: packContainers(
        (["unauthorized", "stale"] as const).map((error) =>
          buildErrorContainer(MCP_ERROR_MESSAGES[error], "MCP サーバ"),
        ),
      ),
    },
  );

  const now = Date.now();
  const cronJobs: CronJob[] = [
    {
      id: 3,
      guildId: settings.guildId,
      channelId: "300000000000000000",
      userId: "200000000000000000",
      name: "朝の英単語",
      prompt: "英語の中級者向けに、英単語を 1 つ選び、意味と例文を 1 つずつ紹介してください。",
      kind: "cron",
      expr: "0 9 * * 1-5",
      silent: false,
      webSearch: false,
      status: "active",
      nextRunAt: now + 3 * 3_600_000,
      lastRunAt: now - 21 * 3_600_000,
      failCount: 0,
      lastError: null,
      version: 4,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 2,
      guildId: settings.guildId,
      channelId: "300000000000000000",
      userId: "200000000000000000",
      name: "週報の書き方",
      prompt: "週報の書き方のコツを 3 行で投稿してください。",
      kind: "cron",
      expr: "0 17 * * 5",
      silent: true,
      webSearch: false,
      status: "paused",
      nextRunAt: null,
      lastRunAt: now - 6 * 86_400_000,
      failCount: 3,
      lastError: "配信先で bot に投稿権限が必要です。",
      version: 7,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 1,
      guildId: settings.guildId,
      channelId: "300000000000000000",
      userId: "200000000000000000",
      name: "リリース当日の告知",
      prompt: "今日が新バージョンの公開日であることを告知してください。",
      kind: "once",
      expr: new Date(now - 86_400_000).toISOString(),
      silent: false,
      webSearch: false,
      status: "done",
      nextRunAt: null,
      lastRunAt: now - 86_400_000,
      failCount: 0,
      lastError: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    },
  ];
  fixtures.push({
    id: "cron-list",
    title: "/cron · 一覧",
    note: "buildCronList: 自分にだけ見えるパネル。選択欄と追加ボタン",
    messages: packContainers(buildCronList(cronJobs, 0).components),
  });
  for (const job of cronJobs) {
    fixtures.push({
      id: `cron-detail-${job.status}`,
      title: `/cron · 詳細（${job.status}）`,
      note: "buildCronDetail: 状態によってボタンが変わる",
      messages: packContainers(buildCronDetail(job).components),
    });
  }
  const proposal: CronProposal = {
    id: 5,
    guildId: settings.guildId,
    channelId: "300000000000000000",
    userId: "200000000000000000",
    targetJobId: null,
    targetVersion: null,
    name: "朝の英単語",
    prompt: cronJobs[0]?.prompt ?? "",
    kind: "cron",
    expr: "0 9 * * 1-5",
    silent: false,
    webSearch: false,
    expiresAt: now + 86_400_000,
    createdAt: now,
  };
  fixtures.push({
    id: "cron-proposal",
    title: "定期実行: 確認カード",
    note: "buildCronProposalCard: 読み下し、次の 3 回、登録と取り消しのボタン",
    messages: packContainers(
      buildCronProposalCard(proposal, {
        state: "pending",
        nextRuns: nextThreeRuns(proposal, now),
      }).components,
    ),
  });
  fixtures.push({
    id: "cron-proposal-approved",
    title: "定期実行: 確認カード（承認後）",
    note: "buildCronProposalCard: ボタンを外して登録済みを示す",
    messages: packContainers(
      buildCronProposalCard(proposal, {
        state: "approved",
        nextRuns: nextThreeRuns(proposal, now).slice(0, 1),
      }).components,
    ),
  });
  fixtures.push({
    id: "cron-proposal-search-on",
    title: "定期実行: 確認カード（Web 検索オン）",
    note: "検索の課金説明を表示する",
    messages: packContainers(
      buildCronProposalCard(
        { ...proposal, webSearch: true },
        {
          state: "pending",
          nextRuns: nextThreeRuns(proposal, now),
          guildWebSearchEnabled: true,
        },
      ).components,
    ),
  });
  fixtures.push({
    id: "cron-proposal-search-guild-off",
    title: "定期実行: 確認カード（ギルドの Web 検索オフ）",
    note: "検索が使われないことを表示する",
    messages: packContainers(
      buildCronProposalCard(
        { ...proposal, webSearch: true },
        {
          state: "pending",
          nextRuns: nextThreeRuns(proposal, now),
          guildWebSearchEnabled: false,
        },
      ).components,
    ),
  });
  const mcpGrant: McpGrant = {
    serverId: "s1",
    serverName: "notes",
    serverHost: "mcp.notes.example",
    guildId: settings.guildId,
    userId: "200000000000000000",
    roleIds: [],
    signInId: null,
    access: "write",
    tool: { name: "create-page", inputSchema: { type: "object" } },
    definition: "",
  };
  const mcpCard: McpCard = {
    id: "00000000-0000-0000-0000-000000000000",
    grant: mcpGrant,
    args: { title: "12 月の定例の議事録", tags: ["会議"], body: "決めたこと\n- 次回は 1/8" },
    expiresAt: now + 900_000,
  };
  for (const [id, title, state, text] of [
    ["waiting", "確認待ち", { kind: "waiting" }, ""],
    [
      "succeeded",
      "実行した後",
      { kind: "succeeded" },
      '{"pages":[{"id":"4450e9ed","title":"議事録"}]}',
    ],
    ["failed", "失敗したとき", { kind: "failed" }, "parent page was not found"],
    ["not-run", "実行しなかったとき", { kind: "not_run", reason: "tool_changed" }, ""],
    ["unknown", "結果が分からないとき", { kind: "unknown" }, ""],
  ] as const)
    fixtures.push({
      id: `mcp-card-${id}`,
      title: `MCP: 書き込みの確認カード（${title}）`,
      note: "buildMcpApprovalCard: 接続先、ツール、引数の全体、返ってきた結果",
      messages: packContainers([
        buildMcpApprovalCard(mcpCard, state, { isError: id === "failed", text, omitted: 0 }),
      ]),
    });
  const withTools = await buildFinalMessages(
    "「忘年会」で検索したところ、1 件見つかりました。",
    {
      showDetails: true,
      model: DEMO_MODEL,
      latency: 11_300,
      usage: { prompt_tokens: 31_385, completion_tokens: 841, total_tokens: 32_226 },
    },
    {
      reasoning: { text: "忘年会のページを検索してから、本文を読む。", model: DEMO_MODEL },
      usedTools: [
        {
          name: "notion/notion-search",
          args: { query: "忘年会" },
          result: '{"results":[{"id":"1","title":"忘年会の段取り"}]}',
        },
        {
          name: "notion/notion-fetch",
          args: { id: "1" },
          result: "# 忘年会の段取り\n\n- 会場の候補を 3 つ挙げる\n- 12/10 までに人数を決める",
        },
      ],
    },
  );
  fixtures.push({
    id: "chat-mcp-tools",
    title: "チャット返信（MCP のツールを使ったとき）",
    note: "推論の下に、ツールの呼び出しが 1 件ずつ並ぶ",
    messages: withTools,
  });
  fixtures.push({
    id: "chat-mcp-tools-open",
    title: "チャット返信（MCP のツールの呼び出しを開いた状態）",
    note: "chat-mcp-tools の折りたたみを開いたところ",
    messages: withOpenCollapsibles(withTools),
  });
  const previewCronJob = cronJobs[0];
  if (!previewCronJob) throw new Error("cron preview job is missing");
  fixtures.push({
    id: "cron-detail-search-confirm",
    title: "/cron · 詳細（Web 検索オンの確認）",
    note: "検索の課金説明と確定ボタンを表示する",
    messages: packContainers(
      buildCronDetail(
        { ...previewCronJob, webSearch: false },
        {
          confirmSearchOn: true,
          guildWebSearchEnabled: true,
        },
      ).components,
    ),
  });
  fixtures.push({
    id: "cron-delivery",
    title: "定期実行: 配信",
    note: "buildScheduledPages: チャットの最終ページにジョブ名の見出しを足したもの",
    messages: packContainers(
      buildScheduledPages(
        "朝の英単語",
        "**serendipity**（名詞）: 思いがけない幸運な発見\n\n> I found this café by serendipity.\n> この喫茶店は偶然見つけた。",
        DEMO_MODEL,
        { showDetails: false, model: DEMO_MODEL },
      ),
    ),
  });

  // 1. /status（ギルド内・ボタンあり）
  const statusGuild = buildStatusMessage({
    version: "1.4.0",
    guild: {
      settings: { ...settings, replyGateEnabled: true, imageGenerationEnabled: true },
      channelId: "300000000000000000",
      payer: "guild",
      defaultImageModel: "meta/muse-image-2",
    },
  });
  fixtures.push({
    id: "status-guild",
    title: "/status（ギルド・ボタンあり）",
    note: "このチャンネルでの応答のしかた、サーバー側の支払い先、設定へのボタン",
    messages: packContainers(statusGuild.components),
  });

  // 2. /status（DM・ボタンなし）
  const statusDm = buildStatusMessage({
    version: "1.4.0",
  });
  fixtures.push({
    id: "status-dm",
    title: "/status（DM・設定なし）",
    note: "DM で表示するバージョン",
    messages: packContainers(statusDm.components),
  });

  // 3. /help
  fixtures.push({
    id: "help",
    title: "/help",
    note: "成功通知用 Components V2 Container: 見出し、太字、インラインコード",
    messages: packContainers([buildHelpContainer()]),
  });

  fixtures.push({
    id: "stats-server",
    title: "/stats server",
    note: "サーバーの使用統計と、コストが不明な応答の件数を表示",
    messages: packContainers(
      buildStatsContainers(
        {
          totals: {
            requests: 24,
            stopped: 1,
            failed: 1,
            incompleteCompleted: 1,
            incompleteInterrupted: 2,
            promptTokens: 45_791,
            completionTokens: 6_452,
            totalTokens: 52_243,
            cost: 0.0942,
            unknownCost: 3,
            averageLatencyMs: 2_988,
          },
          topModels: [{ id: DEMO_MODEL, requests: 24 }],
          topUsers: [{ id: "200000000000000000", requests: 12 }],
          models: [],
        },
        { type: "server" },
        "month",
      ),
    ),
  });

  // /release-note（長い節が複数ページに分かれる）
  fixtures.push({
    id: "release-note",
    title: "/release-note",
    note: "buildReleaseNotePages: 先頭ページだけに見出し、残りは follow-up",
    messages: packContainers(
      buildReleaseNotePages({ major: 1, minor: 5, patch: 0 }, RELEASE_NOTE_BODY).flatMap(
        (page) => (page.components ?? []) as ContainerBuilder[],
      ),
    ),
  });

  const details: ModelDetails = {
    id: DEMO_MODEL,
    name: "Demo Preview Model",
    contextLength: 163840,
    pricing: { prompt: "0", completion: "0" },
    isFree: true,
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportedParameters: [],
    supportsTools: false,
  };
  const cheapDetails: ModelDetails = {
    ...details,
    id: "demo/small-model",
    name: "Demo Small Model",
    pricing: { prompt: "0.000001", completion: "0.000005" },
    isFree: false,
  };
  const paidDetails: ModelDetails = {
    ...details,
    id: "demo/large-model",
    name: "Demo Large Model",
    contextLength: 1_000_000,
    pricing: { prompt: "0.000003", completion: "0.000005" },
    isFree: false,
    inputModalities: ["text", "image", "file"],
  };
  fixtures.push({
    id: "model-set",
    title: "/model の変更結果",
    note: "buildModelChangeContainer: 有料同士、無料から有料、変更前の情報なし、同じモデル",
    messages: packContainers([
      buildModelChangeContainer(paidDetails, cheapDetails.id, cheapDetails),
      buildModelChangeContainer(paidDetails, details.id, details),
      buildModelChangeContainer(paidDetails, "demo/removed-model", null),
      buildModelChangeContainer(paidDetails, paidDetails.id, paidDetails),
    ]),
  });

  // 5. エラー
  fixtures.push({
    id: "error",
    title: "エラー通知",
    note: "buildErrorContainer: 赤い accent と警告付き見出し",
    messages: packContainers([
      buildErrorContainer(
        "OpenRouter API がタイムアウトしました。しばらくしてから再試行してください。",
      ),
    ]),
  });

  fixtures.push({
    id: "model-current",
    title: "/model",
    note: "既定のモデルと OpenRouter のモデル一覧へのリンク",
    messages: packContainers([buildCurrentModelContainer(DEMO_MODEL, details)]),
  });

  // 7. 既存の /status に残る一覧ボタン
  fixtures.push({
    id: "auto-reply-list",
    title: "旧 /status のボタンからの案内",
    note: "自動応答チャンネルの確認先を表示",
    messages: packContainers([
      buildSuccessNoticeContainer(
        "自動応答チャンネルは `/config` の「チャンネル」ページで確認できます。",
        "設定パネル",
      ),
    ]),
  });

  // 9. チャット返信・ストリーミング中（Components V2 / Section の停止ボタン）
  // streamingUpdater.ts と同じく、バッジと STREAMING_LABEL の予算で分割してから構築する
  const streamingText =
    "これは生成途中の応答です。トークンが順次追記されていきます。現在モデルが考えている内容がここに表示され";
  const streamingChunks = splitTextIntoMessages(
    streamingText,
    measureTextBudget(badgeText(DEMO_MODEL)),
    measureTextBudget(STREAMING_LABEL),
  );
  fixtures.push({
    id: "chat-streaming",
    title: "チャット返信: ストリーミング中",
    note: "buildStreamingContainer: Model バッジ + 本文 + Section（生成中... と 🛑 停止ボタン）",
    messages: packContainers(
      streamingChunks.map((chunk, i) =>
        buildStreamingContainer({
          text: chunk,
          modelName: DEMO_MODEL,
          color: DEMO_COLOR,
          isFirst: i === 0,
          isLast: i === streamingChunks.length - 1,
          triggerMessageId: TRIGGER_MESSAGE_ID,
        }),
      ),
    ),
  });

  // 10. チャット返信・短い確定応答（単一メッセージ + 詳細フッター + 本文絵文字）
  const shortAnswer = [
    "承知しました ✅",
    "",
    "OpenRouter のモデルは `/model` で切り替えられます。",
    "無料枠で試すなら `:free` サフィックス付きのモデルがおすすめです 🎉",
  ].join("\n");
  fixtures.push({
    id: "chat-final-short",
    title: "チャット返信: 短い確定応答（詳細フッター + 絵文字）",
    note: "buildFinalContainer 単一メッセージ。本文絵文字の Twemoji 化を検証",
    messages: await buildFinalMessages(shortAnswer, {
      showDetails: true,
      model: DEMO_MODEL,
      provider: "DeepSeek",
      latency: 642,
      usage: { prompt_tokens: 32, completion_tokens: 58, total_tokens: 90, cost: 0.000004 },
    }),
  });

  fixtures.push({
    id: "chat-final-custom-emoji",
    title: "チャット返信のカスタム絵文字",
    note: "カスタム絵文字とアニメーション絵文字の静止画を本文に表示する。",
    messages: await buildFinalMessages(
      "ありがとうございます <:mmLol:216154654256398347> <a:b1nzy:392938283556143104>\nコードで書くと `:mmLol:`",
      { showDetails: false },
    ),
  });

  // 11. チャット返信・長文（複数メッセージへ分割 + ページ番号 + 詳細フッター）
  fixtures.push({
    id: "chat-final-long",
    title: "チャット返信: 長文（分割 + ページ番号 + 詳細フッター）",
    note: "splitTextIntoMessages + buildFinalContainer: ページング・コードブロック・末尾のみ詳細",
    messages: await buildFinalMessages(LONG_ANSWER, {
      showDetails: true,
      model: DEMO_MODEL,
      provider: "DeepSeek",
      latency: 1234,
      usage: {
        prompt_tokens: 48,
        completion_tokens: 812,
        total_tokens: 860,
        cost: 0.000123,
      },
    }),
  });

  const imageMetadata: FinalMetadata = {
    showDetails: true,
    model: DEMO_MODEL,
    provider: "DeepSeek",
    latency: 9_420,
    usage: { prompt_tokens: 210, completion_tokens: 64, total_tokens: 274, cost: 0.0204 },
    imageCount: 1,
    imageModel: "demo/image-model",
  };
  fixtures.push({
    id: "chat-final-image",
    title: "チャット返信: 生成した画像",
    note: "本文の下に MediaGallery、フッターに Images。画像は枠で代用する",
    messages: await buildFinalMessages("水彩画の柴犬を描きました。", imageMetadata, {
      artifacts: demoImages(1),
    }),
  });
  fixtures.push({
    id: "chat-final-image-only",
    title: "チャット返信: 画像だけの返答",
    note: "本文が空のときは「（応答なし）」を出さない",
    messages: await buildFinalMessages("", { showDetails: false }, { artifacts: demoImages(2) }),
  });
  fixtures.push({
    id: "chat-final-image-warning",
    title: "チャット返信: 一部の画像に失敗",
    note: "フッターの直前に警告",
    messages: await buildFinalMessages(
      "2 枚頼まれましたが、1 枚だけ描けました。",
      { ...imageMetadata, showDetails: false },
      { artifacts: demoImages(1), warnings: ["画像を 1 枚生成できませんでした"] },
    ),
  });
  const reasoned = await Promise.all(
    [
      "円順列なので 1 人を固定し、残り 4 人の並べ方を数える。\n\n4! = 24 になる。",
      "席を順に確かめる。".repeat(600),
    ].map((text) =>
      buildFinalMessages(
        "24 通りです。",
        { showDetails: false },
        { reasoning: { text, model: DEMO_MODEL } },
      ),
    ),
  );
  fixtures.push({
    id: "chat-final-reasoning",
    title: "チャット返信: 推論（閉じた状態）",
    note: "全文が入る推論と、途中で切って reasoning.md を付けた推論",
    messages: reasoned.flat(),
  });
  fixtures.push({
    id: "chat-final-reasoning-open",
    title: "チャット返信: 推論（開いた状態）",
    note: "chat-final-reasoning の折りたたみを開いたところ",
    messages: withOpenCollapsibles(reasoned.flat()),
  });
  fixtures.push({
    id: "chat-final-image-reasoning",
    title: "チャット返信: 推論の添付と画像",
    note: "切り詰めた推論の reasoning.md と画像が同じメッセージに載り、入りきらない画像は次のメッセージに続く",
    messages: await buildFinalMessages(
      "10 枚の画像です。",
      { showDetails: false },
      {
        artifacts: demoImages(10),
        reasoning: { text: "構図を順に考える。".repeat(600), model: DEMO_MODEL },
      },
    ),
  });

  const searched = await buildFinalMessages(
    "Bun 1.4 は 2026-08-20 に公開されました。",
    { showDetails: false },
    {
      searchLinks: [
        "- [Bun 1.4 | Bun Blog (bun.com)](<https://bun.com/blog/bun-v1.4>)",
        "- [Release Bun v1.4.0 oven-sh/bun (github.com)](<https://github.com/oven-sh/bun/releases/tag/bun-v1.4.0>)",
        "- [bun (www.npmjs.com)](<https://www.npmjs.com/package/bun>)",
      ],
    },
  );
  fixtures.push({
    id: "chat-final-search",
    title: "チャット返信: 検索結果のリンク（閉じた状態）",
    note: "回答の下に、件数だけを見せた折りたたみ",
    messages: searched,
  });
  fixtures.push({
    id: "chat-final-search-open",
    title: "チャット返信: 検索結果のリンク（開いた状態）",
    note: "chat-final-search の折りたたみを開いたところ",
    messages: withOpenCollapsibles(searched),
  });

  const mathMetadata: FinalMetadata = {
    showDetails: true,
    model: DEMO_MODEL,
    provider: "DeepSeek",
    latency: 5_120,
    usage: { prompt_tokens: 84, completion_tokens: 236, total_tokens: 320, cost: 0.000041 },
  };
  fixtures.push({
    id: "chat-final-math",
    title: "チャット返信: 数式",
    note: "別行立ての数式は本文の位置に画像、文中の数式はコード、描けない数式は TeX のコードブロック",
    messages: await buildFinalMessages(MATH_ANSWER, mathMetadata),
  });
  fixtures.push({
    id: "chat-final-math-only",
    title: "チャット返信: 数式だけの返答",
    note: "空の本文も「（応答なし）」も出さない",
    messages: await buildFinalMessages("$$e^{i\\pi} + 1 = 0$$", mathMetadata),
  });
  fixtures.push({
    id: "chat-final-math-image",
    title: "チャット返信: 数式と生成した画像",
    note: "数式は本文の位置、生成した画像は本文の下",
    messages: await buildFinalMessages(
      "円の面積です。\n$$S = \\pi r^2$$\n図も描きました。",
      { ...mathMetadata, imageCount: 1, imageModel: "demo/image-model" },
      { artifacts: demoImages(1) },
    ),
  });

  const shellSuccess = shellRun(
    ['python3 -c "print(sum(1 for n in range(2, 101) if all(n % d for d in range(2, n))))"'],
    [{ stdout: "25\n", stderr: "", outcome: { type: "exit", exit_code: 0 } }],
  );
  const shellDone = describeServerToolOutcome({ kind: "shell", commands: 1, failed: 0 });
  fixtures.push({
    id: "shell-running",
    title: "コード実行: 実行中",
    note: "停止ボタンの横に、実行ごとの進捗を直近 3 件まで出す",
    messages: packContainers([shellProgress([shellDone, SHELL_RUNNING])]),
  });
  fixtures.push({
    id: "shell-aborted",
    title: "コード実行: 中断",
    note: "完了しないままターンが終わった実行",
    messages: packContainers([
      shellProgress([shellDone, describeServerToolOutcome({ kind: "aborted" })]),
    ]),
  });
  fixtures.push({
    id: "shell-success",
    title: "コード実行: 成功",
    note: "緑の Container に、見出しだけを見せた折りたたみ",
    messages: packContainers([buildShellRunContainer(shellSuccess, 1).container]),
  });
  fixtures.push({
    id: "shell-failure",
    title: "コード実行: 失敗",
    note: "赤の Container で、最初から開いている。コマンドごとの終了コードと、出力に含まれるコードブロックの区切り",
    messages: packContainers([
      buildShellRunContainer(
        shellRun(
          ["cat README.md", "python3 analyze.py", "mkdir -p out"],
          [
            {
              stdout: "使い方\n```\npython3 analyze.py\n```\n@everyone",
              stderr: "",
              outcome: { type: "exit", exit_code: 0 },
            },
            {
              stdout: "",
              stderr:
                "Traceback (most recent call last):\n  File \"analyze.py\", line 3, in <module>\nModuleNotFoundError: No module named 'polars'",
              outcome: { type: "exit", exit_code: 1 },
            },
            { stdout: "", stderr: "", outcome: { type: "exit", exit_code: 0 } },
          ],
        ),
        1,
      ).container,
      buildShellRunContainer(
        {
          type: "openrouter:shell",
          status: "failed",
          action: { commands: ["python3 retry.py"] },
          error: "Container limit reached",
        },
        2,
      ).container,
    ]),
  });
  fixtures.push({
    id: "shell-timeout",
    title: "コード実行: タイムアウト",
    note: "オレンジの Container で、最初から開いている",
    messages: packContainers([
      buildShellRunContainer(
        shellRun(
          ["python3 simulate.py --steps 1000000"],
          [{ stdout: "step 1\nstep 2", stderr: "", outcome: { type: "timeout" } }],
        ),
        1,
      ).container,
    ]),
  });
  const longRun = buildShellRunContainer(
    shellRun(
      ["python3 plot.py && cat out/data.csv"],
      [
        {
          stdout: Array.from({ length: 900 }, (_, i) => `${i},${i * i}`).join("\n"),
          stderr: "",
          outcome: { type: "exit", exit_code: 0 },
        },
      ],
    ),
    1,
  );
  fixtures.push({
    id: "shell-success-open",
    title: "コード実行: 成功（開いた状態）",
    note: "全文が入る実行と、途中を省いた実行の折りたたみを開いたところ",
    messages: withOpenCollapsibles(
      packContainers([buildShellRunContainer(shellSuccess, 1).container, longRun.container]),
    ),
  });
  const shellFile = (kind: ResponseArtifact["kind"], filename: string): ResponseArtifact => ({
    kind,
    bytes: new Uint8Array(1),
    filename,
  });
  fixtures.push({
    id: "shell-attachments",
    title: "コード実行: 添付あり",
    note: "省いた出力の全文、画像、その他のファイル、表示しなかったファイルの警告",
    messages: packContainers([
      longRun.container,
      ...buildAttachmentMessages(
        [
          shellFile("file", "shell-output.txt"),
          shellFile("image", "plot.png"),
          shellFile("file", "data.csv"),
        ],
        [
          "`out/broken.csv` の取得に失敗しました",
          "`out/empty.txt` は空のファイルです",
          "件数や大きさの上限を超えるファイル 2 件は表示していません",
        ],
      ).map(({ container }) => container),
    ]),
  });

  // 12. チャット返信・停止（🛑 Stopped フッター、停止ボタンなし）
  const stoppedText =
    "ここまで受信したところでユーザーが停止ボタンを押しました。部分テキストはそのまま残ります。";
  const stoppedElapsedSeconds = 3.4;
  const stoppedChunks = splitTextIntoMessages(
    stoppedText,
    measureTextBudget(badgeText(DEMO_MODEL)),
    measureTextBudget(buildStoppedFooterText(stoppedElapsedSeconds, stoppedText.length)),
  );
  fixtures.push({
    id: "chat-stopped",
    title: "チャット返信: 停止",
    note: "buildStoppedContainer: 経過秒数と受信済み文字数のフッター",
    messages: packContainers(
      stoppedChunks.map((chunk, i) =>
        buildStoppedContainer({
          text: chunk,
          modelName: DEMO_MODEL,
          color: DEMO_COLOR,
          isFirst: i === 0,
          isLast: i === stoppedChunks.length - 1,
          elapsedSeconds: stoppedElapsedSeconds,
          receivedChars: stoppedText.length,
          regenerateMessageId: TRIGGER_MESSAGE_ID,
        }),
      ),
    ),
  });

  const restartStoppedText =
    "ここまで受信したところで bot が再起動しました。部分テキストはそのまま残ります。";
  fixtures.push({
    id: "chat-stopped-restart",
    title: "チャット返信: 再起動による停止",
    note: "buildStoppedContainer: 再起動による停止のフッター",
    messages: packContainers([
      buildStoppedContainer({
        text: restartStoppedText,
        modelName: DEMO_MODEL,
        color: DEMO_COLOR,
        isFirst: true,
        isLast: true,
        elapsedSeconds: stoppedElapsedSeconds,
        receivedChars: restartStoppedText.length,
        reason: "shutdown",
        regenerateMessageId: TRIGGER_MESSAGE_ID,
      }),
    ]),
  });

  // 13. チャット返信・エラー（accent RED + 見出し付き TextDisplay）
  fixtures.push({
    id: "chat-error",
    title: "チャット返信: エラー Container",
    note: "buildErrorContainer: accent RED・`## ⚠️ エラー` 見出し + 本文",
    messages: packContainers([
      buildErrorContainer(
        "OpenRouter API がタイムアウトしました。しばらくしてから再試行してください。\n\nエラーID: `a1b2c3d4`",
      ),
    ]),
  });

  return fixtures;
}
