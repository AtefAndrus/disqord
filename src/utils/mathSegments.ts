import {
  readDiscordMarkupAt,
  readLinkAt,
  readMaskedLinkAt,
  transformOutsideCodeFences,
} from "./messageRefLinks";

export type MathSegment =
  | { kind: "text"; text: string }
  | { kind: "inline" | "display"; tex: string };

interface MathSpan {
  kind: "inline" | "display";
  /** Trimmed; empty when the delimiters hold only whitespace. */
  tex: string;
  length: number;
}

interface CodeSpan {
  length: number;
  /** False for a run of backticks that nothing closes; `length` is then the run's. */
  closed: boolean;
  run: number;
}

function readCodeSpanAt(text: string, cursor: number): CodeSpan | undefined {
  if (text[cursor] !== "`") return undefined;
  const run = /^`+/u.exec(text.slice(cursor))?.[0] ?? "`";
  const closing = new RegExp(`(?<!\`)${run}(?!\`)`, "gu");
  closing.lastIndex = cursor + run.length;
  const end = closing.exec(text)?.index;
  return {
    length: (end ?? cursor) + run.length - cursor,
    closed: end !== undefined,
    run: run.length,
  };
}

/** The length of a link, mention, or code span at `cursor`, whose characters delimit nothing. */
function readOpaqueAt(text: string, cursor: number): number | undefined {
  const code = readCodeSpanAt(text, cursor);
  if (code?.closed) return code.length;
  return (readDiscordMarkupAt(text, cursor) ?? readLinkAt(text, cursor))?.length;
}

/** The index of `close` outside escapes, links, mentions, and code, or -1 when it is not before `limit`. */
function findClosing(text: string, from: number, close: string, limit: number): number {
  for (let cursor = from; cursor + close.length <= limit; ) {
    if (text.startsWith(close, cursor)) return cursor;
    // Bars right after a bare URL close the spoiler around it, though a URL may hold them.
    const isUrlInSpoiler = close === "||" && /[a-z]/iu.test(text[cursor] ?? "");
    const opaque = isUrlInSpoiler ? undefined : readOpaqueAt(text, cursor);
    // A lone `$` is often money, and a pair around a link would turn the link into code.
    if (opaque && close === "$") return -1;
    cursor += opaque ?? readCodeSpanAt(text, cursor)?.length ?? (text[cursor] === "\\" ? 2 : 1);
  }
  return -1;
}

