import { describe, expect, mock, spyOn, test } from "bun:test";
import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import { MATH_RENDER_BUDGET_MS, renderMathPng } from "../../../src/utils/mathRenderer";

const NOW = 1_000;
const render = (tex: string): Promise<Uint8Array | undefined> =>
  renderMathPng(tex, NOW + MATH_RENDER_BUDGET_MS, () => NOW);

function sizeOf(png: Uint8Array | undefined): { width: number; height: number } {
  expect(png?.slice(0, 8)).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  const view = new DataView((png as Uint8Array).slice().buffer);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

describe("renderMathPng", () => {
  test.each([
    ["Greek letters", "\\alpha + \\beta = \\Gamma"],
    ["< in the TeX", "f(x)=\\begin{cases}1 & x<0\\\\ 2 & x\\ge 0\\end{cases}"],
    ["font data loaded on demand", "\\mathbb{R} \\mathfrak{g} \\mathscr{L}"],
    ["a label next to font data loaded on demand", "\\mathbf{\\mathbb{Z}}\\mathcal{Q}\\label{a}"],
    [
      "the explicitly loaded extensions",
      "\\boldsymbol{x} \\cancel{y} \\coloneqq \\operatorname{rank}",
    ],
    ["a tag", "E = mc^2 \\tag{1}"],
    ["markup characters in a tag's label", "a \\tag{x<y&z} \\label{x<y&z}"],
    ["Latin text", "x \\quad \\text{for all } x"],
  ])("draws %s", async (_name, tex) => {
    const { width, height } = sizeOf(await render(tex));
    expect(width).toBeGreaterThan(64);
    expect(height).toBeGreaterThan(64);
  });

  test.each([
    ["an undefined command", "\\foo{x}+1"],
    ["a syntax error", "\\frac{1"],
    ["\\color", "\\color{white} x"],
    ["\\textcolor", "\\textcolor{red}{x}"],
    ["\\bbox", "\\bbox[yellow]{x}"],
    ["\\require", "\\require{color} x"],
    ["Japanese", "x = \\text{速度}"],
    ["Hangul", "\\text{속도}"],
  ])("does not draw %s", async (_name, tex) => {
    expect(await render(tex)).toBeUndefined();
  });

  test("rejects a formula of no width before resvg, which panics on it", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await render("\\hspace{-9em}abc")).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("definitions work in their own formula and do not reach the next one", async () => {
    expect(await render("\\def\\aa{x}\\aa")).toBeDefined();
    expect(await render("\\aa")).toBeUndefined();
    expect(await render("\\newcommand{\\bb}[1]{#1^2}\\bb{x}")).toBeDefined();
    expect(await render("\\bb{x}")).toBeUndefined();
    expect(await render("\\DeclareMathOperator{\\cc}{cc}\\cc x")).toBeDefined();
    expect(await render("\\cc x")).toBeUndefined();
  });

  test("a reference does not see an earlier formula's label", async () => {
    const unresolved = await render("\\ref{eq:other}");
    expect(await render("x \\tag{12345} \\label{eq:a}")).toBeDefined();
    expect(sizeOf(await render("\\ref{eq:a}"))).toEqual(sizeOf(unresolved));
  });

  test("draws the rules of an array", async () => {
    const array = (rule: string): string => `\\begin{array}{cc}a & b\\\\ ${rule} c & d\\end{array}`;
    const plain = await render(array(""));
    const solid = await render(array("\\hline"));
    const dashed = await render(array("\\hdashline"));
    // The layout is the same with and without the stylesheet, so only the pixels tell.
    const noCss = spyOn(liteAdaptor().constructor.prototype, "cssText").mockReturnValue("");
    try {
      const solidWithoutCss = await render(array("\\hline"));
      const dashedWithoutCss = await render(array("\\hdashline"));
      expect(solid).not.toEqual(solidWithoutCss);
      expect(dashed).not.toEqual(dashedWithoutCss);
      expect(solidWithoutCss).toBeDefined();
    } finally {
      noCss.mockRestore();
    }
    expect(solid).not.toEqual(plain);
    expect(solid).not.toEqual(dashed);
  });

  test("limits the size after doubling", async () => {
    const wide = (em: number): string => `x\\hspace{${em}em}x`;
    expect(sizeOf(await render(wide(40))).width).toBeLessThanOrEqual(1600);
    expect(await render(wide(50))).toBeUndefined();
    const tall = (em: number): string => `\\rule{1em}{${em}em}`;
    // 30em is about 540px before doubling, under the 800px limit only without the zoom.
    expect(sizeOf(await render(tall(15))).height).toBeLessThanOrEqual(800);
    expect(await render(tall(30))).toBeUndefined();
  });

  test("rejects TeX longer than a media description, counted in UTF-16 units", async () => {
    const commented = (length: number): string => `x%${"a".repeat(length - 2)}`;
    expect(await render(commented(1024))).toBeDefined();
    expect(await render(commented(1025))).toBeUndefined();
    expect(await render(`x%${"𝑥".repeat(512)}`)).toBeUndefined();
  });

  test("draws nothing once the deadline has passed", async () => {
    const now = mock(() => NOW);
    expect(await renderMathPng("x", NOW, now)).toBeUndefined();
    expect(await renderMathPng("x", NOW + 1, now)).toBeDefined();
  });

  test("stops definitions that expand exponentially", async () => {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const nested = Array.from(
      { length: 17 },
      (_, i) => `\\def\\${letters[i]}{\\frac{\\${letters[i + 1]}}{\\${letters[i + 1]}}}`,
    ).join("");
    const start = performance.now();
    expect(await render(`${nested}\\def\\R{x}\\A`)).toBeUndefined();
    // Each macro is within the count here; the body they repeat is what grows.
    expect(await render(`\\def\\a{${"x".repeat(200)}}${"\\a".repeat(60)}`)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
