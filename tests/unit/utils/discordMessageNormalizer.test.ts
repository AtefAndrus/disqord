import { describe, expect, test } from "bun:test";
import { StickerFormatType } from "discord.js";
import {
  REASONING_COMPONENT_ID,
  SEARCH_LINKS_COMPONENT_ID,
  WARNING_COMPONENT_ID,
} from "../../../src/utils/chatContainerBuilder";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";
import {
  authorNames,
  extractComponentsV2Footer,
  extractComponentsV2ReplyBody,
  formatMessageForModel,
  formatMessageForTool,
  formatReactions,
  normalizeBotReply,
  normalizeExternalBotMessage,
  normalizeHumanMessage,
  normalizePollResultNotice,
} from "../../../src/utils/discordMessageNormalizer";

function botPage(id: string, body: string, footer: string): RawDiscordMessage {
  return {
    id,
    channel_id: "channel",
    content: "",
    timestamp: `2026-09-22T12:00:0${id}Z`,
    author: { id: "bot", username: "bot", bot: true },
    components: [
      {
        type: 17,
        components: [
          { type: 10, content: "**Model:** test-model" },
          { type: 10, content: body },
          { type: 14, divider: false },
          { type: 10, content: footer },
        ],
      },
    ],
  };
}

describe("generated images in a bot reply", () => {
  const page = (components: unknown[]): RawDiscordMessage => ({
    ...botPage("1", "", ""),
    components: [
      {
        type: 17,
        components: [
          { type: 10, content: "**Model:** test-model" },
          ...components,
          { type: 14, divider: false },
          { type: 10, content: "footer" },
        ],
      },
    ],
  });
  const gallery = (...items: [string, string?][]): unknown => ({
    type: 12,
    items: items.map(([name, description]) => ({
      media: { url: `https://cdn.discordapp.com/attachments/1/2/${name}?ex=1&is=2` },
      ...(description !== undefined && { description }),
    })),
  });

  test("are read back as one line each with the prompt that made them", () => {
    const body = extractComponentsV2ReplyBody(
      page([
        { type: 10, content: "できました" },
        gallery(["img_1_1.png", "赤い\n  猫"], ["img_1_2.png"], ["other.png", "x"]),
      ]),
      true,
    );
    expect(body).toBe("できました\n[生成した画像: 赤い 猫]\n[生成した画像]");
  });

  test("math and generated images in one gallery keep their order", () => {
    const body = extractComponentsV2ReplyBody(
      page([
        gallery(
          ["math_1_1.png", "a+b"],
          ["img_1_1.png", "猫"],
          ["math_1_2.png"],
          ["math_1_3.png", "c"],
        ),
      ]),
      true,
    );
    expect(body).toBe("$$\na+b\n$$\n[生成した画像: 猫]\n$$\nc\n$$");
  });

  test("a warning below the answer is not part of it", () => {
    const body = extractComponentsV2ReplyBody(
      page([
        { type: 10, content: "できました" },
        { type: 10, id: WARNING_COMPONENT_ID, content: "-# ⚠️ 画像を 1 枚生成できませんでした" },
      ]),
      true,
    );
    expect(body).toBe("できました");
  });
});

