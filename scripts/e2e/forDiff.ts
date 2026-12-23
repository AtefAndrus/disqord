import { $ } from "bun";

export interface DocumentedScenarios {
  names: string[];
  files: string[];
}

export interface Candidates {
  scenarios: DocumentedScenarios[];
  unnamed: string[];
}

/** Reads which source files each bullet of docs/e2e.md names, with a path or by file name alone. */
export function parseScenarioDocs(markdown: string): DocumentedScenarios[] {
  return markdown
    .split(/^- /m)
    .slice(1)
    .flatMap((bullet) => {
      const names = bullet.match(/^`bun run e2e ([^`]+)`/)?.[1]?.split(" ");
      if (!names) return [];
      const files = [...bullet.matchAll(/`([\w/]+\.ts)`/g)].flatMap((match) =>
        match[1] ? [match[1]] : [],
      );
      return [{ names, files: [...new Set(files)] }];
    });
}

export function candidatesFor(docs: DocumentedScenarios[], changed: string[]): Candidates {
  const sources = changed.filter((path) => path.startsWith("src/"));
  const isNamed = (path: string, file: string): boolean =>
    path === file || path.endsWith(`/${file}`);
  return {
    scenarios: docs
      .map(({ names, files }) => ({
        names,
        files: sources.filter((path) => files.some((file) => isNamed(path, file))),
      }))
      .filter(({ files }) => files.length > 0),
    unnamed: sources.filter(
      (path) => !docs.some(({ files }) => files.some((file) => isNamed(path, file))),
    ),
  };
}

if (import.meta.main) {
  const root = `${import.meta.dir}/../..`;
  const docs = parseScenarioDocs(await Bun.file(`${root}/docs/e2e.md`).text());
  const changed = (
    await $`git diff --name-only --no-renames --merge-base origin/main`.cwd(root).text()
  )
    .split("\n")
    .filter(Boolean);
  const { scenarios, unnamed } = candidatesFor(docs, changed);
  if (scenarios.length === 0) console.log("No scenario in docs/e2e.md names a changed file.");
  for (const { names, files } of scenarios) console.log(`${names.join(" ")}: ${files.join(", ")}`);
  if (unnamed.length > 0)
    console.log(`Named by no scenario, so trace their callers: ${unnamed.join(", ")}`);
}
