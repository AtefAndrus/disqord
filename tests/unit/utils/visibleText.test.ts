import { describe, expect, test } from "bun:test";
import { revealInvisible } from "../../../src/utils/visibleText";

describe("revealInvisible", () => {
  test("leaves readable text as it is", () => {
    const text = 'search_docs の引数: {"q": "日本語 😀"}';
    expect(revealInvisible(text)).toBe(text);
  });

  test.each([
    ["zero width space", "\u200b", "\\u200b"],
    ["right-to-left override", "\u202e", "\\u202e"],
    ["soft hyphen", "\u00ad", "\\u00ad"],
    ["Hangul filler", "\u3164", "\\u3164"],
    ["variation selector", "\ufe0f", "\\ufe0f"],
    ["tag character", "\u{e0041}", "\\u{e0041}"],
    ["escape", "\u001b", "\\u001b"],
    ["line separator", "\u2028", "\\u2028"],
    ["no-break space", "\u00a0", "\\u00a0"],
    ["ideographic space", "\u3000", "\\u3000"],
    ["Braille blank", "\u2800", "\\u2800"],
    ["lone surrogate", "\ud800", "\\ud800"],
    ["tab", "\t", "\\u0009"],
    ["newline", "\n", "\\u000a"],
  ])("writes out a %s", (_name, character, shown) => {
    expect(revealInvisible(`a${character}b`)).toBe(`a${shown}b`);
  });

  test("keeps newlines only when asked, and never a carriage return", () => {
    expect(revealInvisible("a\r\nb", { keepNewlines: true })).toBe("a\\u000d\nb");
  });
});