function readMathAt(
  text: string,
  cursor: number,
  limit: number,
  unclosed: Map<string, number>,
): MathSpan | undefined {
  const delimiter = /\$\$|\$|\\\[|\\\(/uy;
  delimiter.lastIndex = cursor;
  const open = delimiter.exec(text)?.[0];
  if (!open) return undefined;
  const close = open === "\\[" ? "\\]" : open === "\\(" ? "\\)" : open;
  if ((unclosed.get(close) ?? 0) >= limit) return undefined;
  const start = cursor + open.length;
  const end = findClosing(text, start, close, limit);
  if (end === -1) {
    // Every later delimiter of the kind would search the same rest in vain. A `$` gives up early.
    if (close !== "$") unclosed.set(close, limit);
    return undefined;
  }
  const body = text.slice(start, end);
  // Pandoc's rules, which keep amounts such as `$5 と $10` as text.
  if (open === "$" && (/^\s|\s$|\n[^\S\n]*\n/u.test(body) || /\d/u.test(text[end + 1] ?? ""))) {
    return undefined;
  }
  return {
    kind: open === "$$" || open === "\\[" ? "display" : "inline",
    tex: body.trim(),
    length: end + close.length - cursor,
  };
}

/** Where the spoiler or link label opening at `cursor` ends, and where the text after it resumes. */
function readEnclosureAt(
  text: string,
  cursor: number,
): { end: number; resume: number } | undefined {
  if (text.startsWith("||", cursor)) {
    // A spoiler holds at least one character, so bars right after the opening ones are content.
    const start = cursor + (text.startsWith("||", cursor + 2) ? 3 : 2);
    const end = findClosing(text, start, "||", text.length);
    return end === -1 ? undefined : { end, resume: end + 2 };
  }
  const link = readMaskedLinkAt(text, cursor);
  return link && { end: link.labelEnd, resume: cursor + link.text.length };
}

interface FoundMath extends MathSpan {
  start: number;
  /** Inside a spoiler or a link's label. */
  enclosed: boolean;
}

function findMath(text: string): FoundMath[] {
  const spans: FoundMath[] = [];
  let insideUnclosedFence = false;
  let spoilerAcrossFence = false;
  let lastBars = -1;
  transformOutsideCodeFences(text, (outside, offset) => {
    const index = outside.lastIndexOf("||");
    if (index !== -1) lastBars = offset + index;
    return outside;
  });

  transformOutsideCodeFences(text, (outside, offset) => {
    const unclosed = new Map<string, number>();
    const toEnd = { end: outside.length, resume: outside.length };
    let enclosure: { end: number; resume: number } | undefined;
    if (spoilerAcrossFence) {
      const end = findClosing(outside, 0, "||", outside.length);
      spoilerAcrossFence = end === -1;
      enclosure = spoilerAcrossFence ? toEnd : { end, resume: end + 2 };
    }
    for (let cursor = 0; cursor < outside.length && !insideUnclosedFence; ) {
      if (enclosure && cursor >= enclosure.end) {
        cursor = Math.max(cursor, enclosure.resume);
        enclosure = undefined;
        continue;
      }
      const math = readMathAt(outside, cursor, enclosure?.end ?? outside.length, unclosed);
      if (math) {
        if (math.tex)
          spans.push({ ...math, start: offset + cursor, enclosed: enclosure !== undefined });
        cursor += math.length;
        continue;
      }
      if (outside[cursor] === "\\" || outside.startsWith("$$", cursor)) {
        cursor += 2;
        continue;
      }
      const code = readCodeSpanAt(outside, cursor);
      if (code) {
        // The page splitter reads an unclosed ``` as a fence running to the end.
        if (!code.closed && code.run >= 3) insideUnclosedFence = true;
        cursor += code.length;
        continue;
      }
      if (!enclosure) {
        enclosure = readEnclosureAt(outside, cursor);
        // A spoiler can hold a code block, which ends this piece of the text before the closing bars.
        if (!enclosure && outside.startsWith("||", cursor) && lastBars >= offset + outside.length) {
          spoilerAcrossFence = true;
          enclosure = toEnd;
        }
        if (enclosure) {
          cursor += outside[cursor] === "[" ? 1 : 2;
          continue;
        }
      }
      cursor += readOpaqueAt(outside, cursor) ?? 1;
    }
    return outside;
  });
  return spans;
}

/**
 * Splits an answer into prose, inline math, and display math. The paging works on
 * the result, so that its rewriting cannot shift a formula's bounds. Joining line
 * endings here keeps `\r` out of TeX.
 */
export function splitMathSegments(source: string): MathSegment[] {
  const text = source.replaceAll("\r\n", "\n");
  const segments: MathSegment[] = [];
  let flushed = 0;
  for (const { start, kind, tex, length, enclosed } of findMath(text)) {
    // An image or a code block would show a spoiler's content and break a link's label.
    if (kind === "display" && enclosed) continue;
    if (start > flushed) segments.push({ kind: "text", text: text.slice(flushed, start) });
    segments.push({ kind, tex });
    flushed = start + length;
  }
  if (flushed < text.length) segments.push({ kind: "text", text: text.slice(flushed) });
  return segments;
}

/**
 * Applies `rewrite` to the prose alone, so that `[m1]` or `:name:` inside TeX stays TeX.
 * Meanwhile an autolink, which the rewriting of links and emoji leaves alone, stands in
 * for each formula: rewriting the pieces apart would cut a link label that holds math.
 */
export function rewriteOutsideMath(source: string, rewrite: (text: string) => string): string {
  const formulas: string[] = [];
  let masked = "";
  let flushed = 0;
  for (const { start, length } of findMath(source)) {
    masked += `${source.slice(flushed, start)}<x:\uE001${formulas.length}>`;
    flushed = start + length;
    formulas.push(source.slice(start, flushed));
  }
  if (formulas.length === 0) return rewrite(source);
  return rewrite(masked + source.slice(flushed)).replace(
    /<x:\uE001(\d+)>/gu,
    (placeholder, index: string) => formulas[Number(index)] ?? placeholder,
  );
}

/** Inline math as a code span that keeps any backticks in the TeX. */
export function inlineMathCode(tex: string): string {
  const line = tex.replace(/\s*\n\s*/gu, " ");
  // Discord reads three backticks as a code block even within a line, so the fence is one or
  // two long, and a zero-width space breaks the pairs when the TeX holds both lengths.
  const hasSingle = /(?<!`)`(?!`)/u.test(line);
  const fence = hasSingle ? "``" : "`";
  const content = hasSingle ? line.replace(/(?<!`)``(?!`)/gu, "`\u200B`") : line;
  // Unlike CommonMark, Discord strips a space only at an end where a backtick follows it.
  const before = content.startsWith("`") ? " " : "";
  const after = content.endsWith("`") ? " " : "";
  return `${fence}${before}${content}${after}${fence}`;
}
