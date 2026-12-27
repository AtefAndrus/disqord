// Breaks the code in small ways with StrykerJS and prints the changes that no given test noticed.
//   bun run mutation src/services/cronService.ts:<from>-<to> tests/unit/services/cronService.test.ts
// Arguments under src/ say what to break (a whole file, or lines of it), the others are test files.
// Only what lies wholly within the lines is broken, so give the lines of the whole function.
// It works on a copy of the working tree, so the code here is never changed. Stryker is kept in the
// cache directory and not among the dependencies, because it brings about 190 packages for a tool
// that only a person looking at the tests runs. It needs Node.js 22 or later. JOBS sets how many run at once.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const STRYKER = "10.2.0";
const root = join(import.meta.dir, "..");

interface Mutant {
  status: string;
  mutatorName: string;
  replacement: string;
  location: Record<"start" | "end", { line: number; column: number }>;
}
interface Report {
  files: Record<string, { source: string; mutants: Mutant[] }>;
}

const LABELS: Record<string, string> = {
  Killed: "noticed",
  Survived: "not noticed",
  Timeout: "timed out",
};

const targets = process.argv.slice(2).filter((argument) => argument.startsWith("src/"));
const tests = process.argv.slice(2).filter((argument) => !argument.startsWith("src/"));
if (targets.length === 0 || tests.length === 0) {
  console.error("Usage: bun run mutation <src file[:from-to]>... <test file>...");
  process.exit(2);
}
// Stryker takes a target that ends in one line number as a file name and breaks nothing in it.
const malformed = targets.find((target) => !/^[^:]+(:\d+-\d+)?$/.test(target));
if (malformed) {
  console.error(`${malformed}: write the lines as <from>-<to>`);
  process.exit(2);
}
for (const path of [...targets.map((target) => target.split(":")[0]), ...tests])
  if (!existsSync(join(root, path))) {
    console.error(`${path} does not exist`);
    process.exit(2);
  }

// Ctrl-C ends the command that runs, and then its directory is removed below.
process.on("SIGINT", () => {});
const tool = join(
  process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
  "disqord",
  `stryker-${STRYKER}`,
);
const cli = join(tool, "node_modules/@stryker-mutator/core/bin/stryker.js");
if (!existsSync(cli)) {
  // Under its final name only once complete, so an interrupted installation is not used.
  mkdirSync(join(tool, ".."), { recursive: true });
  const partial = mkdtempSync(`${tool}-`);
  try {
    await Bun.write(join(partial, "package.json"), '{"private":true}');
    await $`bun add --exact @stryker-mutator/core@${STRYKER}`.cwd(partial).quiet();
    renameSync(partial, tool);
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
}

/** The part where two versions of the code differ, with a little of what surrounds it. */
function difference(before: string, after: string): string {
  // Stryker prints the code anew, so its line breaks are not those of the source.
  const plain = (text: string): string =>
    text
      .replace(/\s+/g, " ")
      .replace(/ (?=[.)\]])|(?<=[([]) /g, "")
      .replace(/,(?=[)\]])/g, "");
  const [a, b] = [plain(before), plain(after)];
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start++;
  let end = 0;
  while (end < shorter - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const show = (text: string): string => {
    const part = text.slice(Math.max(0, start - 30), text.length - Math.max(0, end - 10));
    return part.length > 150 ? `${part.slice(0, 70)} ... ${part.slice(-70)}` : part;
  };
  return `${show(a)}  ->  ${show(b)}`;
}

const copy = mkdtempSync(join(tmpdir(), "disqord-mutation-"));
try {
  // Without links, because Stryker fails on one that points to a directory, and without the files
  // of tokens: git ignores .env but not .env.local, and the config reads both.
  const listed = await $`git ls-files -co --exclude-standard -z`.cwd(root).text();
  for (const path of listed.split("\0"))
    if (
      path &&
      !/(^|\/)\.env(?!\.example$)/.test(path) &&
      lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()
    )
      cpSync(join(root, path), join(copy, path));
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  await Bun.write(
    join(copy, "stryker.json"),
    JSON.stringify({
      testRunner: "command",
      commandRunner: { command: `${process.execPath} test --bail ${tests.join(" ")}` },
      mutate: targets,
      concurrency: Number(process.env.JOBS ?? 4),
      reporters: ["progress-append-only", "json"],
      jsonReporter: { fileName: "report.json" },
    }),
  );
  // Not the whole environment: mise puts the tokens of .env there, which broken code must not have.
  const { PATH, HOME } = process.env;
  await $`node ${cli} run stryker.json`.cwd(copy).env({ PATH, HOME });

  const { files } = (await Bun.file(join(copy, "report.json")).json()) as Report;
  for (const [path, { source, mutants }] of Object.entries(files)) {
    const counts = Object.entries(Object.groupBy(mutants, ({ status }) => status));
    console.log(
      `\n${path}: ${counts.map(([status, some]) => `${some?.length} ${LABELS[status] ?? status}`).join(", ")}`,
    );
    const lines = source.split("\n");
    for (const { status, mutatorName, replacement, location } of mutants) {
      if (status === "Killed") continue;
      const { start, end } = location;
      const original = lines.slice(start.line - 1, end.line);
      original.push((original.pop() ?? "").slice(0, end.column - 1));
      original[0] = (original[0] ?? "").slice(start.column - 1);
      console.log(
        `  ${path}:${start.line} ${LABELS[status] ?? status}, ${mutatorName}: ${difference(original.join("\n"), replacement)}`,
      );
    }
  }
  for (const target of targets) {
    const [path = "", range] = target.split(":");
    const [from = 1, to = Number.POSITIVE_INFINITY] = range?.split("-").map(Number) ?? [];
    const within = ({ location: { start, end } }: Mutant): boolean =>
      start.line >= from && end.line <= to;
    if (files[path]?.mutants.some(within)) continue;
    console.error(`\n${target}: nothing was broken here, so this says nothing about the tests`);
    process.exitCode = 1;
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
