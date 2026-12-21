const DISCORD_MESSAGE_LIMIT = 2000;

function countEdgeNewlines(text: string, fromEnd: boolean): number {
  const match = fromEnd ? /\n*$/.exec(text) : /^\n*/.exec(text);
  return match ? match[0].length : 0;
}

/**
 * The newlines to put between two separately generated pieces of a reply
 * (the text a model writes before a tool runs and the text after it), so
 * that a heading or list at the start of `after` is still parsed as one.
 * Nothing is added while `after` is still empty or when `before` holds only
 * whitespace, and newlines either side already has count towards the blank
 * line.
 */
export function paragraphBreakBetween(before: string, after: string): string {
  if (after.length === 0 || before.trim().length === 0) return "";
  const existing = countEdgeNewlines(before, true) + countEdgeNewlines(after, false);
  return "\n".repeat(Math.max(0, 2 - existing));
}

export function splitIntoChunks(content: string): string[] {
  if (content.length <= DISCORD_MESSAGE_LIMIT) {
    return [content];
  }

  const chunks: string[] = [];
  let pointer = 0;

  while (pointer < content.length) {
    chunks.push(content.slice(pointer, pointer + DISCORD_MESSAGE_LIMIT));
    pointer += DISCORD_MESSAGE_LIMIT;
  }

  return chunks;
}
