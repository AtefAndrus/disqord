// Breaks the code in small ways with StrykerJS and prints the changes that no given test noticed.
//   bun run mutation src/services/cronService.ts:580-868 tests/unit/services/cronService.test.ts
// Arguments under src/ say what to break (a whole file, or lines of it), the others are test files.
// It works on a copy of the working tree, so the code here is never changed. Stryker is kept in the
// cache directory and not among the dependencies, because it brings about 190 packages for a tool
// that only a person looking at the tests runs. It needs Node.js. JOBS sets how many run at once.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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

const targets = process.argv.slice(2).filter((argument) => argument.startsWith("src/"));
const tests = process.argv.slice(2).filter((argument) => !argument.startsWith("src/"));
if (targets.length === 0 || tests.length === 0) {
  console.error("Usage: bun run mutation <src file[:from-to]>... <test file>...");
  process.exit(2);
}
for (const path of [...targets.map((target) => target.split(":")[0]), ...tests])
  if (!existsSync(join(root, path))) {
    console.error(`${path} does not exist`);
    process.exit(2);
  }

const tool = join(
  process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
  "disqord",
  `stryker-${STRYKER}`,
);
const cli = join(tool, "node_modules/@stryker-mutator/core/bin/stryker.js");
if (!existsSync(cli)) {
  mkdirSync(tool, { recursive: true });
  await Bun.write(join(tool, "package.json"), '{"private":true}');
  await $`bun add --exact @stryker-mutator/core@${STRYKER}`.cwd(tool).quiet();
}

const copy = mkdtempSync(join(tmpdir(), "disqord-mutation-"));
try {
  // Without what git ignores, so the tests run without your .env, as they do in CI. Without links,
  // because Stryker fails on one that points to a directory.
  const listed = await $`git ls-files -co --exclude-standard -z`.cwd(root).text();
  for (const path of listed.split("\0"))
    if (path && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())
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
      allowEmpty: false,
    }),
  );
  await $`node ${cli} run stryker.json`.cwd(copy);

  const { files } = (await Bun.file(join(copy, "report.json")).json()) as Report;
  for (const [path, { source, mutants }] of Object.entries(files)) {
    const count = (status: string): number => mutants.filter((one) => one.status === status).length;
    console.log(
      `\n${path}: ${count("Killed") + count("Timeout")} noticed, ${count("Survived")} not noticed`,
    );
    const lines = source.split("\n");
    for (const { status, mutatorName, replacement, location } of mutants) {
      if (status !== "Survived") continue;
      const { start, end } = location;
      const line = lines[start.line - 1] ?? "";
      const original =
        start.line === end.line
          ? line.slice(start.column - 1, end.column - 1)
          : `${line.slice(start.column - 1)} ...`;
      console.log(
        `  ${path}:${start.line} ${mutatorName}: ${original} -> ${replacement.split("\n")[0]}`,
      );
    }
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
