import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  splitTextIntoMessages,
  THEMATIC_BREAK_MARK,
  ZERO_TEXT_BUDGET,
} from "../../../src/utils/chatContainerBuilder";
import {
  MATH_UNAVAILABLE_TEXT,
  type MathPagePart,
  placeMathImages,
  splitMathAsCode,
  splitMathIntoPages,
} from "../../../src/utils/mathPaging";

const pagesOf = (source: string): MathPagePart[][] =>
  splitMathIntoPages(source, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
const codeOf = (source: string): string[] =>
  splitMathAsCode(source, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
const block = (tex: string): string => `\`\`\`tex\n${tex}\n\`\`\``;
const math = (tex: string): MathPagePart => ({ kind: "math", tex, fallback: block(tex) });
const text = (value: string): MathPagePart => ({ kind: "text", text: value });
const allImages = (source: string): MathPagePart[][] =>
  pagesOf(source).map((page) => placeMathImages(page, () => true));

function isWithinBudget(page: string): boolean {
  const { chars, bytes } = measureTextBudget(page);
  return chars <= MAX_TOTAL_CHARS_PER_MESSAGE && bytes <= MAX_TOTAL_BYTES_PER_MESSAGE;
}

function expectWithinBudget(pages: string[]): void {
  expect(pages.filter((page) => !isWithinBudget(page))).toEqual([]);
}

describe("splitMathIntoPages", () => {
  test("keeps the order of text, math, and breaks, with inline math as code", () => {
    expect(allImages("速さ $v$ は\n$$\na\n$$\nです。\n\n---\n\n\\[b\\]")).toEqual([
      [text("速さ `v` は"), math("a"), text("です。\n"), { kind: "separator" }, math("b")],
    ]);
  });

  test("a break between two formulas is a separator", () => {
    expect(allImages("$$a$$\n---\n$$b$$")).toEqual([[math("a"), { kind: "separator" }, math("b")]]);
  });

  test("neither replaced inline math nor a normalized break moves the formulas after it", () => {
    expect(allImages("$x$ と $y$\r\n\r\n- - - - -\r\n\r\n$z$\r\n$$a$$\r\n終")).toEqual([
      [text("`x` と `y`\n"), { kind: "separator" }, text("\n`z`"), math("a"), text("終")],
    ]);
  });

  test.each([
    ["Multiply \\(x\\)\\(y\\) to get the area.", "Multiply `x` `y` to get the area."],
    ["\\(x\\)$y$\\(z\\)", "`x` `y` `z`"],
    ["`a`$x$`b`", "`a` `x` `b`"],
    ["$x$、$y$ と$z$", "`x`、`y` と`z`"],
  ])("keeps touching code spans apart in both paths: %s", (source, expected) => {
    expect(allImages(source)).toEqual([[text(expected)]]);
    expect(codeOf(source)).toEqual([expected]);
  });

  test("a formula alone or at either end leaves no empty text", () => {
    expect(allImages("$$a$$")).toEqual([[math("a")]]);
    expect(allImages("\n$$a$$\n文\n$$b$$\n")).toEqual([[math("a"), text("文"), math("b")]]);
    expect(allImages("$$a$$\n\n$$b$$")).toEqual([[math("a"), math("b")]]);
  });

  test("an answer without text has one page without parts", () => {
    expect(pagesOf("")).toEqual([[]]);
  });

  test("moves a formula that does not fit to the next page whole", () => {
    const source = `${"あ".repeat(2995)}\n$$${"x".repeat(100)}$$\n続き`;
    expect(allImages(source)).toEqual([
      [text(`${"あ".repeat(2995)}\n`)],
      [math("x".repeat(100)), text("続き")],
    ]);
  });

  test("moves inline code that does not fit to the next page whole", () => {
    const tex = "\\alpha + \\beta";
    const filler = "a".repeat(MAX_TOTAL_CHARS_PER_MESSAGE - 5);
    expect(codeOf(`${filler} $${tex}$ b`)).toEqual([`${filler} `, `\`${tex}\` b`]);
  });

  test("leaves the first page empty when the formula only fits a page without the reasoning", () => {
    const tex = "x".repeat(1000);
    const reserve = { chars: 3000, bytes: 3000 };
    expect(splitMathIntoPages(`$$${tex}$$`, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET, reserve)).toEqual([
      [],
      [math(tex)],
    ]);
  });

  test("writes TeX that would close the code block as a notice", () => {
    expect(pagesOf("$$a```b$$")).toEqual([
      [{ kind: "math", tex: "a```b", fallback: MATH_UNAVAILABLE_TEXT }],
    ]);
  });
});

describe("a formula larger than a page", () => {
  test("is split between lines into fenced blocks and never becomes an image", () => {
    const lines = Array.from(
      { length: 80 },
      (_, index) => `${String(index).padStart(3, "0")}${"x".repeat(97)}`,
    );
    const source = `前\n$$\n${lines.join("\n")}\n$$\n後`;
    const parts = allImages(source);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flat().every((part) => part.kind === "text")).toBe(true);
    const pages = codeOf(source);
    expectWithinBudget(pages);
    const blocks = pages.flatMap((page) =>
      Array.from(page.matchAll(/```tex\n([\s\S]*?)\n```/gu), (match) => match[1] ?? ""),
    );
    expect(blocks.flatMap((content) => content.split("\n"))).toEqual(lines);
  });

  test.each(["x", "あ", "𝑥"])("without line breaks is split between characters: %s", (char) => {
    const pages = codeOf(`$$${char.repeat(9_000)}$$`);
    expectWithinBudget(pages);
    for (const page of pages) expect(page.trim()).toMatch(/^```tex\n[^\n`]+\n```$/u);
    expect(pages.join("").replace(/```tex\n|\n```(?!tex)|\n/gu, "")).toBe(char.repeat(9_000));
  });

  test("becomes a code block when it was inline", () => {
    const pages = codeOf(`前 $${"x".repeat(5_000)}$ 後`);
    expectWithinBudget(pages);
    expect(pages[0]).toStartWith("前 \n");
    expect(pages.join("")).toContain("```tex\nxxx");
  });
});

describe("placeMathImages", () => {
  test("puts a formula without an image on its own lines in the text around it", () => {
    const [page = []] = pagesOf("前 $$a$$ 中\n$$b$$ 後");
    expect(placeMathImages(page, () => false)).toEqual([
      text(`前 \n${block("a")}\n 中\n${block("b")}\n 後`),
    ]);
    expect(placeMathImages(page, (part) => part.tex === "b")).toEqual([
      text(`前 \n${block("a")}\n 中`),
      math("b"),
      text(" 後"),
    ]);
  });

  test("keeps many formulas without images in one text", () => {
    const [page = []] = pagesOf(Array.from({ length: 60 }, () => "$$a$$").join("\n"));
    expect(placeMathImages(page, () => false)).toHaveLength(1);
  });
});

describe("splitMathAsCode", () => {
  test("rewrites every formula and keeps breaks for the page builder", () => {
    expect(codeOf("$x$\n---\n$$a$$\n$$未完")).toEqual([
      `\`x\`\n${THEMATIC_BREAK_MARK}\n${block("a")}\n$$未完`,
    ]);
  });

  test("pages an answer without math as the ordinary splitter does", () => {
    const source = "# 見出し\n\n段落 [a](https://e.test) $5\n\n```js\nlet a;\n```\n---\n".repeat(
      200,
    );
    expect(codeOf(source)).toEqual(
      splitTextIntoMessages(source, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET),
    );
  });

  test("leaves TeX as written when the splitter cuts it inside a fence it thinks is open", () => {
    // The scanner closes the span at the last run; the splitter at the first three of four backticks.
    const source = `\`\`\`a\`\`\`\` b\`\`\` ${"あ".repeat(2975)}$$${"x".repeat(60)}$$`;
    const pages = codeOf(source);
    expectWithinBudget(pages);
    expect(pages.join("")).not.toContain("\uE001");
    expect(pages.join("")).not.toContain("```tex");
    // The splitter closes and reopens the fence at the cut, which adds these to the TeX.
    expect(pages.join("").replace(/\n|```\w*/gu, "")).toContain(`$$${"x".repeat(60)}$$`);
  });

  test("never exceeds the budget or leaks a placeholder", () => {
    const piece = fc.oneof(
      fc.constantFrom("$x$", "$$a$$", "\\[b\\]", "\n---\n", "\n", " ", "`c`", "```\nd\n```\n"),
      fc.constantFrom(
        "```",
        "$$",
        "$",
        "`",
        "\\",
        "[f](https://e.test/$g$)",
        "<",
        "||",
        "||e||",
        "\\(x\\)",
      ),
      fc.integer({ min: 1, max: 1500 }).map((length) => "あ".repeat(length)),
      fc.integer({ min: 1, max: 1500 }).map((length) => `$$${"y".repeat(length)}$$`),
      fc.integer({ min: 1, max: 700 }).map((length) => `$${"ω`".repeat(length)}z$`),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 25 }), (pieces) => {
        const source = pieces.join("");
        const pages = codeOf(source);
        // An unclosed fence before a long line already overflows the ordinary splitter.
        const plain = splitTextIntoMessages(source, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
        if (plain.every(isWithinBudget)) expectWithinBudget(pages);
        expect(pages.join("")).not.toContain("\uE001");
        const parts = pagesOf(source);
        expect(parts).toHaveLength(pages.length);
        expect(JSON.stringify(parts)).not.toContain("\uE001");
      }),
      { numRuns: 200 },
    );
  });
});
