import { revealInvisible } from "./visibleText";

/** Without this, the text could end its code block, and what follows would be read as Markdown. */
export function breakFences(text: string): string {
  return text.replace(/`{3,}/gu, (ticks) => ticks.split("").join("\u200B"));
}

export function codeBlock(text: string, language = ""): string {
  return `\`\`\`${language}\n${breakFences(text) || " "}\n\`\`\``;
}

/** Names that an MCP server or a model chose, which could otherwise hold a mention or a link. */
export function codeSpan(name: string): string {
  return `\`${revealInvisible(name).replaceAll("`", "\\u0060")}\``;
}
