import type { Database } from "bun:sqlite";

const RELEASE_VERSION_KEY = "last_processed_release_version";
const LAST_RECEIVED_KEY = "last_received_at";

export class BotStateRepository {
  constructor(private readonly db: Database) {}

  readLastReceivedAt(): number | null {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM bot_state WHERE key = ?")
      .get(LAST_RECEIVED_KEY);
    return row ? Number(row.value) : null;
  }

  writeLastReceivedAt(at: number): void {
    this.db
      .query(
        "INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(LAST_RECEIVED_KEY, String(at));
  }

  claimRelease<T>(
    version: string,
    select: (stored: string | null) => T | undefined,
  ): T | undefined {
    return this.db
      .transaction((): T | undefined => {
        const stored = this.db
          .query<{ value: string }, [string]>("SELECT value FROM bot_state WHERE key = ?")
          .get(RELEASE_VERSION_KEY);
        const selected = select(stored?.value ?? null);
        if (selected !== undefined) {
          this.db
            .query(
              "INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )
            .run(RELEASE_VERSION_KEY, version);
        }
        return selected;
      })
      .immediate();
  }
}
