import type { ConversationToolContext, MessageRefTarget } from "../llm/tools/registry";

/** Share CommonMark fence handling with thematic breaks; keep original line endings. */
export function transformOutsideCodeFences(
  text: string,
  transform: (text: string, offset: number) => string,
): string {
  let fence: { char: string; length: number } | undefined;
  let pending = "";
  let result = "";
  for (const { 0: line, index } of text.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.replace(/\r?\n$/u, ""));
    if (marker) {
      const [, run = "", rest = ""] = marker;
      if (!fence && !(run[0] === "`" && rest.includes("`"))) {
        result += transform(pending, index - pending.length);
        pending = "";
        fence = { char: run[0] ?? "", length: run.length };
        result += line;
        continue;
      }
      if (fence && run[0] === fence.char && run.length >= fence.length && rest.trim() === "") {
        fence = undefined;
        result += line;
        continue;
      }
    }
    if (fence) result += line;
    else pending += line;
  }
  return result + transform(pending, text.length - pending.length);
}

function isEscaped(text: string, cursor: number): boolean {
  let backslashes = 0;
  while (cursor > 0 && text[--cursor] === "\\") backslashes++;
  return backslashes % 2 === 1;
}

export function readMaskedLinkAt(
  text: string,
  cursor: number,
): { text: string; labelEnd: number } | undefined {
  if (text[cursor] === "[" && !isEscaped(text, cursor)) {
    let depth = 1;
    let end = cursor + 1;
    for (; end < text.length && depth > 0; end++) {
      if (text[end] === "\\") end++;
      else if (text[end] === "[") depth++;
      else if (text[end] === "]") depth--;
    }
    // Discord renders `[x](y)` as a link only when y is an http(s) URL, bare or
    // in `<>` as search results write it, and a URL holds no whitespace: a
    // missing `)` must not swallow a following code fence.
    if (depth === 0 && text[end] === "(" && /^<?https?:\/\//iu.test(text.slice(end + 1))) {
      const labelEnd = end - 1;
      depth = 1;
      for (end++; end < text.length && !/\s/u.test(text[end] ?? ""); end++) {
        if (text[end] === "\\") end++;
        else if (text[end] === "(") depth++;
        else if (text[end] === ")" && --depth === 0)
          return { text: text.slice(cursor, end + 1), labelEnd };
      }
    }
  }
  return undefined;
}

