import { describe, expect, test } from "bun:test";
import {
  buildShellSystemMessage,
  buildShellTool,
  countFailedCommands,
  type ExecutedShellItem,
  fitShellItems,
  MAX_RESENT_SHELL_BYTES,
  normalizeShellItem,
  type ShellItem,
  shellItemBytes,
} from "../../../src/llm/serverTools/shell";
import {
  capturedShellItem,
  failedShellItem,
  SHELL_CONTAINER_ID,
  shellItemWithOutput,
} from "../../helpers/shellFixtures";

function normalize(item: Record<string, unknown>): ShellItem {
  const normalized = normalizeShellItem(item, SHELL_CONTAINER_ID);
  if (!normalized) throw new Error("the fixture failed validation");
  return normalized;
}

function executed(item: ShellItem | undefined): ExecutedShellItem {
  if (!item || !("output" in item)) throw new Error("expected an executed item");
  return item;
}

describe("buildShellTool", () => {
  test("pins the engine and the container, and sends no network policy while the network is off", () => {
    expect(buildShellTool("run_1_ab", false, ["pypi.org"])).toEqual({
      type: "openrouter:shell",
      parameters: {
        engine: "openrouter",
        environment: { type: "container_reference", container_id: "run_1_ab" },
      },
    });
  });

  test("sends the allowlist while the network is on", () => {
    expect(buildShellTool("run_1_ab", true, ["pypi.org"]).parameters).toMatchObject({
      environment: { network_policy: { type: "allowlist", allowed_domains: ["pypi.org"] } },
    });
  });
});

test("the system message names the hosts only while the network is on", () => {
  expect(buildShellSystemMessage(true, ["pypi.org"]).content).toContain("pypi.org");
  expect(buildShellSystemMessage(false, ["pypi.org"]).content).not.toContain("pypi.org");
});

describe("normalizeShellItem", () => {
  test("keeps the known fields of a captured item and drops the rest", () => {
    const item = capturedShellItem({ unknown: "field" });
    const { arguments: _arguments, unknown: _unknown, action, ...known } = item;
    expect(normalize(item)).toEqual({
      ...known,
      action: { commands: (action as { commands: string[] }).commands },
    } as unknown as ShellItem);
  });

  test("accepts an item without files", () => {
    expect(normalize(capturedShellItem({ files: undefined }))).not.toHaveProperty("files");
  });

  test.each<[string, Record<string, unknown>]>([
    ["another container", { container_id: "run_1399999999999999999_00000000" }],
    ["no container", { container_id: undefined }],
    ["no action", { action: undefined }],
    ["a command that is not a string", { action: { commands: [1] } }],
    ["output that is not an array", { output: "text" }],
    ["output without an outcome", { output: [{ stdout: "", stderr: "" }] }],
    ["an unknown outcome", { output: [{ stdout: "", stderr: "", outcome: { type: "killed" } }] }],
    [
      "an exit code that is not a number",
      { output: [{ stdout: "", stderr: "", outcome: { type: "exit", exit_code: "0" } }] },
    ],
    ["no output although it did not fail", { output: undefined }],
    ["files that are not an array", { files: {} }],
    ["another type", { type: "openrouter:bash" }],
  ])("rejects an item with %s", (_label, overrides) => {
    expect(normalizeShellItem(capturedShellItem(overrides), SHELL_CONTAINER_ID)).toBeUndefined();
  });

  test("drops the file references it cannot use and keeps the others", () => {
    const [file] = capturedShellItem().files as Record<string, unknown>[];
    const item = normalize(
      capturedShellItem({
        files: [
          { ...file, container_id: "run_1399999999999999999_00000000" },
          { ...file, file_id: "../content" },
          { ...file, file_id: "a".repeat(201) },
          { ...file, filename: undefined },
          { ...file, file_id: "a".repeat(200) },
        ],
      }),
    );
    expect(executed(item).files?.map(({ file_id }) => file_id)).toEqual(["a".repeat(200)]);
  });

  test("keeps a run that failed before executing, with its error shortened", () => {
    const item = normalize(failedShellItem({ error: "e".repeat(5_000) }));
    expect(item).toEqual({
      type: "openrouter:shell",
      id: "st_tmp_failed",
      status: "failed",
      action: { commands: ["true"] },
      error: "e".repeat(1_000),
    });
  });

  test.each<[string, Record<string, unknown>]>([
    ["another container", { container_id: "run_1399999999999999999_00000000" }],
    ["no error", { error: undefined }],
    ["another status", { status: "completed" }],
    ["an unknown status", { status: "stopped" }],
  ])("rejects a failure with %s", (_label, overrides) => {
    expect(normalizeShellItem(failedShellItem(overrides), SHELL_CONTAINER_ID)).toBeUndefined();
  });

  test("counts a timeout and a non-zero exit as failed commands", () => {
    const item = normalize(
      capturedShellItem({
        output: [
          { stdout: "", stderr: "", outcome: { type: "exit", exit_code: 0 } },
          { stdout: "", stderr: "", outcome: { type: "exit", exit_code: 1 } },
          { stdout: "", stderr: "", outcome: { type: "timeout" } },
        ],
      }),
    );
    expect(countFailedCommands(executed(item))).toBe(2);
  });
});

describe("fitShellItems", () => {
  const totalBytes = (items: readonly (ShellItem | undefined)[]): number =>
    items.reduce((sum, item) => sum + (item ? shellItemBytes(item) : 0), 0);

  test("leaves items that fit unchanged", () => {
    const items = [normalize(capturedShellItem()), normalize(failedShellItem())];
    expect(fitShellItems(items)).toEqual(items);
  });

  test("shortens the oldest output first and keeps its start and end", () => {
    const items = ["a", "b", "c"].map((letter) =>
      normalize(shellItemWithOutput(`${letter}<${letter.repeat(30_000)}>${letter}`)),
    );
    const [first, second, third] = fitShellItems(items);
    const text = executed(first).output[0].stdout;
    expect(text.startsWith("a<a")).toBe(true);
    expect(text.endsWith("a>a")).toBe(true);
    expect(text).toContain("characters omitted]");
    expect([second, third]).toEqual([items[1], items[2]]);
    expect(totalBytes([first, second, third])).toBeLessThanOrEqual(MAX_RESENT_SHELL_BYTES);
  });

  test("leaves the oldest items out once shortening is not enough", () => {
    const items = Array.from({ length: 8 }, (_, index) =>
      normalize(
        capturedShellItem({
          action: { commands: [`${index}`.repeat(15_000)] },
        }),
      ),
    );
    const fitted = fitShellItems(items);
    expect(fitted.map((item) => item !== undefined)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(totalBytes(fitted)).toBeLessThanOrEqual(MAX_RESENT_SHELL_BYTES);
  });

  test("reduces an item over the limit by itself to its commands and outcomes", () => {
    const huge = normalize(shellItemWithOutput("x".repeat(MAX_RESENT_SHELL_BYTES)));
    const [fitted] = fitShellItems([huge]);
    expect(executed(fitted)).toMatchObject({ action: executed(huge).action });
    expect(executed(fitted).output).toEqual([
      {
        stdout: `[${MAX_RESENT_SHELL_BYTES} characters omitted]`,
        stderr: "",
        outcome: { type: "exit", exit_code: 0 },
      },
    ]);
  });

  test("leaves out an item whose commands alone are over the limit", () => {
    const huge = normalize(
      capturedShellItem({ action: { commands: ["x".repeat(MAX_RESENT_SHELL_BYTES)] } }),
    );
    const small = normalize(capturedShellItem());
    expect(fitShellItems([huge, small])).toEqual([undefined, small]);
  });
});
