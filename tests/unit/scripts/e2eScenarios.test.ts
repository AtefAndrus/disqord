import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComponentType, PermissionFlagsBits } from "discord.js";
import { cronPreconditions, isProposalCard, type ScenarioEnv } from "../../../scripts/e2e/cron";
import { VIDEO_NUMBER } from "../../../scripts/e2e/fixtures";
import { checkInput, type InputObservation } from "../../../scripts/e2e/input";
import {
  CODE_ANSWER,
  costOf,
  type DiscordMessage,
  IMAGE_TOKEN,
  isApart,
  isFinished,
  isShellResult,
  isStreaming,
  LONG_NUMBER_COUNT,
  LONG_NUMBERS_PER_LINE,
  modelOf,
  SCENARIOS,
  type ScenarioPost,
  shellResultProblems,
  snapshotKey,
  toReply,
  waitForSearchIndex,
} from "../../../scripts/e2e/scenarios";
import { sendScenario } from "../../../scripts/e2e/send";
import {
  buildAttachmentMessages,
  buildShellRunContainer,
} from "../../../src/bot/shellResultPublisher";
import { applyMigrations } from "../../../src/db/schema";
import { WINDOW_RAW_MESSAGE_LIMIT } from "../../../src/services/conversationWindow";
import { EmbedColors } from "../../../src/types/embed";
import {
  buildErrorContainer,
  buildFinalContainer,
  buildStoppedContainer,
  buildStreamingContainer,
  REASONING_COMPONENT_ID,
} from "../../../src/utils/chatContainerBuilder";

const USAGE = "Tokens: 1+2=3 | Cost: $0.000001 | Model: vendor/model-x | Time: 0.0s | Provider: P";
const IMAGE_ONLY_USAGE = "Cost: $0.020000 | Model: vendor/model-x | Time: 9.4s | Images: 1";
const STOPPED = "🛑 Stopped | 4.9s | 360字";
const LATE_NOTE = "Bot の停止中に届いた発言への返答";
const RESTART_STOPPED = "🛑 Stopped by restart | 4.9s | 360字";

/** A page shaped the way the renderer shapes it: texts, then Separator + footer when there is one. */
function page(
  id: string,
  body: string[],
  footer?: string,
  extra: Partial<DiscordMessage> = {},
): DiscordMessage {
  const components: unknown[] = body.map((content) => ({ type: 10, content }));
  if (footer !== undefined)
    components.push({ type: 14, divider: false }, { type: 10, content: footer });
  return {
    id,
    content: "",
    author: { id: "bot", username: "bot" },
    components: [{ type: 17, accent_color: 0x123456, components }],
    ...extra,
  };
}

function streamingPage(id: string, body: string): DiscordMessage {
  return {
    ...page(id, [body]),
    components: [
      {
        type: 17,
        components: [
          { type: 10, content: body },
          {
            type: 9,
            components: [{ type: 10, content: "生成中..." }],
            accessory: { type: 2, label: "停止", custom_id: "stop_response_123" },
          },
        ],
      },
    ],
  };
}

const env: ScenarioEnv = { databasePath: ":memory:", testerBotId: "tester" };

test("cron e2e recognises approval cards with the shown search value", () => {
  expect(isProposalCard({ components: [{ custom_id: "cron:proposal:approve:17:1" }] })).toBe(true);
  expect(isProposalCard({ components: [{ custom_id: "cron:proposal:approve:17:0" }] })).toBe(true);
  expect(isProposalCard({ components: [{ custom_id: "cron:proposal:approve:17" }] })).toBe(false);
});

function check(name: string, messages: DiscordMessage[]): string[] {
  const scenario = SCENARIOS.find((s) => s.name === name);
  if (!scenario) throw new Error(`no scenario ${name}`);
  return scenario.check(toReply(messages));
}

test("the two recordings are told apart, so opening the other scenario's fails", () => {
  const footer = `${USAGE} | Audio: 15s`;
  const price =
    "3,500円のものを2割引きで買うといくらですか。12月24日は営業していますか。\n合計: 3,080円";
  const dinner =
    "明日の飲み会は7時半から、駅前の店で合っていますか。傘を持っていくほうがいいですか。";
  expect(check("audio", [page("1", [price], footer)])).toEqual([]);
  expect(check("voice-history", [page("1", [dinner], footer)])).toEqual([]);
  expect(check("audio", [page("1", [dinner], footer)])).not.toEqual([]);
  expect(check("voice-history", [page("1", [price], footer)])).not.toEqual([]);
  expect(check("voice-history", [page("1", [dinner], USAGE)])).not.toEqual([]);
  expect(check("audio", [page("1", [price.replace("3,080", "13,080")], footer)])).toHaveLength(1);
  expect(check("voice-history", [page("1", [dinner.replace("7時", "17時")], footer)])).toHaveLength(
    1,
  );
  expect(check("audio", [page("1", [price], `${USAGE} | Audio: 26s`)])).toHaveLength(1);
});

test("the video scenario keeps its number out of the prompt and requires it in the reply", () => {
  const scenario = SCENARIOS.find((item) => item.name === "video");
  expect(scenario?.manual).toBe(true);
  expect(scenario?.prompt).not.toContain(VIDEO_NUMBER);
  expect(scenario?.files?.map(({ data }) => data.byteLength <= 20_000)).toEqual([true]);
  expect(check("video", [page("1", [`数字: ${VIDEO_NUMBER}`], USAGE)])).toEqual([]);
  expect(check("video", [page("1", ["数字: 123456"], USAGE)])).toHaveLength(1);
});

test("discord-tools cleanup removes its event with the bot token and removes thread and pin after a failed verification", async () => {
  const scenario = SCENARIOS.find((item) => item.name === "discord-tools");
  if (!scenario?.cleanup) throw new Error("discord-tools cleanup missing");
  const eventName = /名前『([^』]+)』/u.exec(scenario.prompt)?.[1];
  expect(eventName).toBeDefined();
  const request = mock(async (path: string, init?: RequestInit) => {
    if (path === "/channels/channel") return Response.json({ guild_id: "guild" });
    if (path === "/guilds/guild/scheduled-events")
      return Response.json([
        { id: "event", name: eventName },
        { id: "other", name: "Unrelated" },
      ]);
    if (!init) return Response.json({ thread: { id: "thread" }, pinned: true });
    if (path === "/channels/thread") return new Response(null, { status: 403 });
    return new Response(null, { status: 204 });
  });
  expect(
    await scenario.cleanup("trigger", "channel", request, { ...env, botToken: "bot-token" }, 0),
  ).toEqual(["cannot delete thread: HTTP 403"]);
  expect(request).toHaveBeenCalledWith("/channels/thread", { method: "DELETE" });
  expect(request).toHaveBeenCalledWith("/channels/channel/pins/trigger", { method: "DELETE" });
  expect(request).toHaveBeenCalledWith("/guilds/guild/scheduled-events", {
    headers: { Authorization: "Bot bot-token" },
  });
  expect(request).toHaveBeenCalledWith("/guilds/guild/scheduled-events/event", {
    method: "DELETE",
    headers: { Authorization: "Bot bot-token" },
  });
  expect(request.mock.calls.some(([path]) => path.endsWith("/other"))).toBe(false);
});

