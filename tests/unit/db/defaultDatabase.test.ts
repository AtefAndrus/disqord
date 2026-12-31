import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDatabase } from "../../../src/db";

test("first startup creates the default database in a fresh directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "disqord-start-"));
  try {
    const path = join(dir, "data/disqord.db");
    getDatabase(path).close();
    expect(existsSync(path)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