describe("Discord message normalization", () => {
  test("names audio and voice messages with their length, and videos", () => {
    const voice = {
      id: "1",
      filename: "voice-message.ogg",
      url: "https://cdn.discordapp.com/voice-message.ogg",
      content_type: "audio/ogg",
      size: 2048,
      duration_secs: 12.4,
    };
    const normalized = normalizeHumanMessage({
      id: "m",
      channel_id: "c",
      content: "",
      timestamp: "2026-09-22T12:00:00Z",
      author: { id: "u", username: "u", bot: false },
      components: [],
      attachments: [
        { ...voice, waveform: "AAAA" },
        { ...voice, filename: "talk.mp3", content_type: "audio/mpeg", duration_secs: undefined },
        { ...voice, filename: "clip.mp4", content_type: "video/mp4" },
      ],
    });
    expect(normalized.attachments.map(({ kind }) => kind)).toEqual(["audio", "audio", "video"]);
    const text = formatMessageForModel(normalized);
    expect(text).toContain('音声メッセージ "voice-message.ogg" 13 秒');
    expect(text).toContain('音声 "talk.mp3"');
    expect(text).toContain('動画 "clip.mp4"');
  });

  test("numbers expressions after attachments and uses only Discord GIF thumbnail proxies", () => {
    const page = botPage("1", "", "");
    const normalized = normalizeHumanMessage({
      ...page,
      content: "<:first:10> <a:second:20> <:first:10>",
      attachments: [
        {
          id: "30",
          filename: "one.png",
          size: 5,
          url: "https://cdn.discordapp.com/one.png",
          content_type: "image/png",
        },
      ],
      sticker_items: [
        { id: "40", name: "波", format_type: StickerFormatType.GIF },
        { id: "41", name: "星", format_type: StickerFormatType.Lottie },
      ],
      embeds: [
        {
          type: "gifv",
          provider: { name: "Klipy" },
          thumbnail: { proxy_url: "https://images-ext-2.discordapp.net/external/gif" },
        },
        {
          type: "gifv",
          provider: { name: "Other" },
          thumbnail: {
            proxy_url: "https://images-ext-2.discordapp.net.example.org/evil",
            url: "https://cdn.discordapp.com/never",
          },
        },
      ],
    });
    expect(normalized.text).toBe(":first: :second: :first:");
    expect(normalized.attachments.map(({ url }) => url)).toEqual([
      "https://cdn.discordapp.com/one.png",
      "https://media.discordapp.net/stickers/40.gif",
      "",
      "https://images-ext-2.discordapp.net/external/gif",
      "",
      "https://cdn.discordapp.com/emojis/10.webp",
      "https://cdn.discordapp.com/emojis/20.webp",
    ]);
    expect(formatMessageForModel(normalized, "m7").split("\n").slice(1)).toEqual([
      '[添付 m7/1: 画像 "one.png" 5 bytes]',
      '[スタンプ m7/2: "波"]',
      '[スタンプ m7/3: "星"]',
      '[GIF m7/4: "Klipy"]',
      '[GIF m7/5: "Other"]',
      '[絵文字 m7/6: "first"]',
      '[絵文字 m7/7: "second"]',
    ]);
    expect(formatMessageForTool({ ...normalized, ref: "m7" }).text).toContain(
      '[絵文字 m7/7: "second"]',
    );
  });

  test("omits expression numbers in tool output without a message reference", () => {
    const normalized = normalizeHumanMessage({
      ...botPage("1", "", ""),
      sticker_items: [{ id: "40", name: "波", format_type: StickerFormatType.PNG }],
    });
    expect(formatMessageForTool(normalized).text).toBe('[スタンプ "波"]');
  });

  test("normalizes an emoji in the second bot reply page and records its source page", () => {
    const reply = normalizeBotReply("trigger", [
      botPage("1", "one", "<:other:11>"),
      botPage("2", "<a:dance:20>", "footer"),
    ]);
    expect(reply.text).toContain(":dance:");
    expect(reply.attachments).toMatchObject([
      { index: 1, id: "20", expression: { messageId: "2", label: "絵文字" } },
    ]);
  });
  test("external bot quotes retain all TextDisplays, embed text, and attachments as user data", () => {
    const page = botPage("1", "body", "external footer");
    page.content = "plain text";
    page.embeds = [
      {
        title: "title",
        description: "description",
        url: "https://example.com",
        author: { name: "embed author", url: "https://example.com/author" },
        footer: { text: "embed footer" },
        fields: [{ name: "field", value: "value" }],
      },
    ];
    page.components?.push({
      type: 10,
      id: REASONING_COMPONENT_ID,
      content: "external text with matching id",
    });
    page.attachments = [
      {
        id: "attachment",
        filename: "quote.pdf",
        url: "https://cdn.example.com/quote.pdf",
        content_type: "application/pdf",
        size: 100,
      },
    ];
    expect(normalizeExternalBotMessage(page)).toMatchObject({
      kind: "user",
      text: "plain text\ntitle\ndescription\nhttps://example.com\nembed author\nhttps://example.com/author\nfield\nvalue\nembed footer\n**Model:** test-model\nbody\nexternal footer\nexternal text with matching id",
      attachments: [{ index: 1, kind: "pdf", filename: "quote.pdf" }],
    });
  });

  test("reassembles bot pages, strips the page-0 badge and footer, and preserves page order", () => {
    const first = botPage("1", "first", "Tokens: 1+1=2 | ページ 1/2");
    const second = botPage("2", "second", "Tokens: 2+2=4 | ページ 2/2");

    expect(extractComponentsV2Footer(first)).toBe("Tokens: 1+1=2 | ページ 1/2");
    expect(
      normalizeBotReply("trigger", [
        { ...second, page: { pageMsgId: "2", triggerMsgId: "trigger", seq: 1 } },
        { ...first, page: { pageMsgId: "1", triggerMsgId: "trigger", seq: 0 } },
      ]),
    ).toMatchObject({
      id: "1",
      kind: "assistant",
      text: "first\n**Model:** test-model\nsecond",
      pageIds: ["1", "2"],
    });
  });

  test.each([
    ["黒塗りの TextDisplay", { type: 10, content: "-# 推論\n||secret||" }],
    [
      "Collapsible",
      {
        type: 24,
        items: [
          {
            label: "推論",
            components: [
              { type: 10, content: "secret" },
              { type: 13, file: {} },
            ],
          },
        ],
      },
    ],
  ])("推論の component id を持つ%sは本文に入らない", (_name, reasoning) => {
    const page = botPage("1", "answer", "Tokens: 1+1=2");
    const [container] = page.components as { components: unknown[] }[];
    const withReasoning: RawDiscordMessage = {
      ...page,
      components: [
        {
          ...(container as object),
          components: [
            container?.components[0],
            { ...reasoning, id: REASONING_COMPONENT_ID },
            ...(container?.components.slice(1) ?? []),
          ],
        },
      ],
    };

    expect(extractComponentsV2Footer(withReasoning)).toBe("Tokens: 1+1=2");
    expect(
      normalizeBotReply("trigger", [
        { ...withReasoning, page: { pageMsgId: "1", triggerMsgId: "trigger", seq: 0 } },
      ]).text,
    ).toBe("answer");
  });

  test("検索結果のリンクの Collapsible は、見出しと一緒に本文として読み戻す", () => {
    const links = "- [A (a.test)](<https://a.test/>)\n- [B (b.test)](<https://b.test/>)";
    const withLinks = (id: number): RawDiscordMessage => {
      const page = botPage("1", "answer", "Tokens: 1+1=2");
      const [container] = page.components as { components: { type: number }[] }[];
      const separator = container?.components.findIndex(({ type }) => type === 14) ?? 0;
      container?.components.splice(separator, 0, {
        type: 24,
        id,
        items: [
          { label: "検索結果 2 件", expanded: false, components: [{ type: 10, content: links }] },
        ],
      } as { type: number });
      return page;
    };
    const page = withLinks(SEARCH_LINKS_COMPONENT_ID);

    expect(extractComponentsV2ReplyBody(page, true)).toBe(`answer\n-# 検索結果 2 件\n${links}`);
    expect(extractComponentsV2Footer(page)).toBe("Tokens: 1+1=2");
    expect(extractComponentsV2ReplyBody(withLinks(7), true)).toBe("answer");
  });

  test("footer の後ろの再生成ボタンは、本文にも footer にも影響しない", () => {
    const page = botPage("1", "answer", "Tokens: 1+1=2");
    const [container] = page.components as { components: unknown[] }[];
    container?.components.push({ type: 1, components: [{ type: 2, label: "再生成" }] });

    expect(extractComponentsV2Footer(page)).toBe("Tokens: 1+1=2");
    expect(extractComponentsV2ReplyBody(page, true)).toBe("answer");
  });

  test("本文の区切り線は --- として読み戻し、末尾にあっても footer と取り違えない", () => {
    const page: RawDiscordMessage = {
      id: "1",
      channel_id: "channel",
      content: "",
      timestamp: "2026-09-22T12:00:01Z",
      author: { id: "bot", username: "bot", bot: true },
      components: [
        {
          type: 17,
          components: [
            { type: 10, content: "**Model:** test-model" },
            { type: 10, content: "上" },
            { type: 14, divider: true },
            { type: 10, content: "下" },
          ],
        },
      ],
    };

    expect(extractComponentsV2Footer(page)).toBeUndefined();
    expect(
      normalizeBotReply("trigger", [
        { ...page, page: { pageMsgId: "1", triggerMsgId: "trigger", seq: 0 } },
      ]).text,
    ).toBe("上\n---\n下");
  });

  test("区切り線、推論、footer が同じページにあっても、本文と footer を取り違えない", () => {
    const page: RawDiscordMessage = {
      id: "1",
      channel_id: "channel",
      content: "",
      timestamp: "2026-09-22T12:00:01Z",
      author: { id: "bot", username: "bot", bot: true },
      components: [
        {
          type: 17,
          components: [
            { type: 10, content: "**Model:** test-model" },
            { type: 10, id: REASONING_COMPONENT_ID, content: "-# 推論\n||secret||" },
            { type: 10, content: "上" },
            { type: 14, divider: true },
            { type: 10, content: "下" },
            { type: 14, divider: false },
            { type: 10, content: "Tokens: 1+1=2" },
          ],
        },
      ],
    };

    expect(extractComponentsV2Footer(page)).toBe("Tokens: 1+1=2");
    expect(
      normalizeBotReply("trigger", [
        { ...page, page: { pageMsgId: "1", triggerMsgId: "trigger", seq: 0 } },
      ]).text,
    ).toBe("上\n---\n下");
  });

  test("数式の画像を元の位置へ TeX で戻し、ほかの画像は戻さない", () => {
    const image = (path: string | undefined, description: string): object => ({
      type: 12,
      items: [
        { description, media: path ? { url: `https://cdn.discordapp.com${path}?ex=1` } : {} },
      ],
    });
    const page: RawDiscordMessage = {
      id: "1",
      channel_id: "channel",
      content: "",
      timestamp: "2026-09-22T12:00:01Z",
      author: { id: "bot", username: "bot", bot: true },
      components: [
        {
          type: 17,
          components: [
            { type: 10, content: "**Model:** test-model" },
            { type: 10, content: "上" },
            image("/attachments/1/2/math_req_1.png", "a+b"),
            { type: 14, divider: true },
            image("/attachments/1/2/%6Dath_req_2.png", "c"),
            image("/attachments/1/2/image_req_1.png", "prompt"),
            image("/external/math_x.png", "not an attachment"),
            image("/attachments/1/2/%E0%A4%A.png", "undecodable"),
            image(undefined, "no url"),
            { type: 10, content: "下" },
            { type: 14, divider: false },
            { type: 10, content: "Tokens: 1+1=2" },
          ],
        },
      ],
    };

    expect(
      normalizeBotReply("trigger", [
        { ...page, page: { pageMsgId: "1", triggerMsgId: "trigger", seq: 0 } },
      ]).text,
    ).toBe("上\n$$\na+b\n$$\n---\n$$\nc\n$$\n下");
  });

  test("normalizes human labels and exposes attachment metadata without CDN URLs", () => {
    const message: RawDiscordMessage = {
      id: "message",
      channel_id: "channel",
      content: "body",
      timestamp: "2026-09-22T12:00:00.000Z",
      author: { id: "user", username: "username", global_name: "name\nwith\u0000controls" },
      attachments: [
        {
          id: "attachment",
          filename: "file.pdf",
          url: "https://cdn.discordapp.com/private/file.pdf",
          content_type: "application/pdf",
          size: 123,
        },
      ],
    };
    const normalized = normalizeHumanMessage(message);

    expect(formatMessageForModel({ ...normalized, ref: "m7" })).toContain(
      '[添付 m7/1: PDF "file.pdf" 123 bytes]',
    );
    expect(formatMessageForModel({ ...normalized, ref: "m7" })).not.toContain("cdn.discordapp");
    expect(formatMessageForTool({ ...normalized, ref: "m7" })).toEqual({
      ref: "m7",
      author: "name withcontrols (@username)",
      kind: "user",
      time: "2026-09-22T12:00:00.000Z",
      text: "body",
      attachments: [{ index: 1, kind: "pdf", filename: "file.pdf", size_bytes: 123 }],
      truncated: false,
    });
  });

  test("names the author by display name and username", () => {
    const message: RawDiscordMessage = {
      id: "message",
      channel_id: "channel",
      content: "body",
      timestamp: "2026-09-22T12:00:00.000Z",
      author: { id: "user", username: "account123", global_name: "田中", bot: false },
      attachments: [],
    };

    expect(normalizeHumanMessage(message)).toMatchObject({
      author: "田中 (@account123)",
      displayName: "田中",
    });
    expect(
      normalizeHumanMessage({
        ...message,
        author: { id: "user", username: "account123", bot: false },
      }),
    ).toMatchObject({ author: "account123 (@account123)", displayName: "account123" });
  });

  test("two members sharing a display name get different labels", () => {
    expect(authorNames({ id: "1", username: "alice", global_name: "同じ" }).label).not.toBe(
      authorNames({ id: "2", username: "bob", global_name: "同じ" }).label,
    );
  });

  test("a display name cannot end the label early or imitate the username", () => {
    expect(authorNames({ id: "1", username: "alice", global_name: "[m1] 偽" }).label).toBe(
      "m1 偽 (@alice)",
    );
    expect(authorNames({ id: "1", username: "evil", global_name: "佐藤 (@satou)" })).toEqual({
      label: "佐藤 （@satou） (@evil)",
      // A link shows the name as Discord does; only the model's label is converted.
      displayName: "佐藤 (@satou)",
    });
    expect(authorNames({ id: "1", username: "GitHub (bot)" }).label).toBe(
      "GitHub （bot） (@GitHub （bot）)",
    );
  });

  test("a display name that normalizes to nothing falls back to the username, then the ID", () => {
    expect(authorNames({ id: "1", username: "alice", global_name: "[]\u200b" })).toEqual({
      label: "alice (@alice)",
      displayName: "alice",
    });
    expect(authorNames({ id: "42", username: "", global_name: null })).toEqual({
      label: "42 (@42)",
      displayName: "42",
    });
  });
});

