import type { LiteDocument } from "@mathjax/src/js/adaptors/lite/Document.js";
import type { LiteElement } from "@mathjax/src/js/adaptors/lite/Element.js";
import type { LiteText } from "@mathjax/src/js/adaptors/lite/Text.js";
import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "@mathjax/src/js/handlers/html.js";
import { NoTags, TagsFactory } from "@mathjax/src/js/input/tex/Tags.js";
import { TeX } from "@mathjax/src/js/input/tex.js";
import { mathjax } from "@mathjax/src/js/mathjax.js";
import { SVG } from "@mathjax/src/js/output/svg.js";
import "@mathjax/src/js/util/asyncLoad/esm.js";
import "@mathjax/src/js/input/tex/ams/AmsConfiguration.js";
import "@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js";
import "@mathjax/src/js/input/tex/cancel/CancelConfiguration.js";
import "@mathjax/src/js/input/tex/mathtools/MathtoolsConfiguration.js";
import "@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { logger } from "./logger";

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
const TEX_PACKAGES = ["base", "ams", "newcommand", "boldsymbol", "cancel", "mathtools"];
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
  const { options } = input.parseOptions;
  // MathJax restarts its count in every braced argument, so nested definitions of
  // a few hundred characters would expand for hours. This counts the whole formula.
  let macrosLeft = MAX_MACROS;
  Object.defineProperty(options, "maxMacros", {
    get: (): number => (macrosLeft-- > 0 ? MAX_MACROS : 0),
  });
  input.postFilters.add(() => {
    let nodes = 0;
    input.parseOptions.root.walkTree(() => nodes++);
    if (nodes > MAX_NODES) throw new Error("The formula has too many nodes");
  });
  try {
    const document = mathjax.document("", { InputJax: input, OutputJax: svgOutput });
    return adaptor.firstChild(document.convert(tex, { display: true })) as LiteElement;
  } finally {
    // mathtools registers a tag class per input under a new name and never removes
    // it, and the class holds the whole input.
    TagsFactory.add(options.tags, NoTags);
  }
}

function lengthPx(value: string): number {
  return Number.parseFloat(value) * EX_PX;
}

async function renderSvg(svg: LiteElement): Promise<Uint8Array | undefined> {
  if (adaptor.elementsByAttribute(svg, "data-mml-node", "merror").length > 0) return undefined;
  // MathJax falls back to <text> for glyphs its font lacks, and no font is loaded to
  // draw them. Tagged formulas also hold an empty <text> as an alignment anchor.
  if (adaptor.tags(svg, "text").some((node) => adaptor.textContent(node) !== "")) return undefined;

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
