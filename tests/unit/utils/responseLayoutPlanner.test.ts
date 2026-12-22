import { describe, expect, test } from "bun:test";
import { ComponentType } from "discord.js";
import type { ResponseArtifact } from "../../../src/types";
import {
  badgeText,
  buildWarningText,
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  reasoningReserve,
  splitTextIntoMessages,
  WARNING_COMPONENT_ID,
} from "../../../src/utils/chatContainerBuilder";
import {
  DISPLAY_FAILED_WARNING,
  finalPageReserve,
  groupArtifacts,
  MAX_COMPONENTS_PER_MESSAGE,
  MAX_FILE_BYTES_PER_MESSAGE,
  MAX_FILES_PER_MESSAGE,
  type PlannedMessage,
  planFinalMessages,
  type ResponseLayoutInput,
} from "../../../src/utils/responseLayoutPlanner";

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
  const input = { metadata, ...rest };
  const pages = splitTextIntoMessages(
    text,
    measureTextBudget(badgeText("demo")),
    finalPageReserve(input),
    input.reasoning ? reasoningReserve(input.reasoning.text) : undefined,
  );
  return planFinalMessages({
    pages,
    modelName: "demo",
    color: 1,
    regenerateMessageId: "1",
    ...input,
  });
}

function componentsOf(message: PlannedMessage | undefined) {
  return message?.container.toJSON().components ?? [];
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
  const components = componentsOf(message);
  const buttons = components.filter(({ type }) => type === ComponentType.ActionRow).length;
  expect(components.length + buttons + 1).toBeLessThanOrEqual(MAX_COMPONENTS_PER_MESSAGE);
  expect(message.files.length).toBeLessThanOrEqual(MAX_FILES_PER_MESSAGE);
  const text = measureTextBudget(textsOf(message).join(""));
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
    expect(messages[0]?.withoutArtifacts).toBeUndefined();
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
      rebuilt = messages.at(-1)?.withoutArtifacts?.();
      if (!rebuilt) throw new Error("expected a fallback");
      expectAccepted(rebuilt);
    }
    if (!rebuilt) throw new Error("expected a fallback");
    expect(rebuilt.files).toEqual([]);
    expect(rebuilt.withoutArtifacts).toBeUndefined();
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
