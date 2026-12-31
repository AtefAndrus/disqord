import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { applyMigrations } from "./schema";

let dbInstance: Database | null = null;

export function getDatabase(databasePath: string): Database {
  if (!dbInstance) {
    mkdirSync(dirname(databasePath), { recursive: true });
    dbInstance = new Database(databasePath, { create: true });
    dbInstance.run("PRAGMA journal_mode = WAL");
    dbInstance.run("PRAGMA foreign_keys = ON");
    dbInstance.run("PRAGMA busy_timeout = 5000");
    applyMigrations(dbInstance);
  }

  return dbInstance;
}