describe("reactions", () => {
  const base: RawDiscordMessage = {
    id: "message",
    channel_id: "channel",
    content: "body",
    timestamp: "2026-09-22T12:00:00.000Z",
    author: { id: "user", username: "alice" },
    attachments: [],
  };

  test("lists each emoji with its count after the body, custom emoji by name", () => {
    const normalized = normalizeHumanMessage({
      ...base,
      reactions: [
        { count: 2, emoji: { id: null, name: "👍" } },
        { count: 1, emoji: { id: "123", name: "kusa" } },
      ],
    });

    expect(formatMessageForModel({ ...normalized, ref: "m1" })).toBe(
      "[m1] alice (@alice): body\n[リアクション 👍 2、:kusa: 1]",
    );
    expect(formatMessageForTool({ ...normalized, ref: "m1" }).reactions).toBe(
      "[リアクション 👍 2、:kusa: 1]",
    );
  });

  test("a message without reactions gets no line", () => {
    const normalized = normalizeHumanMessage({ ...base, reactions: [] });

    expect(normalized.reactions).toBeUndefined();
    expect(formatMessageForModel({ ...normalized, ref: "m1" })).toBe("[m1] alice (@alice): body");
  });

  test("a message with only reactions keeps the empty-body placeholder", () => {
    const normalized = normalizeHumanMessage({
      ...base,
      content: "",
      reactions: [{ count: 1, emoji: { name: "😢" } }],
    });

    expect(formatMessageForModel({ ...normalized, ref: "m1" })).toBe(
      "[m1] alice (@alice): （本文なし）\n[リアクション 😢 1]",
    );
  });

  test("a bot reply sums the reactions of all its pages per emoji", () => {
    const page = (id: string, seq: number, reactions: RawDiscordMessage["reactions"]) => ({
      ...base,
      id,
      author: { id: "bot", username: "bot", bot: true },
      content: "",
      reactions,
      page: { pageMsgId: id, triggerMsgId: "trigger", seq },
    });

    const reply = normalizeBotReply("trigger", [
      page("2", 1, [
        { count: 1, emoji: { name: "😢" } },
        { count: 2, emoji: { name: "👍" } },
      ]),
      page("1", 0, [{ count: 1, emoji: { name: "👍" } }]),
    ]);

    expect(reply.reactions).toBe("[リアクション 👍 3、😢 1]");
  });

  test("marks the emoji the reading account reacted with, also when only one page of a reply has it", () => {
    expect(
      formatReactions([
        {
          ...base,
          reactions: [
            { count: 2, emoji: { name: "👍" }, me: true },
            { count: 1, emoji: { name: "😢" }, me: false },
          ],
        },
      ]),
    ).toBe("[リアクション 👍 2（Bot も付けた）、😢 1]");
    expect(
      formatReactions([
        { ...base, reactions: [{ count: 1, emoji: { name: "👍" }, me: false }] },
        { ...base, reactions: [{ count: 1, emoji: { name: "👍" }, me: true }] },
      ]),
    ).toBe("[リアクション 👍 2（Bot も付けた）]");
  });

  test("custom emoji with the same name but different IDs are counted apart", () => {
    expect(
      formatReactions([
        {
          ...base,
          reactions: [
            { count: 1, emoji: { id: "1", name: "ok" } },
            { count: 2, emoji: { id: "2", name: "ok" } },
          ],
        },
      ]),
    ).toBe("[リアクション :ok: 1、:ok: 2]");
  });

  test("malformed entries from REST are skipped, and a deleted custom emoji keeps its count", () => {
    expect(
      formatReactions([
        {
          ...base,
          reactions: [
            { count: 0, emoji: { name: "👍" } },
            { emoji: { name: "👎" } },
            { count: 1, emoji: { id: "1", name: null } },
            null,
            { count: 1, emoji: { name: "line\nbreak" } },
          ] as unknown as RawDiscordMessage["reactions"],
        },
      ]),
    ).toBe("[リアクション :名前の分からない絵文字: 1、line break 1]");
  });

  test("an emoji joined with zero-width joiners stays one emoji", () => {
    expect(formatReactions([{ ...base, reactions: [{ count: 1, emoji: { name: "❤️‍🔥" } }] }])).toBe(
      "[リアクション ❤️‍🔥 1]",
    );
  });

  test("a poll-closed notice carries its reactions", () => {
    const notice = normalizePollResultNotice(
      { ...base, type: 46, reactions: [{ count: 3, emoji: { name: "🎉" } }] },
      "poll",
      false,
    );

    expect(notice.reactions).toBe("[リアクション 🎉 3]");
  });
});
