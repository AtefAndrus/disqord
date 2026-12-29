import { describe, expect, test } from "bun:test";
import { ComponentType } from "discord.js";
import type { ResponseArtifact } from "../../../src/types";
import {
  badgeText,
  buildWarningText,
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  REASONING_COMPONENT_ID,
  SEARCH_LINKS_COMPONENT_ID,
  WARNING_COMPONENT_ID,
} from "../../../src/utils/chatContainerBuilder";
import type { MathPagePart } from "../../../src/utils/mathPaging";
import {
  DISPLAY_FAILED_WARNING,
  finalPageReserve,
  groupArtifacts,
  MAX_COMPONENTS_PER_MESSAGE,
  MAX_FILE_BYTES_PER_MESSAGE,
  MAX_FILES_PER_MESSAGE,
  type PlannedMessage,
  planFinalMessages,
  REASONING_FILE_FAILED_WARNING,
  type ResponseLayoutInput,
  splitFinalPages,
} from "../../../src/utils/responseLayoutPlanner";
import type { UsedToolCall } from "../../../src/utils/usedToolItems";

const metadata = { showDetails: false };

function image(index: number, size = 10): ResponseArtifact {
  return {
    kind: "image",
    bytes: new Uint8Array(size),
    filename: `img_1_${index}.png`,
    description: `image ${index}`,
  };
}

function file(index: number): ResponseArtifact {
  return { kind: "file", bytes: new Uint8Array(10), filename: `out_${index}.csv` };
}

function plan(
  text: string,
  rest: Partial<Omit<ResponseLayoutInput, "pages" | "modelName" | "color">> = {},
): PlannedMessage[] {
  const input = { modelName: "demo", color: 1, regenerateMessageId: "1", metadata, ...rest };
  return planFinalMessages({ ...input, pages: splitFinalPages(text, input) });
}

/** `plan` with an image of `size` bytes for every formula, as if all of them could be drawn. */
function planDrawn(
  text: string,
  rest: Partial<Omit<ResponseLayoutInput, "pages" | "modelName" | "color">> = {},
  size = 10,
): PlannedMessage[] {
  const input = { modelName: "demo", color: 1, metadata, ...rest };
  let count = 0;
  const pages = splitFinalPages(text, input).map((page) =>
    page.map((part): MathPagePart => {
      if (part.kind !== "math") return part;
      const filename = `math_1_${++count}.png`;
      return {
        ...part,
        image: { kind: "image", bytes: new Uint8Array(size), filename, description: part.tex },
      };
    }),
  );
  return planFinalMessages({ ...input, pages });
}

/** The body as `text`, `---` for a visible divider, and `[name: description]` for an image. */
function shapeOf(message: PlannedMessage | undefined): string[] {
  return componentsOf(message).flatMap((c) => {
    if (c.type === ComponentType.TextDisplay) return [c.content];
    if (c.type === ComponentType.Separator) return c.divider === false ? [] : ["---"];
    if (c.type !== ComponentType.MediaGallery) return [];
    return [
      c.items
        .map(({ media, description }) => `[${media.url.split("//")[1]}: ${description}]`)
        .join(""),
    ];
  });
}

function componentsOf(message: PlannedMessage | undefined) {
  return message?.container.toJSON().components ?? [];
}

/** `componentsOf` followed by what is inside each Collapsible: everything Discord counts but the Container and buttons. */
function allComponentsOf(message: PlannedMessage | undefined) {
  const components = componentsOf(message);
  return [
    ...components,
    ...components.flatMap((c) =>
      c.type === ComponentType.Collapsible ? c.items.flatMap((item) => item.components) : [],
    ),
  ];
}

function textsOf(message: PlannedMessage | undefined): string[] {
  return componentsOf(message).flatMap((c) =>
    c.type === ComponentType.TextDisplay ? [c.content] : [],
  );
}

function namesOf(message: PlannedMessage | undefined): (string | null)[] {
  return message?.files.map(({ name }) => name) ?? [];
}

