import { describe, expect, test } from "bun:test";
import {
  inlineMathCode,
  type MathSegment,
  rewriteOutsideMath,
  splitMathSegments,
} from "../../../src/utils/mathSegments";
import { linkMessageRefsWithPositions } from "../../../src/utils/messageRefLinks";

const text = (value: string): MathSegment => ({ kind: "text", text: value });
const inline = (tex: string): MathSegment => ({ kind: "inline", tex });
const display = (tex: string): MathSegment => ({ kind: "display", tex });

describe("splitMathSegments", () => {
  test("rejects inline math across a line containing only spaces", () => {
    expect(splitMathSegments("$a\n  \nb$")).toEqual([text("$a\n  \nb$")]);
  });
  test("splits prose, inline math, and display math", () => {
    expect(splitMathSegments("式 $x$ と \\( y \\)。\n$$\na+b\n$$\n\\[c\\] 終")).toEqual([
      text("式 "),
      inline("x"),
      text(" と "),
      inline("y"),
      text("。\n"),
      display("a+b"),
      text("\n"),
      display("c"),
      text(" 終"),
    ]);
  });

  test.each([
    ["a fenced code block", "```\n$$x$$ と $y$\n```"],
    ["a tilde fence", "~~~\n$$x$$\n~~~"],
    ["an unclosed fence", "```sh\necho $$\n$$x$$"],
    ["a fence that opens in the middle of a line", "例: ```\n$$x$$\n```"],
    ["an unclosed ``` in the middle of a line", "例 ``` と\n$$x$$ と $y$"],
    ["an indented fence", "- a\n     ```\n     $$x$$\n     ```"],
    ["inline code", "`$x$` と ``$$y$$ ` ``"],
    ["an autolink", "<https://e.test/$a$>"],
    ["a link target", "[見出し](https://e.test/$a$) と [b](<https://e.test/$$a$$>)"],
    ["a bare URL", "https://e.test/$a$/$$b$$ 参照"],
    ["escaped delimiters", "\\$x\\$ と \\\\[x\\\\] と \\\\(y\\\\)"],
    ["an unclosed delimiter", "$$a+b と \\[c と \\(d"],
    ["blank display math", "$$$$ と \\[ \\] と $$ \n $$"],
    ["amounts of money", "$5 と $10、$5から$10"],
    ["a $ after a space", "$x $ と $ y$"],
    ["a $ pair across a blank line", "$x\n\ny$"],
    [
      "an amount before a $ in a masked link",
      "The tier costs $5. See [API docs](<https://example.com/items?$select=name>) for details.",
    ],
    ["an amount before a $ in a bare URL", "It costs $5: https://e.test/?a=$select=name"],
    ["an amount before a $ in an autolink", "It costs $5: <https://e.test/?$select=name>"],
    ["an amount before a $ in inline code", "It costs $5, so set `a$b`"],
    ["an amount before a $ in a link label", "It costs $5: [a$b](https://e.test)"],
    ["a $ pair around a mention", "It costs $5 <@123>, not$"],
    ["display math that only closes in inline code", "$$a と `b$$`"],
    ["display math that only closes in a link", "\\[a と [b](https://e.test/\\])"],
  ])("leaves %s as text", (_name, source) => {
    expect(splitMathSegments(source)).toEqual([text(source)]);
  });

  test("reads a number between $ as math", () => {
    expect(splitMathSegments("$2+2$")).toEqual([inline("2+2")]);
  });

  test("an amount does not hide the math after it", () => {
    expect(splitMathSegments("$5 と $x$")).toEqual([text("$5 と "), inline("x")]);
  });

  test("skips escapes and row breaks when looking for the closing delimiter", () => {
    expect(splitMathSegments("$$a\\$$$ \\[a\\\\[2pt]b\\] \\\\\\(c\\)")).toEqual([
      display("a\\$"),
      text(" "),
      display("a\\\\[2pt]b"),
      text(" \\\\"),
      inline("c"),
    ]);
  });

  test("a link target ends at its parenthesis", () => {
    expect(splitMathSegments("[参考](https://e.test)$x$")).toEqual([
      text("[参考](https://e.test)"),
      inline("x"),
    ]);
  });

  test("a spoiler keeps display math as text and still turns inline math into code", () => {
    expect(splitMathSegments("||答え $x$ $$y$$ \\[z\\]|| $$w$$")).toEqual([
      text("||答え "),
      inline("x"),
      text(" $$y$$ \\[z\\]|| "),
      display("w"),
    ]);
  });

  test("an escaped bar does not close a spoiler", () => {
    const source = "||The escaped delimiter is \\|| and the answer is $$x+1$$||";
    expect(splitMathSegments(`${source} $$y$$`)).toEqual([text(`${source} `), display("y")]);
  });

  test("an escaped bar or bracket opens nothing", () => {
    expect(splitMathSegments("\\||$$x$$ と \\[$$y$$](https://e.test)")).toEqual([
      text("\\||"),
      display("x"),
      text(" と \\["),
      display("y"),
      text("](https://e.test)"),
    ]);
  });

  test.each([
    ["bars in inline code", "||`a||b` $$x$$||"],
    ["bars at its start", "||||a $$x$$||"],
    ["a code block in it", "||例\n```\na\n```\n$$x$$||"],
    ["two code blocks in it", "||例\n```\na\n```\nb\n```\nc\n```\n$$x$$||"],
    ["an earlier spoiler around a URL", "||https://e.test|| と ||$$x$$||"],
    ["an unclosed longer run of backticks", "||``` a `` b||`` $$x$$||"],
  ])("a spoiler hides its display math after %s", (_name, source) => {
    expect(splitMathSegments(source)).toEqual([text(source)]);
  });

  test("a closing delimiter inside a link or code is skipped", () => {
    expect(splitMathSegments("$$a `$$` b$$ \\(c <https://e.test/\\)> d\\)")).toEqual([
      display("a `$$` b"),
      text(" "),
      inline("c <https://e.test/\\)> d"),
    ]);
  });

  test("math does not run past the end of a spoiler or a link label", () => {
    const source = "||$a|| b$ [$a](https://e.test) b$";
    expect(splitMathSegments(source)).toEqual([text(source)]);
    expect(splitMathSegments("[$x$ $$y$$](https://e.test/$z$)")).toEqual([
      text("["),
      inline("x"),
      text(" $$y$$](https://e.test/$z$)"),
    ]);
  });

  test.each([
    ["the spoiler around a code block closed", "||a\n```\nb\n```\nc|| $$x$$"],
    ["bars that nothing closes outside the code", "a || b\n```\nc || d\n```\n$$x$$"],
  ])("display math is drawn after %s", (_name, source) => {
    expect(splitMathSegments(source).at(-1)).toEqual(display("x"));
  });

  test("bars inside math do not open a spoiler", () => {
    expect(splitMathSegments("$||x||$ と $$||y||$$")).toEqual([
      inline("||x||"),
      text(" と "),
      display("||y||"),
    ]);
  });

  test("keeps carriage returns out of TeX", () => {
    expect(splitMathSegments("a\r\n$$b\r\nc$$")).toEqual([text("a\n"), display("b\nc")]);
  });
});

