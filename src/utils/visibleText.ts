/** What a reader cannot see or would take for a plain space: a lone surrogate included, which cannot be sent. */
const INVISIBLE =
  /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{White_Space}]/gu;

/**
 * Writes the characters that a text could hide something with as `\u200b`.
 * For text that an MCP server or a model wrote and a user decides from.
 */
export function revealInvisible(text: string, options: { keepNewlines?: boolean } = {}): string {
  return text.replace(INVISIBLE, (character) => {
    if (character === " " || (character === "\n" && options.keepNewlines)) return character;
    const code = (character.codePointAt(0) ?? 0).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });
}