/** A custom emoji, mention, timestamp, or command link. */
export function readDiscordMarkupAt(text: string, cursor: number): string | undefined {
  if (text[cursor] !== "<") return undefined;
  return /^<(?:a?:\w{2,32}:\d{1,20}|[@#][!&]?\d+|t:\d+(?::[\w])?|\/[\w -]+:\d+)>/u.exec(
    text.slice(cursor),
  )?.[0];
}

/** A complete masked link (nested/escaped brackets allowed), URL, or autolink. */
export function readLinkAt(text: string, cursor: number): string | undefined {
  const masked = readMaskedLinkAt(text, cursor);
  if (masked) return masked.text;
  if (text[cursor] === "<") {
    const end = text.indexOf(">", cursor + 1);
    const target = text.slice(cursor + 1, end);
    if (
      end !== -1 &&
      (/^[a-z][a-z\d+.-]*:[^\s<>]*$/iu.test(target) || /^[^\s<>@]+@[^\s<>@]+$/u.test(target))
    ) {
      return text.slice(cursor, end + 1);
    }
  }
  if (cursor === 0 || !/[\w]/u.test(text[cursor - 1] ?? "")) {
    const url = /[a-z][a-z\d+.-]*:\/\/[^\s<>]+/iy;
    url.lastIndex = cursor;
    return url.exec(text)?.[0];
  }
  return undefined;
}

export interface MessageRefLink {
  /** The author as written in prose, to find it beside the ref. */
  name: string;
  /** `<author> の発言`, Markdown-escaped. */
  label: string;
  url: string;
}

/** Null for a number that no message has, and undefined for a ref to leave as written. */
export type ResolveMessageRef = (ref: string) => MessageRefLink | null | undefined;

/** The label of a link whose sentence already names the message's author. */
export const UNNAMED_REF_LABEL = "発言";

interface Segment {
  kind: "link" | "code" | "text" | "discord";
  text: string;
}

/** Splits text outside code fences into links, code spans, and the text between them. */
function segmentsOf(outside: string, protectDiscord = false): Segment[] {
  const segments: Segment[] = [];
  let text = "";
  const push = (kind: Segment["kind"], value: string): void => {
    if (text) segments.push({ kind: "text", text });
    text = "";
    segments.push({ kind, text: value });
  };
  for (let cursor = 0; cursor < outside.length; ) {
    const link = readLinkAt(outside, cursor);
    if (link) {
      push("link", link);
      cursor += link.length;
      continue;
    }
    const markup = protectDiscord ? readDiscordMarkupAt(outside, cursor) : undefined;
    if (markup) {
      push("discord", markup);
      cursor += markup.length;
      continue;
    }
    if (outside[cursor] === "`" && !isEscaped(outside, cursor)) {
      const run = /^`+/u.exec(outside.slice(cursor))?.[0] ?? "`";
      const runs = /`+/gu;
      runs.lastIndex = cursor + run.length;
      let closing = runs.exec(outside);
      while (closing && closing[0].length !== run.length) closing = runs.exec(outside);
      if (closing) {
        const end = closing.index + run.length;
        push("code", outside.slice(cursor, end));
        cursor = end;
        continue;
      }
      text += run;
      cursor += run.length;
      continue;
    }
    text += outside[cursor];
    cursor++;
  }
  if (text) segments.push({ kind: "text", text });
  return segments;
}

function sentenceAround(text: string, start: number, end: number): string {
  let from = 0;
  // A period may be followed by closing quotes or emphasis before the space.
  for (const match of text.slice(0, start).matchAll(/[。！？!?\n]|\.(?=["'”’」』»)*_~]*\s)/gu)) {
    from = match.index + match[0].length;
  }
  const next = /[。！？!?\n]|\.(?=["'”’」』»)*_~]*(?:\s|$))/u.exec(text.slice(end));
  return text.slice(from, next ? end + next.index : text.length);
}

/**
 * Models often name the author beside the ref (`[m2] で、田中さんの発言です`),
 * which with the author's label renders the name twice; instructions alone
 * did not stop it. The label is dropped rather than the prose, since telling
 * the model's naming apart from content would risk deleting the answer.
 * `prose` has links and code spans blanked out, so their punctuation ends no
 * sentence and a name inside them is not taken as written. A missed name (an
 * abbreviation's period, or punctuation in the name itself, ending the
 * sentence early) only keeps the label as it was.
 */
function namesAuthor(prose: string, start: number, end: number, name: string): boolean {
  // The model reads names with full-width parentheses (`authorNames`).
  const plain = (value: string): string => value.replace(/（/gu, "(").replace(/）/gu, ")");
  return (
    name.length > 0 &&
    plain(
      sentenceAround(prose, start, end)
        .replace(/\[(?:m\d+|current)\]/gu, "")
        .replace(/\\(.)/gu, "$1"),
    ).includes(plain(name))
  );
}

export function linkMessageRefs(text: string, resolve: ResolveMessageRef): string {
  return rewriteMessageRefs(text, resolve);
}

export interface TextReplacement {
  start: number;
  end: number;
  outputLength: number;
}

export interface LinkedMessageText {
  text: string;
  replacements: TextReplacement[];
}

export function linkMessageRefsWithPositions(
  text: string,
  resolve: ResolveMessageRef,
  replaceEmoji?: (text: string, cursor: number) => { length: number; markup: string } | undefined,
): LinkedMessageText {
  const replacements: TextReplacement[] = [];
  const linked = rewriteMessageRefs(text, resolve, replacements, replaceEmoji);
  return { text: linked, replacements };
}

function rewriteMessageRefs(
  text: string,
  resolve: ResolveMessageRef,
  replacements?: TextReplacement[],
  replaceEmoji?: (text: string, cursor: number) => { length: number; markup: string } | undefined,
): string {
  return transformOutsideCodeFences(text, (outside, outsideStart) => {
    const segments = segmentsOf(outside, replaceEmoji !== undefined);
    const prose = segments
      .map((segment) =>
        segment.kind === "text" ? segment.text : "\u0000".repeat(segment.text.length),
      )
      .join("");
    let result = "";
    let replacedEnd = -1;
    let offset = 0;
    const appendEmoji = (cursor: number, limit: number): number => {
      const emoji =
        outside[cursor] === ":" && !isEscaped(outside, cursor) && replaceEmoji?.(outside, cursor);
      if (!emoji || cursor + emoji.length > limit) return 0;
      result += emoji.markup;
      replacements?.push({
        start: outsideStart + cursor,
        end: outsideStart + cursor + emoji.length,
        outputLength: emoji.markup.length,
      });
      return emoji.length;
    };
    for (const segment of segments) {
      if (segment.kind !== "text") {
        const masked = replaceEmoji && segment.kind === "link" && readMaskedLinkAt(outside, offset);
        if (masked) {
          const label = outside.slice(offset + 1, masked.labelEnd);
          result += "[";
          let labelOffset = offset + 1;
          for (const part of segmentsOf(label, true)) {
            const end = labelOffset + part.text.length;
            if (part.kind === "text") {
              while (labelOffset < end) {
                const length = appendEmoji(labelOffset, end);
                if (length) labelOffset += length;
                else result += outside[labelOffset++];
              }
            } else {
              result += part.text;
              labelOffset = end;
            }
          }
          result += outside.slice(masked.labelEnd, offset + segment.text.length);
        } else {
          result += segment.text;
        }
        offset += segment.text.length;
        continue;
      }
      for (let index = 0; index < segment.text.length; ) {
        const cursor = offset + index;
        const emojiLength = appendEmoji(cursor, offset + segment.text.length);
        if (emojiLength) {
          index += emojiLength;
          continue;
        }
        if (outside[cursor] === "[" && !isEscaped(outside, cursor)) {
          const ref = /^\[(m\d+|current)\]/u.exec(segment.text.slice(index));
          const target = ref?.[1] ? resolve(ref[1]) : undefined;
          if (ref && target) {
            const outputStart = result.length;
            // `[m12][m13]` would otherwise render as one run of link text.
            if (replacedEnd === cursor) result += "、";
            const end = cursor + ref[0].length;
            const label = namesAuthor(prose, cursor, end, target.name)
              ? UNNAMED_REF_LABEL
              : target.label;
            result += `[${label}](${target.url})`;
            replacements?.push({
              start: outsideStart + cursor,
              end: outsideStart + end,
              outputLength: result.length - outputStart,
            });
            index += ref[0].length;
            replacedEnd = end;
            continue;
          }
          if (ref && target === null) {
            // The window heads each message with its number, and a model can go on with the next one.
            const heading =
              outside.slice(0, cursor).trim() === "" && outsideStart === 0
                ? /^\[m\d+\](?: assistant:[ \t]*|[ \t]*\n\s*)/u.exec(segment.text.slice(index))
                : null;
            const removed = (heading ?? ref)[0].length;
            const written = heading ? "" : UNNAMED_REF_LABEL;
            result += written;
            replacements?.push({
              start: outsideStart + cursor,
              end: outsideStart + cursor + removed,
              outputLength: written.length,
            });
            index += removed;
            continue;
          }
        }
        result += segment.text[index];
        index++;
      }
      offset += segment.text.length;
    }
    return result;
  });
}

/** `botName` labels the bot's own messages, which the window names `assistant`. */
export function createMessageRefResolver(
  guildId: string,
  context: ConversationToolContext,
  botName: string,
  current?: MessageRefTarget,
): ResolveMessageRef {
  return (ref) => {
    const target = ref === "current" ? current : context.describeMessageRef(ref);
    if (!target?.messageId) return ref === "current" ? undefined : null;
    const name = target.kind === "assistant" ? botName : target.author;
    return {
      name,
      label: `${name.replace(/[[\]*_`~|\\]/gu, "\\$&")} の発言`,
      url: `https://discord.com/channels/${guildId}/${target.channelId}/${target.messageId}`,
    };
  };
}
