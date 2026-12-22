import type { LiteDocument } from "@mathjax/src/js/adaptors/lite/Document.js";
import type { LiteElement } from "@mathjax/src/js/adaptors/lite/Element.js";
import type { LiteText } from "@mathjax/src/js/adaptors/lite/Text.js";
import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "@mathjax/src/js/handlers/html.js";
import { Configuration } from "@mathjax/src/js/input/tex/Configuration.js";
import { MathtoolsConfiguration } from "@mathjax/src/js/input/tex/mathtools/MathtoolsConfiguration.js";
import { NewcommandConfig } from "@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js";
import { TeX } from "@mathjax/src/js/input/tex.js";
import { mathjax } from "@mathjax/src/js/mathjax.js";
import { SVG } from "@mathjax/src/js/output/svg.js";
import "@mathjax/src/js/util/asyncLoad/esm.js";
import "@mathjax/src/js/input/tex/ams/AmsConfiguration.js";
import "@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js";
import "@mathjax/src/js/input/tex/cancel/CancelConfiguration.js";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { MATH_IMAGE_PREFIX } from "./generatedImage";
import { logger } from "./logger";
import type { MathPagePart } from "./mathPaging";

/** How long one answer may spend rendering math, measured between formulas. */
export const MATH_RENDER_BUDGET_MS = 3_000;
/** Discord's limit on a media description, which holds the TeX, in UTF-16 units. */
const MAX_TEX_LENGTH = 1024;
const MAX_IMAGE_WIDTH = 1600;
const MAX_IMAGE_HEIGHT = 800;
const MAX_IMAGE_BYTES = 1024 * 1024;
const ZOOM = 2;
const PADDING_PX = 16;
/** MathJax's default `ex` in px; it sizes the SVG in `ex` but scales tagged formulas in px. */
const EX_PX = 8;

// `noundefined`, `require`, `autoload`, and the color extensions are left out so
// that an undefined command or a color ends in `merror`, not in a misleading image.
const TEX_PACKAGES = ["base", "ams", "newcommand", "boldsymbol", "cancel", "mathtools-shared-tags"];
// mathtools' own setup registers a tag class for `\newtagform` under a new global
// name per input, which nothing removes. The rest of that setup acts only on options
// that are not set here.
Configuration.create("mathtools-shared-tags", {
  handler: MathtoolsConfiguration.handler,
  items: MathtoolsConfiguration.items,
  options: MathtoolsConfiguration.options,
  postprocessors: MathtoolsConfiguration.postprocessors,
  config: NewcommandConfig,
});
const MAX_MACROS = 200;
const MAX_BUFFER = 2048;
/** Layout time grows faster than the node count; plain TeX of MAX_TEX_LENGTH stays far below this. */
const MAX_NODES = 5000;

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
// Shared because creating one costs far more than a formula; it keeps no definitions or labels.
const svgOutput = new SVG<LiteElement, LiteText, LiteDocument>({ fontCache: "none" });

let resvgReady: Promise<void> | undefined;

function convertToSvg(tex: string): LiteElement {
  const input = new TeX({ packages: TEX_PACKAGES, maxBuffer: MAX_BUFFER });
  // MathJax restarts its count in every braced argument, so nested definitions of
  // a few hundred characters would expand for hours. This counts the whole formula.
  let macrosLeft = MAX_MACROS;
  Object.defineProperty(input.parseOptions.options, "maxMacros", {
    get: (): number => (macrosLeft-- > 0 ? MAX_MACROS : 0),
  });
  input.postFilters.add(() => {
    let nodes = 0;
    input.parseOptions.root.walkTree(() => nodes++);
    if (nodes > MAX_NODES) throw new Error("The formula has too many nodes");
  });
  const document = mathjax.document("", { InputJax: input, OutputJax: svgOutput });
  return adaptor.firstChild(document.convert(tex, { display: true })) as LiteElement;
}

const PLAIN_ELEMENTS = new Set(["svg", "g", "a", "path", "rect", "line", "polygon", "text"]);
const PLAIN_ATTRIBUTES = new Set(
  (
    "accent accentunder d focusable height href id pointer-events points preserveAspectRatio " +
    "role stroke-width transform viewBox width x x1 x2 xmlns y y1 y2"
  ).split(" "),
);
/** The brackets of `\overbracket` are borders without a color. */
const PLAIN_BORDER = /^(?:border(?:-(?:top|right|bottom|left))?: (?:none|[\d.]+em solid);\s*)+$/u;

function isPlainAttribute(node: LiteElement, name: string, value: string): boolean {
  if (name === "fill" || name === "stroke") {
    if (adaptor.hasAttribute(node, "data-bgcolor")) {
      // `\rule` is a space with a black background.
      return (
        value === "black" &&
        adaptor.getAttribute(adaptor.parent(node), "data-mml-node") === "mspace"
      );
    }
    return value === "currentColor" || (value === "none" && node.kind !== "g");
  }
  if (name === "class") return /^(?:MathJax_ref|mjx-(?:solid|dashed|dotted))$/u.test(value);
  if (name === "style") return node.kind === "svg" || PLAIN_BORDER.test(value);
  return name.startsWith("data-") || PLAIN_ATTRIBUTES.has(name);
}

