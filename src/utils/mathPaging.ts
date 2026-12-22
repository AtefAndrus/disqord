import type { ResponseArtifact } from "../types";
import {
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  splitAtThematicBreaks,
  splitTextByCharsAndBytes,
  splitTextIntoMessages,
  type TextBudget,
} from "./chatContainerBuilder";
import { inlineMathCode, splitMathSegments } from "./mathSegments";

export const MATH_UNAVAILABLE_TEXT = "数式を表示できませんでした";

export type MathPagePart =
  | { kind: "text"; text: string }
  | { kind: "separator" }
  /** `fallback` is what the page budget counted, so it always fits in place of the image. */
  | { kind: "math"; tex: string; fallback: string; image?: ResponseArtifact };

export type MathPart = Extract<MathPagePart, { kind: "math" }>;
/** Text that must stay on one page; without `tex` it is never an image. */
interface Atom {
  text: string;
  tex?: string;
}

interface AtomPages {
  pages: string[];
  atoms: Atom[];
}

const PLACEHOLDER = /<x:\uE001+x*>/gu;

/**
 * Stands in for an atom while the text is paged. It has the form of an autolink,
 * which the page splitter never cuts, and costs at least as much of the page
 * budget as the atom does.
 */
function placeholderFor(text: string): string {
  const { chars, bytes } = measureTextBudget(text);
  const wide = Math.max(1, Math.ceil((bytes - chars) / 2));
  return `<x:${"\uE001".repeat(wide)}${"x".repeat(Math.max(0, chars - 4 - wide))}>`;
}

function codeBlock(tex: string): string {
  return tex.includes("```") ? MATH_UNAVAILABLE_TEXT : `\`\`\`tex\n${tex}\n\`\`\``;
}

function splitTex(tex: string, limit: TextBudget): string[] {
  const overhead = measureTextBudget(placeholderFor(codeBlock("")));
  const maxChars = Math.max(1, limit.chars - overhead.chars);
  const maxBytes = Math.max(1, limit.bytes - overhead.bytes);
  const chunks: string[] = [];
  let current: string | undefined;
  for (const line of tex.split("\n")) {
    for (const piece of line ? splitTextByCharsAndBytes(line, maxChars, maxBytes) : [""]) {
      const joined: string = current === undefined ? piece : `${current}\n${piece}`;
      const budget = measureTextBudget(joined);
      if (budget.chars <= maxChars && budget.bytes <= maxBytes) {
        current = joined;
      } else {
        if (current !== undefined) chunks.push(current);
        current = piece;
      }
    }
  }
  return current === undefined ? chunks : [...chunks, current];
}

function pageAtoms(
  source: string,
  badge: TextBudget,
  footer: TextBudget,
  firstPageReserve?: TextBudget,
): AtomPages {
  const limit: TextBudget = {
    chars: MAX_TOTAL_CHARS_PER_MESSAGE - badge.chars - footer.chars,
    bytes: MAX_TOTAL_BYTES_PER_MESSAGE - badge.bytes - footer.bytes,
  };
  const withinLimit = (text: string): boolean => {
    const { chars, bytes } = measureTextBudget(text);
    return chars <= limit.chars && bytes <= limit.bytes;
  };
  const fits = (text: string): boolean => withinLimit(placeholderFor(text));
  const atoms: Atom[] = [];
  let text = "";
  let afterBlock = false;
  let afterCode = false;
  const append = (addition: string): void => {
    if (afterBlock && !addition.startsWith("\n")) text += "\n";
    // Backticks that touch join into one run, which breaks both code spans.
    if (afterCode && addition.startsWith("`")) text += " ";
    afterBlock = false;
    afterCode = false;
    text += addition;
  };
  const appendBlock = (atom: Atom): void => {
    append("");
    if (text && !text.endsWith("\n")) text += "\n";
    atoms.push(atom);
    text += placeholderFor(atom.text);
    afterBlock = true;
  };

  for (const segment of splitMathSegments(source)) {
    if (segment.kind === "text") {
      append(segment.text);
      continue;
    }
    if (segment.kind === "inline") {
      const code = inlineMathCode(segment.tex);
      if (fits(code)) {
        const touchesCode = afterCode || text.endsWith("`");
        append(`${touchesCode ? " " : ""}${placeholderFor(code)}`);
        afterCode = true;
        atoms.push({ text: code });
        continue;
      }
    }
    const block = codeBlock(segment.tex);
    if (fits(block)) {
      appendBlock({ text: block, tex: segment.tex });
    } else {
      for (const chunk of splitTex(segment.tex, limit)) appendBlock({ text: codeBlock(chunk) });
    }
  }

  const split = (body: string): string[] =>
    splitTextIntoMessages(body, badge, footer, firstPageReserve).filter(
      // The line break after a block that fills its page would be a page of its own.
      (page, index) => index === 0 || page.trim(),
    );
  const pages = split(text);
  const placed = pages.reduce((sum, page) => sum + (page.match(PLACEHOLDER)?.length ?? 0), 0);
  // The scanner and the page splitter read some malformed fences differently, and one
  // the splitter thinks is open can cut a placeholder or overflow a page. The TeX then
  // stays as written.
  return placed === atoms.length && pages.every(withinLimit)
    ? { pages, atoms }
    : { pages: split(source), atoms: [] };
}

