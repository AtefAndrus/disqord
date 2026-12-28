import type { Database } from "bun:sqlite";

export function assertEncryptionKeyConfigured(
  db: Database,
  encryptionKey: string | undefined,
): void {
  if (!encryptionKey && db.query("SELECT 1 FROM api_keys LIMIT 1").get())
    throw new Error("ENCRYPTION_KEY is required while api_keys contains saved keys");
  if (
    !encryptionKey &&
    db.query("SELECT 1 FROM mcp_servers WHERE encrypted_token IS NOT NULL LIMIT 1").get()
  )
    throw new Error("ENCRYPTION_KEY is required while mcp_servers contains saved tokens");
}

export function applyMigrations(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS usage_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('chat', 'cron')),
      model TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'stopped', 'failed')),
      usage_complete INTEGER NOT NULL CHECK (usage_complete IN (0, 1)),
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      cached_tokens INTEGER,
      cache_write_tokens INTEGER,
      reasoning_tokens INTEGER,
      web_search_requests INTEGER,
      cost REAL,
      server_tool_cost REAL,
      key_source TEXT NOT NULL DEFAULT 'default' CHECK (key_source IN ('user', 'guild', 'default')),
      latency_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  for (const column of ["transcription_seconds", "transcription_cost"]) {
    if (
      !db
        .query<{ name: string }, []>("PRAGMA table_info(usage_logs)")
        .all()
        .some(({ name }) => name === column)
    ) {
      db.run(`ALTER TABLE usage_logs ADD COLUMN ${column} REAL`);
    }
  }
  // No default: rows from before the column hold an unknown amount, not 0.
  if (
    !db
      .query<{ name: string }, []>("PRAGMA table_info(usage_logs)")
      .all()
      .some((column) => column.name === "cache_write_tokens")
  ) {
    db.run("ALTER TABLE usage_logs ADD COLUMN cache_write_tokens INTEGER");
  }
  db.run("CREATE INDEX IF NOT EXISTS idx_usage_guild ON usage_logs(guild_id, created_at)");
  db.run("CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_logs(user_id, created_at)");
  db.run("CREATE INDEX IF NOT EXISTS idx_usage_model ON usage_logs(model, created_at)");

  db.run(`CREATE TABLE IF NOT EXISTS api_keys (
    owner_id TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('user', 'guild')),
    encrypted_key TEXT NOT NULL, iv TEXT NOT NULL, auth_tag TEXT NOT NULL,
    connected_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (owner_id, scope))`);
  db.run(`
    CREATE TABLE IF NOT EXISTS guild_settings (
      guild_id TEXT PRIMARY KEY,
      default_model TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migration: Add free_models_only column
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(guild_settings)").all();
  const hasFreeModelsOnly = columns.some((c) => c.name === "free_models_only");
  if (!hasFreeModelsOnly) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN free_models_only INTEGER NOT NULL DEFAULT 0
    `);
  }

  // Migration: Add show_llm_details column
  const columnsAfterFreeModels = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasShowLlmDetails = columnsAfterFreeModels.some((c) => c.name === "show_llm_details");
  if (!hasShowLlmDetails) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN show_llm_details INTEGER NOT NULL DEFAULT 1
    `);
  }

  // Migration: Add auto_reply_channels column (JSON array)
  const columnsAfterLlmDetails = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasAutoReplyChannels = columnsAfterLlmDetails.some((c) => c.name === "auto_reply_channels");
  if (!hasAutoReplyChannels) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN auto_reply_channels TEXT DEFAULT NULL
    `);
  }

  // Migration: Add web_search_enabled column (off by default: every search is billed)
  const columnsAfterAutoReply = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasWebSearchEnabled = columnsAfterAutoReply.some((c) => c.name === "web_search_enabled");
  if (!hasWebSearchEnabled) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN web_search_enabled INTEGER NOT NULL DEFAULT 0
    `);
  }

  // Migration: Add reasoning_display_enabled column (off by default: reasoning is private)
  const columnsAfterWebSearch = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasReasoningDisplayEnabled = columnsAfterWebSearch.some(
    (c) => c.name === "reasoning_display_enabled",
  );
  if (!hasReasoningDisplayEnabled) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN reasoning_display_enabled INTEGER NOT NULL DEFAULT 0
    `);
  }

  // Migration: Add twitter_expand_enabled column (on by default: tweet expansion is free)
  const columnsAfterReasoningDisplay = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasTwitterExpandEnabled = columnsAfterReasoningDisplay.some(
    (c) => c.name === "twitter_expand_enabled",
  );
  if (!hasTwitterExpandEnabled) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN twitter_expand_enabled INTEGER NOT NULL DEFAULT 1
    `);
  }

  // Migration: Add history_enabled column (off by default: persistence is opt-in)
  const columnsAfterTwitterExpand = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasHistoryEnabled = columnsAfterTwitterExpand.some((c) => c.name === "history_enabled");
  if (!hasHistoryEnabled) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN history_enabled INTEGER NOT NULL DEFAULT 0
    `);
  }

  if (
    !db
      .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
      .all()
      .some((c) => c.name === "discord_tools_enabled")
  ) {
    db.run(
      "ALTER TABLE guild_settings ADD COLUMN discord_tools_enabled INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (
    !db
      .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
      .all()
      .some((c) => c.name === "cron_enabled")
  ) {
    db.run("ALTER TABLE guild_settings ADD COLUMN cron_enabled INTEGER NOT NULL DEFAULT 0");
  }

  if (
    !db
      .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
      .all()
      .some((column) => column.name === "reply_gate_enabled")
  ) {
    db.run("ALTER TABLE guild_settings ADD COLUMN reply_gate_enabled INTEGER NOT NULL DEFAULT 0");
  }
  if (
    !db
      .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
      .all()
      .some((column) => column.name === "image_generation_enabled")
  ) {
    db.run(
      "ALTER TABLE guild_settings ADD COLUMN image_generation_enabled INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (
    !db
      .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
      .all()
      .some((column) => column.name === "transcription_enabled")
  ) {
    db.run(
      "ALTER TABLE guild_settings ADD COLUMN transcription_enabled INTEGER NOT NULL DEFAULT 0",
    );
  }

  // Migration: Add the optional guild settings administrator role
  const columnsAfterHistory = db
    .query<{ name: string }, []>("PRAGMA table_info(guild_settings)")
    .all();
  const hasAdminRoleId = columnsAfterHistory.some((c) => c.name === "admin_role_id");
  if (!hasAdminRoleId) {
    db.run(`
      ALTER TABLE guild_settings
      ADD COLUMN admin_role_id TEXT
    `);
  }

  for (const [name, definition] of [
    ["allowed_channels", "TEXT"],
    ["settings_version", "INTEGER NOT NULL DEFAULT 0"],
    ["updated_by", "TEXT"],
    ["release_announce_channel_id", "TEXT"],
    ["llm_params", "TEXT"],
    ["system_prompt", "TEXT"],
    ["message_search_enabled", "INTEGER NOT NULL DEFAULT 0"],
    ["code_execution_enabled", "INTEGER NOT NULL DEFAULT 0"],
    ["code_execution_network_enabled", "INTEGER NOT NULL DEFAULT 0"],
  ]) {
    if (!columnsAfterHistory.some((column) => column.name === name)) {
      db.run(`ALTER TABLE guild_settings ADD COLUMN ${name} ${definition}`);
    }
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS channel_settings (
      channel_id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      model TEXT,
      system_prompt TEXT,
      llm_params TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (guild_id) REFERENCES guild_settings(guild_id)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS user_settings (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      model TEXT,
      system_prompt TEXT,
      llm_params TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (guild_id, user_id),
      FOREIGN KEY (guild_id) REFERENCES guild_settings(guild_id)
    )
  `);

  db.run("CREATE TABLE IF NOT EXISTS bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

  const turnsTable = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turns'",
    )
    .get();
  const hasTurns = turnsTable !== null && turnsTable !== undefined;
  if (hasTurns) {
    const migrateConversationStore = db.transaction(() => {
      db.run("DROP TABLE IF EXISTS turn_messages");
      db.run("DROP TABLE IF EXISTS turns");
      db.run("DROP TABLE IF EXISTS sessions");
      db.run("UPDATE guild_settings SET history_enabled = 0");
    });
    migrateConversationStore.immediate();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS reply_records (
      trigger_msg_id  TEXT PRIMARY KEY,         -- 返答した発言の message ID
      channel_id      TEXT NOT NULL,
      guild_id        TEXT NOT NULL,
      status          TEXT NOT NULL CHECK(status IN ('pending','completed','stopped','failed')),
      page_count      INTEGER,                  -- 確定時の総ページ数。初回の確定までは NULL
      finalized_at    INTEGER,                  -- 初回の確定時刻（ms）。それまでは NULL
      created_at      INTEGER NOT NULL,
      settled_at      INTEGER,                  -- 最後の確定時刻（ms）。確定のたびに必ず増える
      first_page_id   INTEGER                   -- 最初のページの message ID。ページが無ければ NULL
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS reply_pages (
      page_msg_id     TEXT PRIMARY KEY,
      trigger_msg_id  TEXT NOT NULL REFERENCES reply_records(trigger_msg_id) ON DELETE CASCADE,
      seq             INTEGER NOT NULL,
      UNIQUE (trigger_msg_id, seq)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS reply_generations (
      trigger_msg_id  TEXT NOT NULL REFERENCES reply_records(trigger_msg_id) ON DELETE CASCADE,
      seq             INTEGER NOT NULL,         -- 生成を始めた順
      generation_id   TEXT NOT NULL,            -- OpenRouter の gen-...
      server_tools    INTEGER NOT NULL DEFAULT 0 CHECK (server_tools IN (0,1)), -- サーバーツールを渡したか
      PRIMARY KEY (trigger_msg_id, seq)
    )
  `);
  const generationColumns = db
    .query<{ name: string }, []>("PRAGMA table_info(reply_generations)")
    .all();
  if (!generationColumns.some((column) => column.name === "key_source"))
    db.run(
      "ALTER TABLE reply_generations ADD COLUMN key_source TEXT NOT NULL DEFAULT 'default' CHECK (key_source IN ('user','guild','default'))",
    );
  if (!generationColumns.some((column) => column.name === "mcp"))
    db.run(
      "ALTER TABLE reply_generations ADD COLUMN mcp INTEGER NOT NULL DEFAULT 0 CHECK (mcp IN (0,1))",
    );
  const recordColumns = db.query<{ name: string }, []>("PRAGMA table_info(reply_records)").all();
  if (!recordColumns.some((column) => column.name === "recovered"))
    db.run(
      "ALTER TABLE reply_records ADD COLUMN recovered INTEGER NOT NULL DEFAULT 0 CHECK (recovered IN (0,1))",
    );
  db.run("CREATE INDEX IF NOT EXISTS idx_reply_records_finalized ON reply_records(finalized_at)");
  for (const [name, type] of [
    ["settled_at", "INTEGER"],
    ["first_page_id", "INTEGER"],
    ["model", "TEXT"],
  ])
    if (!recordColumns.some((column) => column.name === name))
      db.run(`ALTER TABLE reply_records ADD COLUMN ${name} ${type}`);
  // On every start, not only when the column is added: a previous version that is still running
  // against the same database records pages without it.
  db.run(`UPDATE reply_records SET first_page_id = (
      SELECT CAST(page_msg_id AS INTEGER) FROM reply_pages
      WHERE reply_pages.trigger_msg_id = reply_records.trigger_msg_id AND seq = 0
    ) WHERE first_page_id IS NULL`);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_reply_records_latest ON reply_records(channel_id, first_page_id)",
  );
  // AUTOINCREMENT, or a deleted report's ID could later open the conversation of another report.
  // No CHECK on reason: SQLite can add a value to one only by rebuilding the table.
  db.run(`
    CREATE TABLE IF NOT EXISTS reply_reports (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_msg_id  TEXT NOT NULL REFERENCES reply_records(trigger_msg_id) ON DELETE CASCADE,
      reporter_id     TEXT NOT NULL,
      reason          TEXT NOT NULL,
      reported_at     INTEGER NOT NULL,
      UNIQUE (trigger_msg_id, reporter_id)
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_reply_reports_reported ON reply_reports(reported_at)");
  // reply_pages には入れない。会話の窓は、登録されたページをすべて返答の本文として読み、
  // 1 つでも見つからなければそのやり取りを外すからである。
  db.run(`
    CREATE TABLE IF NOT EXISTS reply_results (
      result_msg_id   TEXT PRIMARY KEY,         -- コード実行の結果か、MCP の確認カードを載せたメッセージ
      trigger_msg_id  TEXT NOT NULL REFERENCES reply_records(trigger_msg_id) ON DELETE CASCADE
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_reply_results_trigger ON reply_results(trigger_msg_id)");
  const resultColumns = db.query<{ name: string }, []>("PRAGMA table_info(reply_results)").all();
  if (!resultColumns.some((column) => column.name === "kind"))
    db.run(
      "ALTER TABLE reply_results ADD COLUMN kind TEXT NOT NULL DEFAULT 'shell' CHECK (kind IN ('shell','mcp_card'))",
    );
  db.run(`CREATE TABLE IF NOT EXISTS cron_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    user_id TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron','interval','once')), expr TEXT NOT NULL,
    silent INTEGER NOT NULL DEFAULT 0 CHECK (silent IN (0,1)),
    web_search INTEGER NOT NULL DEFAULT 0 CHECK (web_search IN (0,1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done')),
    next_run_at INTEGER, last_run_at INTEGER, fail_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, CHECK (status != 'active' OR next_run_at IS NOT NULL))`);
  db.run("CREATE INDEX IF NOT EXISTS idx_cron_jobs_due ON cron_jobs (status, next_run_at)");
  db.run("CREATE INDEX IF NOT EXISTS idx_cron_jobs_guild ON cron_jobs (guild_id)");
  db.run(`CREATE TABLE IF NOT EXISTS cron_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    user_id TEXT NOT NULL, target_job_id INTEGER, target_version INTEGER,
    name TEXT NOT NULL, prompt TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron','interval','once')), expr TEXT NOT NULL,
    silent INTEGER NOT NULL CHECK (silent IN (0,1)), web_search INTEGER NOT NULL DEFAULT 0 CHECK (web_search IN (0,1)),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL)`);
  for (const table of ["cron_jobs", "cron_proposals"] as const) {
    const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!columns.some((column) => column.name === "web_search"))
      db.run(
        `ALTER TABLE ${table} ADD COLUMN web_search INTEGER NOT NULL DEFAULT 0 CHECK (web_search IN (0,1))`,
      );
  }
  db.run(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id              TEXT PRIMARY KEY,           -- Bot が作る UUID
      guild_id        TEXT NOT NULL,
      name            TEXT NOT NULL,              -- ツール名の一部になる。a-z、0-9 で 1〜16 文字
      url             TEXT NOT NULL,              -- 暗号化しない。クエリを含む URL は登録できない
      registered_by   TEXT NOT NULL,              -- 登録した人のユーザー ID
      everyone        INTEGER NOT NULL DEFAULT 0 CHECK (everyone IN (0,1)),
      encrypted_token TEXT, iv TEXT, auth_tag TEXT, -- token の無い MCP サーバでは NULL
      version         INTEGER NOT NULL DEFAULT 1, -- 使える人、ツールの定義、区分を変えるたびに増やす
      created_at      INTEGER NOT NULL,
      UNIQUE (guild_id, name)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS mcp_server_users (
      server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      user_id   TEXT NOT NULL,
      PRIMARY KEY (server_id, user_id)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS mcp_server_tools (
      server_id  TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,                   -- MCP サーバでのツール名
      definition TEXT NOT NULL,                   -- name、description、inputSchema、annotations の JSON
      access     TEXT NOT NULL DEFAULT 'unused' CHECK (access IN ('unused','read','write')),
      changed    INTEGER NOT NULL DEFAULT 0 CHECK (changed IN (0,1)), -- 選んだ後に定義が変わり、選び直しを待つ
      PRIMARY KEY (server_id, name)
    )
  `);
  for (const [table, name] of [
    ["guild_settings", "image_model"],
    ["guild_settings", "transcription_model"],
    ["channel_settings", "image_model"],
    ["user_settings", "image_model"],
    ["mcp_servers", "sign_in_id"], // ブラウザでのサインインごとの UUID。サインインしていない登録では NULL
  ] as const) {
    const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!columns.some((column) => column.name === name))
      db.run(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
  }
}