/** Everything Discord checks on a message, plus that each attachment is shown once. */
function expectAccepted(message: PlannedMessage): void {
  const components = allComponentsOf(message);
  const buttons = components.filter(({ type }) => type === ComponentType.ActionRow).length;
  expect(components.length + buttons + 1).toBeLessThanOrEqual(MAX_COMPONENTS_PER_MESSAGE);
  expect(message.files.length).toBeLessThanOrEqual(MAX_FILES_PER_MESSAGE);
  const text = measureTextBudget(
    components.flatMap((c) => (c.type === ComponentType.TextDisplay ? [c.content] : [])).join(""),
  );
  expect(text.chars).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
  expect(text.bytes).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
  const shown = components.flatMap((c) => {
    if (c.type === ComponentType.MediaGallery) return c.items.map(({ media }) => media.url);
    return c.type === ComponentType.File ? [c.file.url] : [];
  });
  expect(shown.toSorted()).toEqual(
    namesOf(message)
      .map((name) => `attachment://${name}`)
      .toSorted(),
  );
}

describe("groupArtifacts", () => {
  test("ten images share a message and the eleventh starts another", () => {
    const groups = groupArtifacts(Array.from({ length: 11 }, (_, i) => image(i)));
    expect(groups.map((group) => group.length)).toEqual([10, 1]);
  });

  test("splits by the total size and keeps the order", () => {
    const half = MAX_FILE_BYTES_PER_MESSAGE / 2;
    const groups = groupArtifacts([image(1, half), image(2, half), image(3, 1)]);
    expect(groups.map((group) => group.map(({ filename }) => filename))).toEqual([
      ["img_1_1.png", "img_1_2.png"],
      ["img_1_3.png"],
    ]);
  });

  test("images count as one component and each file as its own", () => {
    const room = { components: 2, files: 10, bytes: 1000 };
    const groups = groupArtifacts([image(1), image(2), file(1), file(2)], room);
    expect(groups.map((group) => group.length)).toEqual([3, 1]);
    expect(groupArtifacts([image(1)], { ...room, components: 0 })).toEqual([[], [image(1)]]);
  });

  test("an artifact larger than a message still gets a message of its own", () => {
    const groups = groupArtifacts([image(1), image(2, MAX_FILE_BYTES_PER_MESSAGE + 1), image(3)]);
    expect(groups.map((group) => group.length)).toEqual([1, 1, 1]);
  });
});

