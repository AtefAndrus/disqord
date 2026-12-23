import { describe, expect, test } from "bun:test";
import { candidatesFor, parseScenarioDocs } from "../../../scripts/e2e/forDiff";
import { SCENARIOS } from "../../../scripts/e2e/scenarios";

const docs = parseScenarioDocs(await Bun.file(`${import.meta.dir}/../../../docs/e2e.md`).text());
const namesFor = (...changed: string[]): string[] =>
  candidatesFor(docs, changed).scenarios.flatMap(({ names }) => names);

describe("e2e scenario candidates for a diff", () => {
  test("lists the history scenarios for the reply records", () => {
    expect(namesFor("src/services/replyRecordService.ts")).toEqual([
      "history-set",
      "history-recall",
      "history-window",
      "read-earlier",
      "view-attachment",
      "view-image",
    ]);
  });

  test("lists the failed-reply scenario when a bullet gives only the file name", () => {
    expect(namesFor("src/bot/events/messageCreate.ts")).toContain("byok-invalid-key");
  });

  test("does not match a file whose name only ends the same", () => {
    const named = [{ names: ["a"], files: ["poll.ts"] }];
    expect(candidatesFor(named, ["src/createpoll.ts"])).toEqual({
      scenarios: [],
      unnamed: ["src/createpoll.ts"],
    });
  });

  test("reports a changed source file that no bullet names", () => {
    expect(candidatesFor(docs, ["src/health.ts", "docs/e2e.md"])).toEqual({
      scenarios: [],
      unnamed: ["src/health.ts"],
    });
  });

  test("reports nothing for a diff without source files", () => {
    expect(candidatesFor(docs, ["docs/e2e.md", "README.md"])).toEqual({
      scenarios: [],
      unnamed: [],
    });
  });

  test("reads every named-only scenario except stop from docs/e2e.md", () => {
    const documented = docs.flatMap(({ names }) => names);
    const manual = SCENARIOS.filter((scenario) => scenario.manual).map(({ name }) => name);
    expect(documented.toSorted()).toEqual(manual.filter((name) => name !== "stop").toSorted());
  });
});