describe("inlineMathCode", () => {
  test.each([
    ["x^2", "`x^2`"],
    ["a\n  + b", "`a + b`"],
    ["a`b", "``a`b``"],
    ["a``b", "`a``b`"],
    ["a``b`c", "``a`\u200B`b`c``"],
    ["a``b`c``d", "``a`\u200B`b`c`\u200B`d``"],
    ["a```b`c", "``a```b`c``"],
    ["`a", "`` `a``"],
    ["a`", "``a` ``"],
    ["`a`", "`` `a` ``"],
  ])("%j becomes %j", (tex, code) => {
    expect(inlineMathCode(tex)).toBe(code);
  });
});

describe("rewriteOutsideMath", () => {
  const rewrite = (text: string): string =>
    linkMessageRefsWithPositions(
      text,
      (ref) =>
        ref === "m1"
          ? { name: "a", label: "a の発言", url: "https://discord.com/channels/1/2/3" }
          : undefined,
      (source, cursor) =>
        source.startsWith(":ok:", cursor) ? { length: 4, markup: "<:ok:1>" } : undefined,
    ).text;

  test("rewrites the prose and leaves the TeX as written", () => {
    const math = "$$a_{[m1]} :ok:$$ と \\(b:ok:\\)";
    expect(rewriteOutsideMath(`:ok: ${math} :ok:`, rewrite)).toBe(`<:ok:1> ${math} <:ok:1>`);
  });

  test("a link whose label holds math is still one link", () => {
    const link = "[$x$ :ok:](https://example.com/:ok:)";
    expect(rewriteOutsideMath(link, rewrite)).toBe("[$x$ <:ok:1>](https://example.com/:ok:)");
  });

  test.each([
    ["a message number in a spoiler", "||$$a_{[m1]}$$||"],
    ["a shortcode in a spoiler", "||\\[a :ok: b\\]||"],
    ["a message number in a link's label", "[$$a_{[m1]}$$](https://example.com/)"],
    ["a shortcode in a link's label", "[$$a :ok: b$$](https://example.com/)"],
  ])("leaves display math that stays text as written: %s", (_name, enclosed) => {
    expect(rewriteOutsideMath(enclosed, rewrite)).toBe(enclosed);
    expect(rewriteOutsideMath(`:ok: ${enclosed} :ok:`, rewrite)).toBe(
      `<:ok:1> ${enclosed} <:ok:1>`,
    );
  });

  test("the prose beside math in a spoiler is still rewritten", () => {
    expect(rewriteOutsideMath("||[m1] :ok: $$[m1]$$||", rewrite)).toBe(
      `||${rewrite("[m1] :ok:")} $$[m1]$$||`,
    );
  });

  test("text without math goes through unchanged", () => {
    expect(rewriteOutsideMath("$5 と `$x$` :ok:", rewrite)).toBe("$5 と `$x$` <:ok:1>");
  });
});
