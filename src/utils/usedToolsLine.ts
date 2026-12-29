const LABEL = "**使ったツール:** ";

/** The bot's own line in the reasoning. `names` are code spans without a backtick inside. */
export function usedToolsLine(names: readonly string[]): string {
  return `${LABEL}${names.join(", ")}`;
}

/** Whether the lines of `usedToolsLine` in `reasoning` hold every name; the model can write a name too. */
export function listsUsedTools(reasoning: string, names: readonly string[]): boolean {
  const lines = reasoning.split("\n").filter((line) => line.startsWith(LABEL));
  return names.every((name) => lines.some((line) => line.includes(name)));
}

/** Drops a name that the end of `text` splits, because the half of it would be outside of a code span. */
export function dropSplitTool(text: string): string {
  const line = text.slice(text.lastIndexOf("\n") + 1);
  const isSplit = line.startsWith(LABEL) && line.split("`").length % 2 === 0;
  return isSplit ? text.slice(0, text.lastIndexOf("`")) : text;
}
