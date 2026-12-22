import { readLinkAt, transformOutsideCodeFences } from "./messageRefLinks";

export type MathSegment =
  | { kind: "text"; text: string }
  | { kind: "inline" | "display"; tex: string };

interface MathSpan {
  kind: "inline" | "display";
  /** Trimmed; empty when the delimiters hold only whitespace. */
  tex: string;
  length: number;
}

/** The index of `close` in `text`, skipping backslash escapes, or -1 when it is not before `limit`. */
function findClosing(text: string, from: number, close: string, limit: number): number {
  for (let cursor = from; cursor + close.length <= limit; cursor++) {
    if (text.startsWith(close, cursor)) return cursor;
    if (text[cursor] === "\\") cursor++;
  }
  return -1;
}

function readMathAt(text: string, cursor: number, limit: number): MathSpan | undefined {
  const delimiter = /\$\$|\$|\\\[|\\\(/uy;
  delimiter.lastIndex = cursor;
  const open = delimiter.exec(text)?.[0];
  if (!open) return undefined;
  const close = open === "\\[" ? "\\]" : open === "\\(" ? "\\)" : open;
  const start = cursor + open.length;
  const end = findClosing(text, start, close, limit);
  if (end === -1) return undefined;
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
    const end = text.indexOf("||", cursor + 3);
    return end === -1 ? undefined : { end, resume: end + 2 };
  }
  const link = text[cursor] === "[" ? readLinkAt(text, cursor) : undefined;
  if (!link) return undefined;
  return { end: cursor + link.lastIndexOf("]("), resume: cursor + link.length };
}

/**
 * Splits an answer into prose, inline math, and display math. It runs once,
 * before anything else rewrites the text, so that later rewriting cannot
 * shift a formula's bounds. Joining line endings here keeps `\r` out of TeX.
 */
export function splitMathSegments(source: string): MathSegment[] {
  const text = source.replaceAll("\r\n", "\n");
  const segments: MathSegment[] = [];
  let flushed = 0;
  let insideUnclosedFence = false;

  const push = (start: number, span: MathSpan): void => {
    if (start > flushed) segments.push({ kind: "text", text: text.slice(flushed, start) });
    segments.push({ kind: span.kind, tex: span.tex });
    flushed = start + span.length;
  };

  transformOutsideCodeFences(text, (outside, offset) => {
    let enclosure: { end: number; resume: number } | undefined;
    for (let cursor = 0; cursor < outside.length && !insideUnclosedFence; ) {
      if (enclosure && cursor >= enclosure.end) {
        cursor = Math.max(cursor, enclosure.resume);
        enclosure = undefined;
        continue;
      }
      const math = readMathAt(outside, cursor, enclosure?.end ?? outside.length);
      if (math) {
        // An image or a code block would show a spoiler's content and break a link's label.
        if (math.tex && !(math.kind === "display" && enclosure)) push(offset + cursor, math);
        cursor += math.length;
        continue;
      }
      if (outside[cursor] === "\\" || outside.startsWith("$$", cursor)) {
        cursor += 2;
        continue;
      }
      if (outside[cursor] === "`") {
        const run = /^`+/u.exec(outside.slice(cursor))?.[0] ?? "`";
        const closing = new RegExp(`(?<!\`)${run}(?!\`)`, "gu");
        closing.lastIndex = cursor + run.length;
        const end = closing.exec(outside)?.index;
        // The page splitter reads an unclosed ``` as a fence running to the end.
        if (end === undefined && run.length >= 3) insideUnclosedFence = true;
        cursor = (end ?? cursor) + run.length;
        continue;
      }
      if (!enclosure) {
        enclosure = readEnclosureAt(outside, cursor);
        if (enclosure) {
          cursor += outside[cursor] === "[" ? 1 : 2;
          continue;
        }
      }
      cursor += readLinkAt(outside, cursor)?.length ?? 1;
    }
    return outside;
  });

  if (flushed < text.length) segments.push({ kind: "text", text: text.slice(flushed) });
  return segments;
}

/** Inline math as a code span that keeps any backticks in the TeX. */
export function inlineMathCode(tex: string): string {
  const content = tex.replace(/\s*\n\s*/gu, " ");
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/gu), ([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  // CommonMark strips the padding only when both ends have it.
  const pad = /^`|`$/u.test(content) ? " " : "";
  return `${fence}${pad}${content}${pad}${fence}`;
}