/**
 * Whether the SVG holds only what formulas are drawn with, in black. `\mmlToken` and
 * the options of `\cancel` pass colors, styles, and image URLs from the TeX, so what
 * reaches resvg is checked rather than each command that could add them.
 */
function isPlainSvg(node: LiteElement): boolean {
  return (
    PLAIN_ELEMENTS.has(node.kind) &&
    adaptor
      .allAttributes(node)
      .every(({ name, value }) => isPlainAttribute(node, name, String(value))) &&
    adaptor
      .childNodes(node)
      .every((child) => child.kind.startsWith("#") || isPlainSvg(child as LiteElement))
  );
}

function lengthPx(value: string): number {
  return Number.parseFloat(value) * EX_PX;
}

async function renderSvg(svg: LiteElement): Promise<Uint8Array | undefined> {
  if (adaptor.elementsByAttribute(svg, "data-mml-node", "merror").length > 0) return undefined;
  // MathJax falls back to <text> for glyphs its font lacks, and no font is loaded to
  // draw them. Tagged formulas also hold an empty <text> as an alignment anchor.
  if (adaptor.tags(svg, "text").some((node) => adaptor.textContent(node) !== "")) return undefined;

  if (!isPlainSvg(svg)) return undefined;

  // A formula with a tag is `width="100%"` and carries its real width in `min-width`.
  const widthAttribute = String(adaptor.getAttribute(svg, "width"));
  const width = lengthPx(
    widthAttribute.endsWith("%") ? adaptor.getStyle(svg, "min-width") : widthAttribute,
  );
  const height = lengthPx(String(adaptor.getAttribute(svg, "height")));
  // Nothing visible is that small, and resvg panics on the zero-width formulas MathJax emits.
  if (!(width >= 1 && height >= 1)) return undefined;
  const pageWidth = width + 2 * PADDING_PX;
  const pageHeight = height + 2 * PADDING_PX;
  if (pageWidth * ZOOM > MAX_IMAGE_WIDTH || pageHeight * ZOOM > MAX_IMAGE_HEIGHT) return undefined;

  adaptor.setAttribute(svg, "x", PADDING_PX);
  adaptor.setAttribute(svg, "y", PADDING_PX);
  adaptor.setAttribute(svg, "width", width);
  adaptor.setAttribute(svg, "height", height);
  // The stylesheet draws the rules of arrays (`\hline`, `|` columns).
  const css = adaptor
    .cssText(svgOutput.styleSheet(mathjax.document("", { OutputJax: svgOutput })))
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;");
  // Not `outerHTML`, which leaves `<` unescaped in the attributes that hold TeX.
  const source = `<svg xmlns="http://www.w3.org/2000/svg" width="${pageWidth}" height="${pageHeight}"><style>${css}</style>${adaptor.serializeXML(svg)}</svg>`;

  resvgReady ??= initWasm(
    Bun.file(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))).arrayBuffer(),
  );
  await resvgReady;
  const resvg = new Resvg(source, {
    background: "white",
    fitTo: { mode: "zoom", value: ZOOM },
  });
  // Not in `finally`: after a panic, `free` throws and hides the error.
  const image = resvg.render();
  const png = image.asPng();
  image.free();
  resvg.free();
  return png.length <= MAX_IMAGE_BYTES ? png : undefined;
}

/**
 * Draws display math as a PNG, or returns undefined when the formula has to be
 * shown as TeX. The caller passes one `deadline` for all formulas of an answer;
 * a formula that has started is not interrupted.
 */
export async function renderMathPng(
  tex: string,
  deadline: number,
  now: () => number = Date.now,
): Promise<Uint8Array | undefined> {
  if (tex.length > MAX_TEX_LENGTH || now() >= deadline) return undefined;
  try {
    // The input is created on every retry: one that already met `\label` rejects it as a duplicate.
    return await renderSvg(await mathjax.handleRetriesFor(() => convertToSvg(tex)));
  } catch (error) {
    logger.warn("Failed to render math", { error });
    return undefined;
  }
}

/**
 * Gives an image to every formula of the answer that can be drawn in time. Only the first
 * `maxPerPage` formulas of a page are tried, whether or not they can be drawn, so that a
 * page of many formulas does not use up the time of the pages after it.
 */
export async function drawMathImages(
  pages: readonly (readonly MathPagePart[])[],
  requestId: string,
  maxPerPage: number,
  now: () => number = Date.now,
): Promise<MathPagePart[][]> {
  const deadline = now() + MATH_RENDER_BUDGET_MS;
  const drawn: MathPagePart[][] = [];
  let count = 0;
  for (const page of pages) {
    const parts: MathPagePart[] = [];
    let tried = 0;
    for (const part of page) {
      if (part.kind !== "math" || tried >= maxPerPage) {
        parts.push(part);
        continue;
      }
      tried++;
      // Drawing blocks the thread, and awaiting it alone would run only microtasks between
      // formulas: Discord's heartbeat and other replies would wait for the whole answer.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const png = await renderMathPng(part.tex, deadline, now);
      if (!png) {
        parts.push(part);
        continue;
      }
      const filename = `${MATH_IMAGE_PREFIX}${requestId}_${++count}.png`;
      parts.push({
        ...part,
        image: { kind: "image", bytes: png, filename, description: part.tex },
      });
    }
    drawn.push(parts);
  }
  return drawn;
}