test("discord-tools verifies the external event through REST", async () => {
  const scenario = SCENARIOS.find((item) => item.name === "discord-tools");
  if (!scenario?.verify) throw new Error("discord-tools verification missing");
  const event = {
    id: "event",
    name: /名前『([^』]+)』/u.exec(scenario.prompt)?.[1],
    creator_id: "bot",
    entity_type: 3,
    privacy_level: 2,
    entity_metadata: { location: "e2e location" },
    scheduled_start_time: /開始 ([^、]+)、/u.exec(scenario.prompt)?.[1],
    scheduled_end_time: /終了 ([^、]+)、/u.exec(scenario.prompt)?.[1],
  };
  let events = [event];
  const request = mock(async (path: string) => {
    if (path === "/channels/channel/messages/trigger")
      return Response.json({ reactions: [{ emoji: { name: "👍" } }], thread: { id: "thread" } });
    if (path === "/channels/channel/pins") return Response.json([{ id: "trigger" }]);
    if (path === "/channels/channel/messages?limit=50")
      return Response.json([
        {
          author: { id: "bot" },
          message_reference: { message_id: "trigger" },
          poll: {
            question: { text: "賛成ですか？" },
            answers: [{ poll_media: { text: "はい" } }, { poll_media: { text: "いいえ" } }],
          },
        },
      ]);
    if (path === "/channels/channel") return Response.json({ guild_id: "guild" });
    if (path === "/guilds/guild/scheduled-events") return Response.json(events);
    return Response.json({});
  });
  expect(await scenario.verify("trigger", "channel", request, "bot", env)).toEqual([]);
  expect(request).toHaveBeenCalledWith("/guilds/guild/scheduled-events");
  events = [];
  expect(await scenario.verify("trigger", "channel", request, "bot", env)).toContain(
    "exactly one external event was not found",
  );
  events = [event, event];
  expect(await scenario.verify("trigger", "channel", request, "bot", env)).toContain(
    "exactly one external event was not found",
  );
  events = [{ ...event, entity_type: 2 }];
  expect(await scenario.verify("trigger", "channel", request, "bot", env)).toContain(
    "the scheduled event does not match the requested external event",
  );
});

test("discord-tools cleanup deletes an event even without a trigger", async () => {
  const scenario = SCENARIOS.find((item) => item.name === "discord-tools");
  if (!scenario?.cleanup) throw new Error("discord-tools cleanup missing");
  const eventName = /名前『([^』]+)』/u.exec(scenario.prompt)?.[1];
  const request = mock(async (path: string) => {
    if (path === "/channels/channel") return Response.json({ guild_id: "guild" });
    if (path === "/guilds/guild/scheduled-events")
      return Response.json([{ id: "event", name: eventName }]);
    return new Response(null, { status: 204 });
  });
  expect(
    await scenario.cleanup(undefined, "channel", request, { ...env, botToken: "bot-token" }, 0),
  ).toEqual([]);
  expect(request).toHaveBeenCalledWith("/guilds/guild/scheduled-events/event", {
    method: "DELETE",
    headers: { Authorization: "Bot bot-token" },
  });
});