function appendText(parts: MathPagePart[], text: string): void {
  const last = parts.at(-1);
  if (last?.kind === "text") last.text += text;
  else if (text) parts.push({ kind: "text", text });
}

/**
 * Splits an answer into pages that never cut a formula. Every page fits the
 * message budget whichever of its formulas `placeMathImages` turns into images.
 * An empty page (no text, or a first page left to the reasoning) has no parts.
 */
export function splitMathIntoPages(
  source: string,
  badge: TextBudget,
  footer: TextBudget,
  firstPageReserve?: TextBudget,
): MathPagePart[][] {
  const { pages, atoms } = pageAtoms(source, badge, footer, firstPageReserve);
  let next = 0;
  return pages.map((page) => {
    const parts: MathPagePart[] = [];
    if (!page.trim()) return parts;
    for (const [index, segment] of splitAtThematicBreaks(page).entries()) {
      if (index > 0) parts.push({ kind: "separator" });
      let cursor = 0;
      for (const match of atoms.length > 0 ? segment.matchAll(PLACEHOLDER) : []) {
        appendText(parts, segment.slice(cursor, match.index));
        cursor = match.index + match[0].length;
        const atom = atoms[next++];
        if (atom?.tex !== undefined) {
          parts.push({ kind: "math", tex: atom.tex, fallback: atom.text });
        } else {
          appendText(parts, atom?.text ?? "");
        }
      }
      appendText(parts, segment.slice(cursor));
    }
    return parts;
  });
}

/** The text of a page when none of its math is an image: what the page budget counted. */
export function pageTextOf(parts: readonly MathPagePart[]): string {
  return parts
    .map((part) => (part.kind === "text" ? part.text : part.kind === "math" ? part.fallback : ""))
    .join("");
}

/**
 * Settles one page once it is known which formulas have an image. The others
 * join the text around them as code blocks, so that a page full of formulas
 * does not use up Discord's components, and text left empty between images is
 * dropped.
 */
export function placeMathImages(
  parts: readonly MathPagePart[],
  hasImage: (part: MathPart) => boolean,
): MathPagePart[] {
  const placed: MathPagePart[] = [];
  for (const part of parts) {
    if (part.kind === "text") appendText(placed, part.text);
    else if (part.kind === "math" && !hasImage(part)) appendText(placed, part.fallback);
    else placed.push(part);
  }
  return placed.flatMap((part, index): MathPagePart[] => {
    if (part.kind !== "text") return [part];
    let { text } = part;
    if (placed[index - 1]?.kind === "math") text = text.replace(/^\n+/u, "");
    if (placed[index + 1]?.kind === "math") text = text.replace(/\n+$/u, "");
    return text.trim() ? [{ kind: "text", text }] : [];
  });
}

/**
 * `splitTextIntoMessages` with every formula as code, for the pages rewritten
 * after a stop or a fatal error, which must not wait for rendering.
 */
export function splitMathAsCode(
  source: string,
  badge: TextBudget,
  footer: TextBudget,
  firstPageReserve?: TextBudget,
): string[] {
  const { pages, atoms } = pageAtoms(source, badge, footer, firstPageReserve);
  if (atoms.length === 0) return pages;
  let next = 0;
  return pages.map((page) => page.replace(PLACEHOLDER, () => atoms[next++]?.text ?? ""));
}