describe("planFinalMessages", () => {
  test("only the last message ends with the regenerate button", () => {
    const messages = plan("hello", { artifacts: Array.from({ length: 11 }, (_, i) => image(i)) });
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => componentsOf(m).at(-1)?.type === ComponentType.ActionRow)).toEqual([
      false,
      true,
    ]);
  });

  test("an answer without artifacts keeps one message per page", () => {
    const messages = plan("hello");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.files).toEqual([]);
    expect(messages[0]?.withoutFiles).toBeUndefined();
  });

  test("images go below the answer on its last page, before the warning and the footer", () => {
    const messages = plan("段落。\n\n".repeat(1500), {
      artifacts: [image(1), image(2)],
      warnings: ["画像を 1 枚生成できませんでした"],
      metadata: { showDetails: true, model: "demo" },
    });
    expect(messages.length).toBeGreaterThan(1);
    messages.forEach(expectAccepted);
    expect(messages.slice(0, -1).every((m) => m.files.length === 0)).toBe(true);
    const last = componentsOf(messages.at(-1));
    const gallery = last.findIndex((c) => c.type === ComponentType.MediaGallery);
    const warning = last.findIndex((c) => c.id === WARNING_COMPONENT_ID);
    expect(gallery).toBeGreaterThan(0);
    expect(warning).toBe(gallery + 1);
    expect(last[warning + 1]?.type).toBe(ComponentType.Separator);
    expect(
      messages.slice(0, -1).some((m) => componentsOf(m).some((c) => c.id === WARNING_COMPONENT_ID)),
    ).toBe(false);
  });

  test("an answer of images alone shows no placeholder text", () => {
    const [message] = plan("", { artifacts: [image(1)] });
    expect(textsOf(message)).toEqual([badgeText("demo")]);
    expect(namesOf(message)).toEqual(["img_1_1.png"]);
  });

  test("a page with the most thematic breaks still shows ten files under them", () => {
    const messages = plan(Array.from({ length: 16 }, (_, i) => `p${i}`).join("\n\n---\n\n"), {
      artifacts: Array.from({ length: 11 }, (_, i) => file(i)),
    });
    messages.forEach(expectAccepted);
    expect(messages.map((m) => m.files.length)).toEqual([10, 1]);
    expect(textsOf(messages[1]).join("")).not.toContain("p0");
  });

  describe("the calls of MCP tools", () => {
    const calls = (count: number, size: number, character = "あ"): UsedToolCall[] =>
      Array.from({ length: count }, (_, i) => ({
        name: `docs/${i}`,
        args: { q: `ARG${character.repeat(size)}` },
        result: `RES${character.repeat(size)}`,
      }));
    const itemsOf = (message: PlannedMessage | undefined) =>
      componentsOf(message).flatMap((c) =>
        c.type === ComponentType.Collapsible && c.id === REASONING_COMPONENT_ID
          ? c.items.map(({ label, components }) => ({
              label,
              text: components
                .flatMap((each) => (each.type === ComponentType.TextDisplay ? [each.content] : []))
                .join(""),
            }))
          : [],
      );

    test("open one by one below the reasoning, on the first page only", () => {
      const [first, second] = plan("長い答え。".repeat(1_000), {
        usedTools: [{ name: "docs/search", args: { q: "会議" }, result: "1 件" }],
        reasoning: { text: "調べる", model: "demo" },
      });
      expect(itemsOf(first)).toEqual([
        { label: "推論", text: "調べる" },
        {
          label: "docs/search",
          text: '引数\n```json\n{\n  "q": "会議"\n}\n```\n結果\n```\n1 件\n```',
        },
      ]);
      expect(second).toBeDefined();
      expect(itemsOf(second)).toEqual([]);
    });

    test("are there without a reasoning too", () => {
      const [first] = plan("答え", { usedTools: calls(2, 1) });
      expect(itemsOf(first).map(({ label }) => label)).toEqual(["docs/0", "docs/1"]);
    });

    test.each(["a", "あ", "`"])(
      "leave a page of %j that Discord accepts, whatever is beside them",
      (character) => {
        for (const count of [1, 9, 10])
          for (const answer of ["答え", "答え。\n\n---\n\n".repeat(20), "長い答え。".repeat(1_000)])
            for (const reasoning of [undefined, "短い", "考えた。".repeat(3_000)]) {
              const messages = plan(answer, {
                usedTools: calls(count, 5_000, character),
                searchLinks: ["- [a](<https://example.com/a>)"],
                ...(reasoning && { reasoning: { text: reasoning, model: "demo" } }),
              });
              messages.forEach(expectAccepted);
              const [first] = messages;
              if (!first) throw new Error("no page");
              const fallback = first.withoutFiles?.();
              // A long reasoning goes with a file, which may be refused.
              expect(fallback !== undefined).toBe((reasoning?.length ?? 0) > 1_000);
              for (const page of fallback ? [first, fallback] : [first]) {
                const items = itemsOf(page).filter(({ label }) => label !== "推論");
                expect(items).toHaveLength(Math.min(count, 9));
                // Every call shows some of both, and none leaves its code block open.
                for (const { label, text } of items) {
                  expect(text.match(/```/g)).toHaveLength(label.startsWith("ほか") ? 2 : 4);
                  if (label.startsWith("ほか")) expect(text).toContain("docs/9");
                  else expect(text).toMatch(/ARG[^R]*…[\s\S]*RES[^A]*…/);
                }
              }
            }
      },
    );

    test("leave a short reasoning whole, and a long one the rest of the page", () => {
      const reasoningOf = (text: string): string =>
        itemsOf(
          plan("答え", { usedTools: calls(9, 5_000, "a"), reasoning: { text, model: "demo" } })[0],
        )[0]?.text ?? "";
      expect(reasoningOf("x".repeat(2_000))).toBe("x".repeat(2_000));
      const cut = reasoningOf("x".repeat(9_000));
      expect(cut).toEndWith("…");
      expect(cut.length).toBeGreaterThan(2_500);
    });
  });

  test("reasoning.md takes one of the ten attachments of the page it is on", () => {
    const messages = plan("answer", {
      artifacts: Array.from({ length: 10 }, (_, i) => image(i)),
      reasoning: { text: "考えた。".repeat(3000), model: "demo" },
    });
    messages.forEach(expectAccepted);
    expect(namesOf(messages[0])[0]).toBe("reasoning.md");
    expect(messages.map((m) => m.files.length)).toEqual([10, 1]);
  });

  test("three of the largest images fill a page, and reasoning.md takes its share of the bytes", () => {
    const images = (count: number) =>
      Array.from({ length: count }, (_, i) => image(i, 8 * 1024 * 1024));
    expect(plan("answer", { artifacts: images(4) }).map((m) => m.files.length)).toEqual([3, 1]);
    const withReasoning = plan("answer", {
      artifacts: images(3),
      reasoning: { text: "考えた。".repeat(3000), model: "demo" },
    });
    expect(withReasoning.map((m) => m.files.length)).toEqual([3, 1]);
  });

  test("the page rebuilt after a refusal keeps the answer and the other warnings, and still fits", () => {
    // Every length up to a second page, so that one of them fills the last page to the byte.
    let rebuilt: PlannedMessage | undefined;
    for (let length = 2800; length <= 3010; length++) {
      const messages = plan("あ".repeat(length), {
        artifacts: [image(1)],
        warnings: ["画像を 1 枚生成できませんでした"],
      });
      rebuilt = messages.at(-1)?.withoutFiles?.();
      if (!rebuilt) throw new Error("expected a fallback");
      expectAccepted(rebuilt);
    }
    if (!rebuilt) throw new Error("expected a fallback");
    expect(rebuilt.files).toEqual([]);
    expect(rebuilt.withoutFiles).toBeUndefined();
    const text = textsOf(rebuilt).join("\n");
    expect(text).toContain("あああ");
    expect(text).toContain("画像を 1 枚生成できませんでした");
    expect(text).toContain(DISPLAY_FAILED_WARNING);
  });

  test("the budget keeps room for the warning a refusal adds, on top of the given ones", () => {
    const warnings = ["画像を 1 枚生成できませんでした"];
    const own = measureTextBudget(buildWarningText(warnings) ?? "");
    const all = measureTextBudget(buildWarningText([...warnings, DISPLAY_FAILED_WARNING]) ?? "");
    const base = finalPageReserve({ metadata });
    expect(finalPageReserve({ metadata, warnings }).chars).toBe(base.chars + own.chars);
    expect(finalPageReserve({ metadata, warnings, artifacts: [image(1)] })).toEqual({
      chars: base.chars + all.chars,
      bytes: base.bytes + all.bytes,
    });
  });
});

describe("planFinalMessages — search links", () => {
  const links = Array.from(
    { length: 5 },
    (_, i) => `- [${"題".repeat(80)} (example.com)](<https://example.com/${"p".repeat(120)}${i}>)`,
  );
  /** The pages that show the links, each with the place of the Collapsible on it. */
  const shownOn = (messages: PlannedMessage[]): [page: number, place: number][] =>
    messages.flatMap((message, page): [number, number][] => {
      const place = componentsOf(message).findIndex(({ id }) => id === SEARCH_LINKS_COMPONENT_ID);
      return place === -1 ? [] : [[page, place]];
    });

  test("are closed right below the answer, before the images", () => {
    const messages = plan("answer", { searchLinks: links, artifacts: [image(1)] });
    expect(messages).toHaveLength(1);
    expectAccepted(messages[0] as PlannedMessage);
    const components = componentsOf(messages[0]);
    expect(components.map(({ type }) => type).slice(0, 4)).toEqual([
      ComponentType.TextDisplay,
      ComponentType.TextDisplay,
      ComponentType.Collapsible,
      ComponentType.MediaGallery,
    ]);
    expect(components[2]).toEqual({
      type: ComponentType.Collapsible,
      id: SEARCH_LINKS_COMPONENT_ID,
      items: [
        {
          label: "検索結果 5 件",
          components: [{ type: ComponentType.TextDisplay, content: links.join("\n") }],
        },
      ],
    });
  });

  test("no links leave no Collapsible", () => {
    const messages = plan("answer", { searchLinks: [] });
    expect(messages.map((message) => textsOf(message).includes("answer"))).toEqual([true]);
    expect(shownOn(messages)).toEqual([]);
  });

  test("stay on the last page of the answer when images fill further messages", () => {
    const messages = plan("answer", {
      searchLinks: links,
      artifacts: Array.from({ length: 11 }, (_, i) => image(i)),
    });
    expect(messages).toHaveLength(2);
    expect(shownOn(messages)).toEqual([[0, 2]]);
  });

  test("get a page of their own, without a placeholder, only when the last page is too full", () => {
    let alone = 0;
    let beside = 0;
    for (let length = 1500; length <= 6200; length += 50) {
      const text = "あ".repeat(length);
      const without = plan(text).length;
      const messages = plan(text, { searchLinks: links });
      messages.forEach(expectAccepted);
      expect(shownOn(messages).map(([page]) => page)).toEqual([messages.length - 1]);
      expect(messages.flatMap(textsOf).join("").match(/あ/gu)).toHaveLength(length);
      expect(messages.flatMap(textsOf).join("")).not.toContain("応答なし");
      if (messages.length === without) beside += 1;
      else {
        expect(messages).toHaveLength(without + 1);
        expect(shownOn(messages)).toEqual([[without, 0]]);
        alone += 1;
      }
    }
    expect(alone).toBeGreaterThan(0);
    expect(beside).toBeGreaterThan(0);
  });

  test("share a single page with the reasoning, or leave it its room and go to the next", () => {
    const reasoning = { text: "考えた。".repeat(3000), model: "demo" };
    const pagesOf = (length: number): PlannedMessage[] => {
      const messages = plan("あ".repeat(length), { searchLinks: links, reasoning });
      messages.forEach(expectAccepted);
      const [first, ...rest] = messages;
      if (!first?.withoutFiles) throw new Error("no message to write when reasoning.md is refused");
      const refused = [first.withoutFiles(), ...rest];
      refused.forEach(expectAccepted);
      expect(shownOn(refused)).toEqual(shownOn(messages));
      const inside = allComponentsOf(messages[0]).flatMap((c) =>
        c.type === ComponentType.TextDisplay && c.content.startsWith("考えた") ? [c.content] : [],
      );
      expect(inside.join("").length).toBeGreaterThan(1000);
      return messages;
    };
    expect(pagesOf(100)).toHaveLength(1);
    expect(shownOn(pagesOf(100))).toEqual([[0, 3]]);
    expect(pagesOf(1200)).toHaveLength(2);
    expect(shownOn(pagesOf(1200))).toEqual([[1, 0]]);
  });

  test("their components are counted when files share the page", () => {
    const text = Array.from({ length: 16 }, (_, i) => `p${i}`).join("\n\n---\n\n");
    const messages = plan(text, {
      searchLinks: links,
      reasoning: { text: "考えた。".repeat(3000), model: "demo" },
      artifacts: Array.from({ length: 12 }, (_, i) => file(i)),
    });
    messages.forEach(expectAccepted);
    expect(messages.flatMap(namesOf)).toHaveLength(13);
  });

  test("their components are counted when formulas fill the page", () => {
    const text = Array.from({ length: 9 }, (_, i) => `t${i}\n$$x_${i}$$\nu${i}`).join(
      "\n\n---\n\n",
    );
    // Everything that can follow the answer is on the page, so its components are at the limit.
    const messages = planDrawn(text, {
      searchLinks: links,
      reasoning: { text: "考えた。".repeat(3000), model: "demo" },
      warnings: ["注意"],
      metadata: { showDetails: false, note: "note" },
      regenerateMessageId: "1",
    });
    messages.forEach(expectAccepted);
    expect(messages).toHaveLength(1);
    expect(shownOn(messages)).toHaveLength(1);
    // As many formulas are drawn as fit; the rest stay as text.
    const drawn = namesOf(messages[0]).filter((name) => name?.startsWith("math_")).length;
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan(9);
    expect(shapeOf(messages[0]).join("\n")).toContain("x_8");
  });

  test("the last links are left out when even an empty page cannot hold them all beside the footer", () => {
    const long = Array.from(
      { length: 5 },
      (_, i) =>
        `- [${"題".repeat(80)} (example.com)](<https://example.com/${"p".repeat(530)}${i}>)`,
    );
    const messages = plan("answer", {
      searchLinks: long,
      metadata: { showDetails: false, note: "n".repeat(850) },
    });
    messages.forEach(expectAccepted);
    expect(shownOn(messages)).toEqual([[1, 0]]);
    expect(componentsOf(messages[1])[0]).toMatchObject({
      items: [{ label: "検索結果 4 件", components: [{ content: long.slice(0, 4).join("\n") }] }],
    });
  });
});

describe("planFinalMessages — math images", () => {
  const badge = "**Model:** demo";
  const longReasoning = { text: "考える。".repeat(3000), model: "vendor/demo" };
  const formulas = (count: number): string =>
    Array.from({ length: count }, (_, i) => `式 ${i + 1}\n$$x_{${i + 1}}$$`).join("\n");

  test("each formula is a gallery of its own at its place in the answer", () => {
    const [message, ...rest] = planDrawn("上\n$$a$$\n$$b$$\n中\n---\n$$c$$\n下", {
      artifacts: [image(1)],
    });
    if (!message) throw new Error("no message");
    expect(rest).toHaveLength(0);
    expect(shapeOf(message)).toEqual([
      badge,
      "上",
      "[math_1_1.png: a]",
      "[math_1_2.png: b]",
      "中",
      "---",
      "[math_1_3.png: c]",
      "下",
      "[img_1_1.png: image 1]",
    ]);
    expect(namesOf(message)).toEqual([
      "math_1_1.png",
      "math_1_2.png",
      "math_1_3.png",
      "img_1_1.png",
    ]);
    expectAccepted(message);
  });

  test.each([
    ["math alone", "$$a$$", ["[math_1_1.png: a]"]],
    ["math at both ends", "$$a$$\n中\n$$b$$", ["[math_1_1.png: a]", "中", "[math_1_2.png: b]"]],
  ])("%s leaves no empty text and no placeholder", (_name, text, body) => {
    expect(shapeOf(planDrawn(text)[0])).toEqual([badge, ...body]);
  });

  test("reasoning.md comes first, then the formulas from the top, then what was generated", () => {
    const messages = planDrawn(formulas(10), { reasoning: longReasoning, artifacts: [image(1)] });
    expect(namesOf(messages[0])).toEqual([
      "reasoning.md",
      ...Array.from({ length: 9 }, (_, i) => `math_1_${i + 1}.png`),
    ]);
    expect(shapeOf(messages[0]).join("\n")).toContain("式 10\n```tex\nx_{10}\n```");
    expect(namesOf(messages[1])).toEqual(["img_1_1.png"]);
    expect(messages).toHaveLength(2);
    messages.forEach(expectAccepted);
  });

  test("what was generated takes only the room the formulas leave", () => {
    const messages = planDrawn(formulas(9), { artifacts: [image(1), image(2)] });
    expect(messages.map((message) => namesOf(message).slice(-1))).toEqual([
      ["img_1_1.png"],
      ["img_1_2.png"],
    ]);
    messages.forEach(expectAccepted);
  });

  test("a formula past the byte limit becomes a code block", () => {
    const [message] = planDrawn(formulas(5), {}, MAX_FILE_BYTES_PER_MESSAGE / 4);
    expect(namesOf(message)).toHaveLength(4);
    expect(textsOf(message).join("\n")).toContain("```tex\nx_{5}\n```");
  });

  test("a page never exceeds the component limit, whatever stands between its formulas", () => {
    let cutByComponents = 0;
    for (let breaks = 0; breaks <= 8; breaks++) {
      for (let count = 0; count <= 12; count++) {
        const text = `${formulas(count)}\n末尾${"\n---\n上\n$$y$$\n下".repeat(breaks)}`;
        for (const rest of [{}, { reasoning: longReasoning }]) {
          for (const message of planDrawn(text, { ...rest, artifacts: [file(1), image(1)] })) {
            expectAccepted(message);
            if (allComponentsOf(message).length + 1 > MAX_COMPONENTS_PER_MESSAGE - 4) {
              cutByComponents++;
            }
          }
        }
      }
    }
    expect(cutByComponents).toBeGreaterThan(0);
  });

  test("the page rebuilt after a refusal shows each formula as code in its place", () => {
    const [message] = planDrawn("上\n$$a$$\n中\n---\n$$b$$\n下");
    const rebuilt = message?.withoutFiles?.();
    expect(shapeOf(rebuilt)).toEqual([
      badge,
      "上\n```tex\na\n```\n中",
      "---",
      "```tex\nb\n```\n下",
    ]);
    expect(rebuilt?.files).toEqual([]);
    expect(rebuilt?.withoutFiles).toBeUndefined();
  });

  test.each([
    ["a short answer", "本文"],
    ["an answer that fills its pages", "漢字かな".repeat(2500)],
  ])("the page rebuilt after a refusal gives up reasoning.md too: %s", (_name, text) => {
    const [first] = plan(text, { reasoning: longReasoning });
    expect(namesOf(first)).toEqual(["reasoning.md"]);
    const rebuilt = first?.withoutFiles?.();
    if (!rebuilt) throw new Error("no rebuilt page");
    expect(rebuilt.files).toEqual([]);
    expect(allComponentsOf(rebuilt).some((c) => c.type === ComponentType.File)).toBe(false);
    expect(componentsOf(rebuilt)[1]).toMatchObject({
      type: ComponentType.Collapsible,
      items: [
        {
          description: "長いため途中までです。",
          components: [{ content: expect.stringMatching(/^考える。.*…$/u) }],
        },
      ],
    });
    expect(textsOf(rebuilt)).toContain(buildWarningText([REASONING_FILE_FAILED_WARNING]) ?? "");
    expectAccepted(rebuilt);
  });

  test("a first page without the answer or any reasoning shows no placeholder after a refusal", () => {
    // Both start with a link that is too long for the room, so neither has text on the first page.
    const link = (length: number): string => `https://example.com/${"a".repeat(length)}`;
    const [first, second] = plan(link(3000), {
      reasoning: { text: `${link(3900)} 考えた`, model: "demo" },
    });
    expect(textsOf(second).join("\n")).toContain(link(3000));
    expect(namesOf(first)).toEqual(["reasoning.md"]);
    const rebuilt = first?.withoutFiles?.();
    if (!rebuilt) throw new Error("no rebuilt page");
    expect(textsOf(rebuilt)).toEqual([
      badge,
      buildWarningText([REASONING_FILE_FAILED_WARNING]) ?? "",
      "ページ 1/2",
    ]);
    expectAccepted(rebuilt);
  });

  test("every loss of a refused page is named once", () => {
    const [message] = planDrawn("$$a$$", {
      reasoning: longReasoning,
      artifacts: [image(1)],
      warnings: ["ほかの警告"],
    });
    const rebuilt = message?.withoutFiles?.();
    if (!rebuilt) throw new Error("no rebuilt page");
    expect(textsOf(rebuilt)).toContain(
      buildWarningText(["ほかの警告", DISPLAY_FAILED_WARNING, REASONING_FILE_FAILED_WARNING]) ?? "",
    );
    expectAccepted(rebuilt);
  });
});
