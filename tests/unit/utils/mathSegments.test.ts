import { describe, expect, test } from "bun:test";
import {
  inlineMathCode,
  type MathSegment,
  splitMathSegments,
} from "../../../src/utils/mathSegments";

const text = (value: string): MathSegment => ({ kind: "text", text: value });
const inline = (tex: string): MathSegment => ({ kind: "inline", tex });
const display = (tex: string): MathSegment => ({ kind: "display", tex });

describe("splitMathSegments", () => {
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

  test("math does not run past the end of a spoiler or a link label", () => {
    const source = "||$a|| b$ [$a](https://e.test) b$";
    expect(splitMathSegments(source)).toEqual([text(source)]);
    expect(splitMathSegments("[$x$ $$y$$](https://e.test/$z$)")).toEqual([
      text("["),
      inline("x"),
      text(" $$y$$](https://e.test/$z$)"),
    ]);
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
    ["a``b`c", "```a``b`c```"],
    ["`a", "`` `a ``"],
    ["a`", "`` a` ``"],
  ])("%j becomes %j", (tex, code) => {
    expect(inlineMathCode(tex)).toBe(code);
  });
});