describe("cron scenario preconditions", () => {
  function setup(
    cronEnabled: number,
    adminRoleId: string | null,
  ): { dir: string; env: ScenarioEnv } {
    const dir = mkdtempSync(join(tmpdir(), "disqord-e2e-"));
    const databasePath = join(dir, "bot.db");
    const db = new Database(databasePath);
    // The scenario code opens the database by path, so these tests cannot use
    // :memory:. Each commit to a file fsyncs, and on a slow disk (WSL) the
    // migrations alone took seconds and pushed tests past the 5s timeout. A
    // throwaway file needs no durability.
    db.run("PRAGMA synchronous = OFF");
    applyMigrations(db);
    db.query(
      "INSERT INTO guild_settings (guild_id, default_model, cron_enabled, admin_role_id) VALUES ('guild', 'm', ?, ?)",
    ).run(cronEnabled, adminRoleId);
    db.close();
    return { dir, env: { databasePath, testerBotId: "tester" } };
  }
  function discord(testerRoles: string[], rolePermissions: Record<string, bigint>) {
    return mock(async (path: string) => {
      if (path === "/channels/channel") return Response.json({ guild_id: "guild" });
      if (path === "/guilds/guild/members/tester") return Response.json({ roles: testerRoles });
      if (path === "/guilds/guild/roles")
        return Response.json(
          Object.entries(rolePermissions).map(([id, bits]) => ({ id, permissions: String(bits) })),
        );
      return new Response(null, { status: 404 });
    });
  }

  test("passes with the setting on and a tester holding the admin role", async () => {
    const { dir, env } = setup(1, "admin");
    try {
      expect(
        await cronPreconditions("channel", discord(["admin"], { guild: 0n, admin: 0n }), env),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("reports the setting and a tester without ManageGuild or the admin role", async () => {
    const { dir, env } = setup(0, null);
    try {
      const problems = await cronPreconditions(
        "channel",
        discord(["member"], { guild: 0n, member: PermissionFlagsBits.SendMessages }),
        env,
      );
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain("定期実行 is off");
      expect(problems[1]).toContain("cannot propose");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("cleanup removes the tester's rows in the channel created since the start, without a trigger", async () => {
    const { dir, env } = setup(1, null);
    try {
      const db = new Database(env.databasePath);
      db.run("PRAGMA synchronous = OFF");
      const job = (user: string, channel: string, createdAt: number): void => {
        db.query(`INSERT INTO cron_jobs
          (guild_id,channel_id,user_id,name,prompt,kind,expr,status,next_run_at,created_at,updated_at)
          VALUES ('guild',?,?,'e2e-x','p','once','2026-10-01T00:00:00.000Z','active',1,?,?)`).run(
          channel,
          user,
          createdAt,
          createdAt,
        );
        db.query(`INSERT INTO cron_proposals
          (guild_id,channel_id,user_id,name,prompt,kind,expr,silent,expires_at,created_at)
          VALUES ('guild',?,?,'n','p','interval','1800000',0,9999999999999,?)`).run(
          channel,
          user,
          createdAt,
        );
      };
      job("tester", "channel", 2_000);
      job("tester", "channel", 500);
      job("tester", "other", 2_000);
      job("someone", "channel", 2_000);
      db.close();
      const scenario = SCENARIOS.find((item) => item.name === "cron");
      if (!scenario?.cleanup) throw new Error("cron cleanup missing");
      expect(await scenario.cleanup(undefined, "channel", mock(), env, 1_000)).toEqual([]);
      const check = new Database(env.databasePath, { readonly: true });
      try {
        for (const table of ["cron_jobs", "cron_proposals"]) {
          const rows = check
            .query<{ user: string; channel: string; createdAt: number }, []>(
              `SELECT user_id AS user, channel_id AS channel, created_at AS createdAt FROM ${table} ORDER BY id`,
            )
            .all();
          expect(rows).toEqual([
            { user: "tester", channel: "channel", createdAt: 500 },
            { user: "tester", channel: "other", createdAt: 2_000 },
            { user: "someone", channel: "channel", createdAt: 2_000 },
          ]);
        }
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("accepts ManageGuild from a role", async () => {
    const { dir, env } = setup(1, null);
    try {
      expect(
        await cronPreconditions(
          "channel",
          discord(["mod"], { guild: 0n, mod: PermissionFlagsBits.ManageGuild }),
          env,
        ),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("e2e scenarios: レンダラの実出力との整合", () => {
  // フィクスチャの形が実装とずれると以下の判定テスト全体が無意味になるので、実際の builder の出力で確かめる。
  const base = { color: 0x123456, isFirst: true, isLast: true, modelName: "Model X" };

  function rendered(container: { toJSON: () => unknown }): DiscordMessage {
    return {
      id: "1",
      content: "",
      author: { id: "bot", username: "bot" },
      components: [container.toJSON()],
    };
  }

  test("final / stopped / error / streaming の各 container を正しく読み分ける", () => {
    const final = toReply([
      rendered(
        buildFinalContainer({
          ...base,
          text: "答え",
          metadata: {
            showDetails: true,
            model: "vendor/model-x",
            provider: "P",
            latency: 10,
            usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
          },
        }),
      ),
    ]);
    expect(isFinished(final)).toBe(true);
    expect(final.footers).toHaveLength(1);
    expect(final.body).toContain("答え");
    expect(final.body).not.toContain("Tokens:");
    expect(modelOf(final)).toBe("vendor/model-x");

    const stopped = toReply([
      rendered(
        buildStoppedContainer({
          ...base,
          text: "途中",
          elapsedSeconds: 4.9,
          receivedChars: 360,
        }),
      ),
    ]);
    expect(isFinished(stopped)).toBe(true);
    expect(check("stop", stopped.messages)).toEqual([]);

    const error = toReply([rendered(buildErrorContainer("失敗しました"))]);
    expect(error.isError).toBe(true);
    expect(isFinished(error)).toBe(true);

    const streaming = toReply([
      rendered(
        buildStreamingContainer({
          ...base,
          text: "書いている途中",
          triggerMessageId: "123",
        }),
      ),
    ]);
    expect(isStreaming(streaming)).toBe(true);
    expect(isFinished(streaming)).toBe(false);
  });
});

describe("e2e scenarios: 完了判定", () => {
  test("本文が footer・停止表示・エラー見出し・生成中ラベルを引用していても、構造が伴わなければ完了と見なさない", () => {
    // 次ページの送信が遅れている間の 1 ページ目: 停止ボタンは消えているが footer の component は無い
    const quoting = toReply([page("1", [`${USAGE}\n${STOPPED}\n## ⚠️ エラー\n生成中...`])]);
    expect(isStreaming(quoting)).toBe(false);
    expect(isFinished(quoting)).toBe(false);
    expect(quoting.isError).toBe(false);
  });

  test("赤い container でも、本文ページ（複数メッセージや複数 component）はエラー表示と見なさない", () => {
    const red = page("1", ["## ⚠️ と始まる本文", "続き"]);
    (red.components?.[0] as Record<string, unknown>).accent_color = EmbedColors.RED;
    expect(toReply([red]).isError).toBe(false);
  });

  test("途中まで出力したあとのエラー（部分ページ + 末尾のエラー container）は完了と見なす", () => {
    const errorPage: DiscordMessage = {
      id: "2",
      content: "",
      author: { id: "bot", username: "bot" },
      components: [buildErrorContainer("ストリームが途切れました").toJSON()],
    };
    const reply = toReply([page("1", ["途中までの本文"]), errorPage]);
    expect(reply.isError).toBe(true);
    expect(isFinished(reply)).toBe(true);
  });

  test("最終ページに usage footer があっても、停止ボタンの残るページがあれば完了と見なさない", () => {
    const reply = toReply([streamingPage("1", "1 ページ目"), page("2", ["2 ページ目"], USAGE)]);
    expect(isStreaming(reply)).toBe(true);
    expect(isFinished(reply)).toBe(false);
  });

  test("停止ボタンが残っているページが 1 つでもあれば完了と見なさない", () => {
    expect(isFinished(toReply([page("1", ["1 ページ目"]), streamingPage("2", "2 ページ目")]))).toBe(
      false,
    );
    expect(isFinished(toReply([]))).toBe(false);
  });

  test("最終ページの footer が usage か停止表示なら完了と見なす", () => {
    expect(isFinished(toReply([page("1", ["本文"], USAGE)]))).toBe(true);
    expect(isFinished(toReply([page("1", ["本文"], STOPPED)]))).toBe(true);
    // 会話の使用量が無く、画像の費用だけがある返答
    expect(isFinished(toReply([page("1", [], IMAGE_ONLY_USAGE)]))).toBe(true);
    expect(isFinished(toReply([page("1", [], `ページ 2/2 | ${IMAGE_ONLY_USAGE}`)]))).toBe(true);
    // ページ番号だけの footer（非最終ページ）は完了の根拠にならない
    expect(isFinished(toReply([page("1", ["本文"], "ページ 1/2")]))).toBe(false);
  });

  test("snapshotKey はメッセージの追加と編集で変わる", () => {
    const first = toReply([page("1", ["a"])]);
    const edited = toReply([
      page("1", ["a"], undefined, { edited_timestamp: "2026-09-20T00:00:01Z" }),
    ]);
    const added = toReply([page("1", ["a"]), page("2", ["b"])]);
    expect(snapshotKey(edited)).not.toBe(snapshotKey(first));
    expect(snapshotKey(added)).not.toBe(snapshotKey(first));
    expect(snapshotKey(toReply([page("1", ["a"])]))).toBe(snapshotKey(first));
  });
});

describe("e2e scenarios: check", () => {
  test("separator: divider 付きの Separator があり、本文に --- が残っていないときだけ通る", () => {
    const withBreak = (divider: boolean, body = ["前半", "後半"]): DiscordMessage => {
      const base = page("1", [], USAGE);
      const [container] = (base.components ?? []) as { components: unknown[] }[];
      return {
        ...base,
        components: [
          {
            ...(container as object),
            components: [
              { type: 10, content: body[0] },
              { type: 14, divider },
              { type: 10, content: body[1] },
              ...(container?.components ?? []),
            ],
          },
        ],
      };
    };
    expect(check("separator", [withBreak(true)])).toEqual([]);
    expect(toReply([withBreak(true)]).body).toBe("前半\n---\n後半");
    expect(check("separator", [withBreak(false)])).not.toEqual([]);
    expect(check("separator", [page("1", ["前半\n---\n後半"], USAGE)])).not.toEqual([]);
  });

  test("image: 画像に描いた数字を答えたときだけ通る", () => {
    expect(check("image", [page("1", ["An image is required."], USAGE)])).not.toEqual([]);
    const wrong = IMAGE_TOKEN === "111111" ? "222222" : "111111";
    expect(check("image", [page("1", [`数字: ${wrong}`], USAGE)])).not.toEqual([]);
    expect(check("image", [page("1", [`数字: ${IMAGE_TOKEN}`], USAGE)])).toEqual([]);
  });

  test("search: footer に検索回数、本文に検索結果のリンクと「公開日: 2026-08-20」の行があるときだけ通る", () => {
    const searched = `${USAGE} | Searches: 1`;
    const links = "-# 検索結果\n- [Bun 1.4 (bun.com)](<https://bun.com/blog/bun-v1.4>)";
    const body = (answer: string): string[] => [`${answer}\n\n${links}`];
    expect(check("search", [page("1", body("公開日: 2026-08-20"), searched)])).toEqual([]);
    // 検索エンジン名つきのフッター（実際の表示）
    expect(
      check("search", [
        page("1", body("公開日: 2026-08-20"), `${USAGE} | Searches: 3 (perplexity) | TPS: 1.00`),
      ]),
    ).toEqual([]);
    // 太字や全角コロンで書かれても同じ行として読む
    expect(check("search", [page("1", body("**公開日：2026-08-20**"), searched)])).toEqual([]);
    // 検索していない、または本文だけが検索回数を名乗っている
    expect(check("search", [page("1", body("公開日: 2026-08-20"), USAGE)])).not.toEqual([]);
    expect(
      check("search", [page("1", body("公開日: 2026-08-20\nSearches: 1"), USAGE)]),
    ).not.toEqual([]);
    // 検索は要求されたが結果が返らなかった（リンクが無い）
    expect(check("search", [page("1", ["公開日: 2026-08-20"], searched)])).not.toEqual([]);
    // 日付違いと、指定の形になっていない回答
    expect(check("search", [page("1", body("公開日: 2026-08-21"), searched)])).not.toEqual([]);
    expect(check("search", [page("1", body("2026年8月20日です。"), searched)])).not.toEqual([]);
  });

  test("reasoning: モデル名の直後に spoiler の推論があるときだけ通り、本文には数えない", () => {
    const withReasoning = (
      reasoning: Record<string, unknown>,
      at = 1,
      extra: unknown[] = [],
    ): DiscordMessage => {
      const base = page("1", ["**Model:** m", "答え"], USAGE);
      const [container] = (base.components ?? []) as { components: unknown[] }[];
      const children = [...(container?.components ?? [])];
      children.splice(at, 0, { type: 10, ...reasoning }, ...extra);
      return { ...base, components: [{ ...(container as object), components: children }] };
    };
    const ok = { id: REASONING_COMPONENT_ID, content: "-# 推論\n||考えた||" };
    expect(check("reasoning", [withReasoning(ok)])).toEqual([]);
    expect(toReply([withReasoning(ok)]).body).not.toContain("考えた");
    expect(check("reasoning", [withReasoning(ok, 2)])).not.toEqual([]);
    expect(
      check("reasoning", [
        withReasoning({ id: REASONING_COMPONENT_ID, content: "-# 推論\n考えた" }),
      ]),
    ).not.toEqual([]);
    const cut = {
      id: REASONING_COMPONENT_ID,
      content: "-# 推論\n||考…||\n-# 全文は reasoning.md にあります。",
    };
    expect(check("reasoning", [withReasoning(cut)])).not.toEqual([]);
    expect(check("reasoning", [withReasoning(cut, 1, [{ type: 13 }])])).toEqual([]);
    expect(
      check("reasoning", [withReasoning({ id: 7, content: "-# 推論\n||考えた||" })]),
    ).not.toEqual([]);
  });

  test("stop: 本文が停止表示を丸ごと引用していても通らず、footer の component を要求する", () => {
    expect(check("stop", [page("1", [`川の話。${STOPPED}`], USAGE)])).not.toEqual([]);
    expect(check("stop", [page("1", ["ナイル川は"], STOPPED)])).toEqual([]);
    expect(check("stop", [page("1", ["ナイル川は"], RESTART_STOPPED)])).not.toEqual([]);
  });

  test("shutdown: restart footer is terminal and required on the last page", () => {
    const messages = [page("1", ["ナイル川は"], RESTART_STOPPED)];
    expect(isFinished(toReply(messages))).toBe(true);
    expect(check("shutdown", messages)).toEqual([]);
    expect(check("shutdown", [page("1", ["ナイル川は"], STOPPED)])).not.toEqual([]);
    expect(check("shutdown", [page("1", [RESTART_STOPPED], USAGE)])).not.toEqual([]);
    expect(isFinished(toReply([page("1", [RESTART_STOPPED])]))).toBe(false);
    const scenario = SCENARIOS.find((item) => item.name === "shutdown");
    expect(scenario?.manual).toBe(true);
    expect(scenario?.stopBotWhileStreaming).toBe(true);
  });

  test("missed-mention: runs only when named, and needs the usage footer", () => {
    const scenario = SCENARIOS.find((item) => item.name === "missed-mention");
    expect(scenario?.manual).toBe(true);
    expect(scenario?.postBeforeStart).toBe(true);
    expect(scenario?.timeoutMs).toBeUndefined();
    expect(check("missed-mention", [page("1", ["了解"], `${LATE_NOTE} | ${USAGE}`)])).toEqual([]);
    expect(check("missed-mention", [page("1", ["了解"], LATE_NOTE)])).not.toEqual([]);
  });

  test("missed-mention: the reply to the mention has to carry the note itself", async () => {
    const scenario = SCENARIOS.find((item) => item.name === "missed-mention");
    const noted = `${LATE_NOTE} | ${USAGE}`;
    const replyTo = (reference: string | undefined, sent: DiscordMessage): DiscordMessage =>
      Object.assign(sent, { message_reference: { message_id: reference } });
    const verify = async (...newestFirst: DiscordMessage[]): Promise<string[] | undefined> =>
      scenario?.verify?.("trigger", "channel", async () => Response.json(newestFirst), "bot", {
        databasePath: ":memory:",
        testerBotId: "tester",
      });
    const answer = replyTo("trigger", page("3", ["了解"], noted));
    const toAnother = replyTo("other", page("4", ["了解"], noted));
    expect(await verify(answer)).toEqual([]);
    expect(await verify(toAnother, answer)).toEqual([]);
    expect(await verify(toAnother)).not.toEqual([]);
    expect(await verify(toAnother, replyTo("trigger", page("3", ["エラー"])))).not.toEqual([]);
    expect(await verify(replyTo("trigger", page("3", ["了解"], USAGE)))).not.toEqual([]);
    expect(await verify(replyTo("trigger", page("3", [LATE_NOTE], USAGE)))).not.toEqual([]);
    expect(await verify(replyTo(undefined, page("3", ["了解"], noted)))).not.toEqual([]);
  });

  test("long: 最終ページの footer が n/n で、メッセージ数と一致しなければ通らない", () => {
    const code = '```python\nprint("hello")\n```';
    const all = Array.from({ length: LONG_NUMBER_COUNT }, (_, i) => i + 1);
    const lines = (numbers: number[]): string => {
      const rows: string[] = [];
      for (let i = 0; i < numbers.length; i += LONG_NUMBERS_PER_LINE) {
        rows.push(numbers.slice(i, i + LONG_NUMBERS_PER_LINE).join(" "));
      }
      return rows.join("\n");
    };
    // 本文は通る内容にして、footer だけで落ちることを確かめる
    const pages = (footers: string[]): DiscordMessage[] =>
      footers.map((footer, i) =>
        page(String(i + 1), i === 0 ? [lines(all), code] : ["本文"], footer),
      );
    const numbered = (numbers: number[]): DiscordMessage[] => {
      const half = Math.floor(numbers.length / 2);
      return [
        page("1", [lines(numbers.slice(0, half)), code], "ページ 1/2"),
        page("2", [lines(numbers.slice(half))], `ページ 2/2 | ${USAGE}`),
      ];
    };
    expect(check("long", numbered(all))).toEqual([]);
    expect(check("long", pages(["ページ 1/3", "ページ 2/3", `ページ 3/3 | ${USAGE}`]))).toEqual([]);
    // ページの境目で 1 つ欠けた・重複した・途中で打ち切った
    expect(check("long", numbered(all.filter((n) => n !== LONG_NUMBER_COUNT / 2)))).not.toEqual([]);
    expect(check("long", numbered([...all, LONG_NUMBER_COUNT]))).not.toEqual([]);
    expect(check("long", numbered(all.slice(0, 800)))).not.toEqual([]);
    // メッセージ数と usage は揃っているが、最後のページ番号が n/n でない
    expect(check("long", pages(["ページ 1/3", "ページ 2/3", `ページ 2/3 | ${USAGE}`]))).not.toEqual(
      [],
    );
    // footer の総数とメッセージ数が食い違う（他の返信が混入した）
    expect(check("long", pages(["ページ 1/2", "別の返信", `ページ 2/2 | ${USAGE}`]))).not.toEqual(
      [],
    );
    // 分割されていない
    expect(check("long", [page("1", ["本文"], USAGE)])).not.toEqual([]);
  });

  test("答えの語が footer にしか無い場合や、usage footer が無い場合は通らない", () => {
    expect(check("pdf", [page("1", ["わかりません"], `PINEAPPLE | ${USAGE}`)])).not.toEqual([]);
    expect(check("pdf", [page("1", ["PINEAPPLE"])])).not.toEqual([]);
    expect(check("chat", [page("1", ["接続確認OK"])])).not.toEqual([]);
    expect(check("pdf", [page("1", ["PINEAPPLE"], USAGE)])).toEqual([]);
  });
});

describe("regenerate button", () => {
  afterEach(() => {
    mock.restore();
  });

  function finalPage(
    id: string,
    regenerateMessageId?: string,
    { text = "接続確認OK", showDetails = true } = {},
  ): DiscordMessage {
    return {
      ...page(id, []),
      components: [
        buildFinalContainer({
          color: 0x123456,
          isFirst: true,
          isLast: true,
          modelName: "Model X",
          text,
          metadata: {
            showDetails,
            provider: "P",
            usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
          },
          regenerateMessageId,
        }).toJSON(),
      ],
    };
  }

  test("chat needs the button, and tweet needs it gone from an otherwise unchanged chat reply", async () => {
    expect(check("chat", [finalPage("chat-page")])).toEqual([
      "the last page has no regenerate button",
    ]);
    expect(check("chat", [finalPage("chat-page", "1")])).toEqual([]);

    const tweet = SCENARIOS.find((s) => s.name === "tweet");
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    const verify = (...reads: DiscordMessage[]): Promise<string[]> | undefined =>
      tweet?.verify?.(
        "trigger",
        "channel",
        async (path) => {
          expect(path).toBe("/channels/channel/messages/chat-page");
          return Response.json(reads.length > 1 ? reads.shift() : reads[0]);
        },
        "bot",
        env,
      );
    const [withButton, without] = [finalPage("chat-page", "1"), finalPage("chat-page")];
    expect(await verify(without)).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
    expect(await verify(withButton, withButton, without)).toEqual([]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(await verify(withButton)).toHaveLength(1);
    expect(await verify(finalPage("chat-page", undefined, { text: "別の本文" }))).toEqual([
      "removing the regenerate button changed the text of the chat reply",
    ]);
    expect(await verify(finalPage("chat-page", undefined, { showDetails: false }))).toEqual([
      "removing the regenerate button changed the footer of the chat reply",
    ]);
  });
});

describe("costOf", () => {
  test("実際の footer から、全ターン合算の Cost を最終ページで読む", () => {
    const container = buildFinalContainer({
      color: 0x123456,
      isFirst: true,
      isLast: true,
      modelName: "Model X",
      text: "答え",
      metadata: {
        showDetails: true,
        model: "vendor/model-x",
        provider: "P",
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.0123456 },
      },
    });
    const reply = toReply([
      page("1", ["前半"], "ページ 1/2"),
      {
        id: "2",
        content: "",
        author: { id: "bot", username: "bot" },
        components: [container.toJSON()],
      },
    ]);

    expect(costOf(reply)).toBe(0.012346);
  });

  test("Cost の無い footer（停止、usage に cost が無い応答）では undefined を返す", () => {
    expect(costOf(toReply([page("1", ["途中"], STOPPED)]))).toBeUndefined();
    expect(costOf(toReply([page("1", ["答え"], "Tokens: 1+2=3 | Provider: P")]))).toBeUndefined();
  });
});

test("image-generate は Tokens の無い footer を認め、使用量の無い footer は認めない", () => {
  const generated = (footer: string): DiscordMessage[] => {
    const message = page("1", ["**Model:** m"], footer);
    const container = message.components?.[0] as { components: unknown[] };
    container.components.splice(1, 0, {
      type: 12,
      items: [
        { media: { url: "https://cdn.discordapp.com/attachments/1/2/img_1_1.png", width: 100 } },
      ],
    });
    return [message];
  };
  expect(check("image-generate", generated(IMAGE_ONLY_USAGE))).toEqual([]);
  expect(check("image-generate", generated(`${USAGE} | Images: 1`))).toEqual([]);
  expect(check("image-generate", generated("Images: 1"))).not.toEqual([]);
});

describe("math-set と math-recall", () => {
  const mathReply = (
    description: string,
    texts: string[] = ["**Model:** m"],
    name = "math_1_1.png",
  ): DiscordMessage => {
    const message = page("1", texts, USAGE);
    const container = message.components?.[0] as { components: unknown[] };
    container.components.splice(texts.length, 0, {
      type: 12,
      items: [
        {
          media: { url: `https://cdn.discordapp.com/attachments/1/2/${name}?ex=1`, width: 100 },
          description,
        },
      ],
    });
    return message;
  };
  const product = "123 \\times 456 = 56088";
  const answer = (text: string): DiscordMessage[] => [page("1", [text], USAGE)];

  test("名前を指定したときだけ、続けて流す", () => {
    const names = SCENARIOS.map(({ name }) => name);
    expect(names.indexOf("math-recall")).toBe(names.indexOf("math-set") + 1);
    for (const name of ["math-set", "math-recall"]) {
      const scenario = SCENARIOS.find((item) => item.name === name);
      expect(scenario?.manual).toBe(true);
      expect(scenario?.before).toBeDefined();
    }
  });

  test("画像の説明から読んだ 2 つの整数を、math-recall が確かめる", () => {
    expect(check("math-set", [mathReply(product)])).toEqual([]);
    expect(check("math-recall", answer("`456` と `123` です"))).toEqual([]);
    expect(check("math-recall", [mathReply("123, 456")])).toEqual([]);
    expect(check("math-recall", answer("123 と 4567 です"))).not.toEqual([]);
  });

  test("math-recall は、直前の返答の TeX が送信内容に入ったことを確かめる", () => {
    const scenario = SCENARIOS.find((item) => item.name === "math-recall");
    const expectation = scenario?.input;
    if (!expectation) throw new Error("math-recall input assertion missing");
    const marker = "[e2e-input:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]";
    const problems = (...history: InputObservation): string[] =>
      checkInput(expectation, {
        marker,
        observations: [[...history, { role: "user", text: `[current] tester: 答えて\n${marker}` }]],
      });
    const reply = (text: string): InputObservation[number] => ({
      role: "assistant",
      text: `[m2] assistant: ${text}`,
    });
    const recalled = reply(`$$\n${product}\n$$`);

    expect(check("math-set", [mathReply(product)])).toEqual([]);
    expect(problems({ role: "user", text: "[m1] tester: 書いて" }, recalled)).toEqual([]);
    expect(problems(reply("（空）"))).toHaveLength(1);
    expect(problems({ ...recalled, role: "user" })).toHaveLength(1);
    // 前回の実行が残した同じ式では通らない
    expect(problems(recalled, reply("123 と 456"))).toHaveLength(1);
    expect(checkInput(expectation, { marker })).toEqual([
      "cannot verify LLM input under --no-spawn: child preload is unavailable",
    ]);

    expect(check("math-set", [mathReply("a \\times b = c")])).not.toEqual([]);
    expect(problems(recalled)).toHaveLength(1);
  });

  test.each([
    ["数式の画像が無い", answer("```tex\n123 \\times 456 = 56088\n```")],
    ["生成した画像しか無い", [mathReply(product, undefined, "img_1_1.png")]],
    ["説明が 2 つの整数の積でない", [mathReply("a \\times b = c")]],
    ["本文に因数がある", [mathReply(product, ["123 を選びました"])]],
    ["本文に積がある", [mathReply(product, ["答えは 56,088 です"])]],
  ])("%sと math-set は落ち、math-recall に整数を渡さない", (_name, messages) => {
    expect(check("math-set", [mathReply(product)])).toEqual([]);
    expect(check("math-set", messages)).not.toEqual([]);
    expect(check("math-recall", answer("123 と 456"))).not.toEqual([]);
  });
});

test("the index wait keeps asking until the message appears", async () => {
  const answers = [
    Response.json({ code: 110000, documents_indexed: 4, retry_after: 2 }, { status: 202 }),
    Response.json({ messages: [], total_results: 0 }),
    Response.json({ messages: [[{ id: "other" }], [{ id: "fixture" }]], total_results: 2 }),
  ];
  const search = mock(async (): Promise<Response> => answers.shift() ?? Response.error());
  const sleep = mock(async (_ms: number) => {});
  expect(await waitForSearchIndex(search, "fixture", sleep)).toEqual([]);
  expect(search).toHaveBeenCalledTimes(3);
  expect(sleep).toHaveBeenCalledTimes(2);
});

test.each([
  [202, { documents_indexed: 4 }, "HTTP 202, documents_indexed 4"],
  [200, { messages: [], total_results: 0 }, "HTTP 200, total_results 0"],
])(
  "the index wait gives up after three minutes and names the last answer (%p)",
  async (status, body, last) => {
    let waited = 0;
    const problems = await waitForSearchIndex(
      async () => Response.json(body, { status }),
      "fixture",
      async (ms) => {
        waited += ms;
      },
    );
    expect(problems).toEqual([expect.stringContaining(last)]);
    expect(waited).toBeGreaterThan(170_000);
    expect(waited).toBeLessThanOrEqual(180_000);
  },
);

test("message-search is named-only, checks both settings, waits for the index and cleans up", async () => {
  const scenario = SCENARIOS.find((item) => item.name === "message-search");
  if (!scenario?.before || !scenario.cleanup) throw new Error("missing message-search scenario");
  expect(scenario.manual).toBe(true);
  expect(scenario.toolName).toBe("search_messages");
  expect(scenario.setup?.fillerCount).toBeGreaterThanOrEqual(WINDOW_RAW_MESSAGE_LIMIT);
  const directory = mkdtempSync(join(tmpdir(), "disqord-search-"));
  const databasePath = join(directory, "settings.db");
  const db = new Database(databasePath);
  db.run(
    "CREATE TABLE guild_settings (guild_id TEXT, history_enabled INTEGER, twitter_expand_enabled INTEGER, show_llm_details INTEGER, message_search_enabled INTEGER)",
  );
  db.run("INSERT INTO guild_settings VALUES ('guild', 1, 0, 1, 0)");
  const requests: Array<{ path: string; method?: string }> = [];
  let fixtureContent = "";
  let searchStatus = 200;
  const request = mock(async (path: string, init?: RequestInit): Promise<Response> => {
    requests.push({ path, method: init?.method });
    if (init?.method === "POST") {
      fixtureContent = (JSON.parse(init.body as string) as { content: string }).content;
      return Response.json({ id: "fixture" });
    }
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (path.startsWith("/guilds/guild/messages/search?"))
      return Response.json({ messages: [[{ id: "fixture" }]] }, { status: searchStatus });
    return Response.json({ guild_id: "guild" });
  });
  const searchEnv = { databasePath, testerBotId: "tester" };
  try {
    expect(await scenario.before("channel", request, searchEnv, "bot")).toEqual([
      expect.stringContaining("メッセージ検索 is off"),
    ]);
    db.run("UPDATE guild_settings SET history_enabled=0, message_search_enabled=1");
    expect(await scenario.before("channel", request, searchEnv, "bot")).toEqual([
      expect.stringContaining("会話履歴 is off"),
    ]);
    expect(requests.some((call) => call.method === "POST")).toBe(false);
    db.run("UPDATE guild_settings SET history_enabled=1");
    expect(await scenario.before("channel", request, searchEnv, "bot")).toEqual([]);
    const secret = fixtureContent.split("合言葉: ")[1] ?? "";
    expect(secret).not.toBe("");
    expect(scenario.prompt).not.toContain(secret);
    expect(scenario.check(toReply([page("reply", [fixtureContent], USAGE)]))).toEqual([]);
    expect(scenario.check(toReply([page("reply", [scenario.prompt], USAGE)]))).toContain(
      "the reply does not contain the secret of the searched message",
    );
    expect(await scenario.cleanup(undefined, "channel", request, searchEnv, Date.now())).toEqual(
      [],
    );
    expect(requests.at(-1)).toEqual({
      path: "/channels/channel/messages/fixture",
      method: "DELETE",
    });
    searchStatus = 403;
    expect(await scenario.before("channel", request, searchEnv, "bot")).toEqual([
      "cannot search messages: HTTP 403",
    ]);
    await scenario.cleanup(undefined, "channel", request, searchEnv, Date.now());
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("discord-info is named-only, checks history, pins its fixture and cleans up", async () => {
  const scenario = SCENARIOS.find((item) => item.name === "discord-info");
  if (!scenario?.before || !scenario.cleanup) throw new Error("missing discord-info scenario");
  expect(scenario.manual).toBe(true);
  expect(scenario.toolName).toBe("list_pins");
  const directory = mkdtempSync(join(tmpdir(), "disqord-info-"));
  const databasePath = join(directory, "settings.db");
  const db = new Database(databasePath);
  db.run(
    "CREATE TABLE guild_settings (guild_id TEXT, history_enabled INTEGER, twitter_expand_enabled INTEGER, show_llm_details INTEGER, image_generation_enabled INTEGER, message_search_enabled INTEGER, transcription_enabled INTEGER, free_models_only INTEGER)",
  );
  db.run("INSERT INTO guild_settings VALUES ('guild', 0, 0, 1, 0, 0, 0, 0)");
  const requests: Array<{ path: string; method?: string }> = [];
  let fixtureContent = "";
  const request = mock(async (path: string, init?: RequestInit): Promise<Response> => {
    requests.push({ path, method: init?.method });
    if (init?.method === "POST") {
      expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
      fixtureContent = (JSON.parse(init.body as string) as { content: string }).content;
      return Response.json({ id: "fixture" });
    }
    if (init?.method === "PUT" || init?.method === "DELETE")
      return new Response(null, { status: 204 });
    if (path === "/channels/channel/messages?after=fixture&limit=100")
      return Response.json([
        { id: "unrelated-notice", type: 6, message_reference: { message_id: "other" } },
        { id: "pin-notice", type: 6, message_reference: { message_id: "fixture" } },
      ]);
    return Response.json({ guild_id: "guild", name: "channel-name" });
  });
  const infoEnv = { databasePath, testerBotId: "tester" };
  try {
    expect(await scenario.before("channel", request, infoEnv, "bot")).toEqual([
      expect.stringContaining("会話履歴 is off"),
    ]);
    expect(requests.some((call) => call.method === "POST")).toBe(false);
    db.run("UPDATE guild_settings SET history_enabled=1");
    expect(await scenario.before("channel", request, infoEnv, "bot")).toEqual([]);
    expect(requests).toContainEqual({ path: "/channels/channel/pins/fixture", method: "PUT" });
    expect(
      scenario.check(toReply([page("reply", [fixtureContent, "channel-name"], USAGE)])),
    ).toEqual([]);
    expect(scenario.check(toReply([page("reply", ["channel-name"], USAGE)]))).toContain(
      "the reply does not contain the pinned secret",
    );
    const secret = fixtureContent.split("合言葉: ")[1];
    expect(secret).toBeDefined();
    expect(scenario.prompt).not.toContain(secret as string);
    const posts: ScenarioPost[] = [];
    await sendScenario(
      scenario,
      async (message): Promise<DiscordMessage> => {
        posts.push(message);
        return {
          id: String(posts.length),
          content: message.prompt,
          author: { id: "tester", username: "tester", bot: true },
        };
      },
      async () => {},
    );
    expect(posts.slice(0, -1).length).toBeGreaterThanOrEqual(WINDOW_RAW_MESSAGE_LIMIT);
    expect(posts.slice(0, -1).every((post) => post.mention === false)).toBe(true);
    expect(posts.every((post) => !post.prompt.includes(secret as string))).toBe(true);
    expect(posts.at(-1)?.prompt).toBe(scenario.prompt);
    expect(
      scenario.check(toReply([page("reply", [scenario.prompt, "channel-name"], USAGE)])),
    ).toContain("the reply does not contain the pinned secret");
    expect(scenario.check(toReply([page("reply", [fixtureContent], USAGE)]))).toContain(
      "the reply does not contain the channel name",
    );
    expect(await scenario.cleanup(undefined, "channel", request, infoEnv, Date.now())).toEqual([]);
    expect(requests).toContainEqual({ path: "/channels/channel/pins/fixture", method: "DELETE" });
    expect(requests).toContainEqual({
      path: "/channels/channel/messages/fixture",
      method: "DELETE",
    });
    expect(requests).toContainEqual({
      path: "/channels/channel/messages/pin-notice",
      method: "DELETE",
    });
    expect(requests).not.toContainEqual({
      path: "/channels/channel/messages/unrelated-notice",
      method: "DELETE",
    });
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("code-execution", () => {
  const scenario = SCENARIOS.find((item) => item.name === "code-execution");
  if (!scenario?.before) throw new Error("missing code-execution scenario");
  const input = /文字列 (\S+) /u.exec(scenario.prompt)?.[1] ?? "";
  const message = (id: string, container: { toJSON(): unknown }): DiscordMessage => ({
    ...page(id, []),
    components: [JSON.parse(JSON.stringify(container.toJSON()))],
  });
  const runMessage = message(
    "run",
    buildShellRunContainer(
      {
        type: "openrouter:shell",
        status: "completed",
        container_id: "run_1",
        action: { commands: [`printf ${input} | sha256sum`] },
        output: [{ stdout: CODE_ANSWER, stderr: "", outcome: { type: "exit", exit_code: 0 } }],
      },
      1,
    ).container,
  );
  const [attached] = buildAttachmentMessages(
    [{ kind: "file", bytes: new Uint8Array(1), filename: "result.csv" }],
    [],
  );
  // As Discord returns it: the file is in the component alone, with its name beside it.
  const fileMessage: DiscordMessage = message("files", {
    toJSON: () => {
      const container = attached.container.toJSON();
      return {
        ...container,
        components: container.components.map((component) =>
          component.type === ComponentType.File
            ? { ...component, name: "result.csv", file: { url: "https://cdn.example/result.csv" } }
            : component,
        ),
      };
    },
  });
  const answer = page("answer", [CODE_ANSWER], `${USAGE} | Server tools: $0.003000`);

  test("asks for a digest that the prompt does not give away, and runs only when named", () => {
    expect(scenario.manual).toBe(true);
    expect(new Bun.CryptoHasher("sha256").update(input).digest("hex")).toBe(CODE_ANSWER);
    expect(scenario.prompt).not.toContain(CODE_ANSWER);
  });

  test("tells the results from the answer by what the bot renders", () => {
    const [warned] = buildAttachmentMessages([], ["1 件の実行結果を表示できませんでした"]);
    expect(
      [answer, runMessage, fileMessage, message("w", warned.container)].map(isShellResult),
    ).toEqual([false, true, true, true]);
  });

  test("keeps the results out of the reply of a scenario that does not ask for code", () => {
    const card = page("card", ["提案"], USAGE);
    const own = { excludeFromReply: ({ id }: DiscordMessage) => id === "card" };
    expect([answer, runMessage, card].map((one) => isApart({}, one))).toEqual([false, true, false]);
    expect([answer, runMessage, card].map((one) => isApart(own, one))).toEqual([false, true, true]);
  });

  test("requires the digest and the server tool cost in the answer", () => {
    expect(scenario.check(toReply([answer]))).toEqual([]);
    expect(scenario.check(toReply([page("a", ["unknown"], USAGE)]))).toEqual([
      "the answer lacks the digest",
      "the footer has no Server tools cost",
    ]);
  });

  test("requires the command, the CSV, and the digest inside it", async () => {
    const originalFetch = globalThis.fetch;
    let csv = `${CODE_ANSWER}\n`;
    const fetched = mock(async (_url: string) => new Response(csv));
    globalThis.fetch = fetched as unknown as typeof fetch;
    try {
      expect(await shellResultProblems([runMessage, fileMessage])).toEqual([]);
      expect(fetched.mock.calls[0]?.[0]).toBe("https://cdn.example/result.csv");
      expect(await shellResultProblems([runMessage])).toEqual(["the results show no CSV file"]);
      expect(await shellResultProblems([fileMessage])).toEqual([
        "no message shows the command that was run",
      ]);
      csv = "0000";
      expect(await shellResultProblems([runMessage, fileMessage])).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("stops with the reason for each setting that is off", async () => {
    const directory = mkdtempSync(join(tmpdir(), "disqord-code-"));
    const databasePath = join(directory, "settings.db");
    const db = new Database(databasePath);
    applyMigrations(db);
    db.run(
      "INSERT INTO guild_settings (guild_id, default_model, show_llm_details) VALUES ('guild', 'm', 0)",
    );
    const before = scenario.before;
    const problems = (codeExecutionEnabled: boolean): Promise<string[]> | undefined =>
      before?.(
        "channel",
        async () => Response.json({ guild_id: "guild" }),
        { databasePath, testerBotId: "tester", codeExecutionEnabled },
        "bot",
      );
    try {
      expect(await problems(false)).toEqual([
        expect.stringContaining("CODE_EXECUTION_ENABLED=true"),
        expect.stringContaining("コード実行 is off"),
        expect.stringContaining("LLM 詳細表示 is off"),
      ]);
      db.run("UPDATE guild_settings SET code_execution_enabled=1, show_llm_details=1");
      expect(await problems(true)).toEqual([]);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
