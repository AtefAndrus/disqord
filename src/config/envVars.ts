export interface EnvVarDefinition {
  name: string;
  required: boolean;
  description: string;
  default?: string;
}

export const envVarDefinitions: EnvVarDefinition[] = [
  { name: "DISCORD_TOKEN", required: true, description: "Discord Bot Token" },
  { name: "DISCORD_APPLICATION_ID", required: true, description: "Discord Application ID" },
  { name: "OPENROUTER_API_KEY", required: true, description: "OpenRouter API Key" },
  {
    name: "ENCRYPTION_KEY",
    required: false,
    description:
      "OpenRouter 接続キーと MCP サーバの token の暗号化用キー（hex 64 文字）。未設定なら接続機能を無効化し、token の要る MCP サーバを登録できない",
  },
  {
    name: "ALLOW_UNAUTHENTICATED",
    required: false,
    description: "未接続時にデフォルトキーを使わせる（false には ENCRYPTION_KEY が必要）",
    default: "true",
  },
  {
    name: "OAUTH_CALLBACK_URL",
    required: false,
    description: "OpenRouter 接続の公開コールバック URL。未設定ならコードを貼り付けて接続",
  },
  {
    name: "NODE_ENV",
    required: false,
    description: "アプリ動作モード（development または production）",
    default: "development",
  },
  {
    name: "DATABASE_PATH",
    required: false,
    description: "SQLiteパス",
    default: "data/disqord.db",
  },
  {
    name: "DEFAULT_MODEL",
    required: false,
    description: "デフォルトモデル",
    default: "google/gemma-4-26b-a4b-it:free",
  },
  {
    name: "HEALTH_PORT",
    required: false,
    description: "ヘルスチェック用HTTPポート",
    default: "3000",
  },
  {
    name: "ADMIN_API_SECRET",
    required: false,
    description: "管理API HMAC署名検証用シークレット（未設定時は /admin/* が 503）",
  },
  {
    name: "ADMIN_API_BASE_URL",
    required: false,
    description: "調査する bot の管理 API のベース URL（`bun scripts/admin.ts` だけが使う）",
  },
  {
    name: "LOG_DIR",
    required: false,
    description: "ログファイル保存ディレクトリ（本番のみ書込み、未設定でno-op）",
  },
  {
    name: "LOG_MAX_BYTES",
    required: false,
    description: "ログローテーション閾値（バイト）",
    default: "10485760",
  },
  {
    name: "WEB_SEARCH_ENGINE",
    required: false,
    description:
      "Web検索のエンジン（perplexity / exa / parallel / native / auto / firecrawl）。料金はエンジンごとに異なる",
    default: "perplexity",
  },
  {
    name: "IMAGE_GENERATION_ENABLED",
    required: false,
    description:
      "画像生成を使えるようにする（true / false）。使うサーバーは /config でも有効にする",
    default: "false",
  },
  {
    name: "IMAGE_GENERATION_MODEL",
    required: false,
    description:
      "サーバー、チャンネル、利用者が選んでいないときに画像生成に使うモデル。1 枚あたりの費用はモデルごとに異なる",
    default: "meta/muse-image-2",
  },
  {
    name: "TRANSCRIPTION_ZDR_REQUIRED",
    required: false,
    description:
      "音声の文字起こしを、録音を保存しない事業者だけに限る（true または false）。false なら選べるモデルが増えるが、録音を保存する事業者にも送りうる",
    default: "true",
  },
  {
    name: "CODE_EXECUTION_ENABLED",
    required: false,
    description:
      "コード実行を使えるようにする（true または false）。false ならサーバーの設定に関係なく使わず、設定の項目も出さない",
    default: "false",
  },
  {
    name: "CODE_EXECUTION_ALLOWED_DOMAINS",
    required: false,
    description:
      "コード実行に通信を許可したサーバーで、サンドボックスから接続できるホスト名（カンマ区切り。50 件、合計 3,000 文字まで。`*`、スキーム、パス、ポートは書けない）",
    default: "pypi.org,files.pythonhosted.org,registry.npmjs.org",
  },
  {
    name: "MCP_ENABLED",
    required: false,
    description:
      "外の MCP サーバのツールを使えるようにする（true または false）。true なら、サーバーの管理者が登録した URL へ Bot が接続する",
    default: "false",
  },
  {
    name: "MCP_PRIVATE_ORIGINS",
    required: false,
    description:
      "公開されていない MCP サーバのうち、登録を許すもの（`<サーバーの ID>=<origin>` をカンマ区切り。例: `123=http://mcp.internal:8080`）。書いたサーバーでだけ、アドレスの検査を外し、HTTP も許す",
  },
  {
    name: "REPLY_GATE_THRESHOLD",
    required: false,
    description: "自動応答の取捨選択で返答する確率のしきい値（0〜1）",
    default: "0.45",
  },
  {
    name: "FXTWITTER_API_BASE",
    required: false,
    description: "ツイート展開に使う fxtwitter API のベース URL",
    default: "https://api.fxtwitter.com",
  },
  {
    name: "E2E_TESTER_BOT_ID",
    required: false,
    description:
      "e2e 用テスト bot のユーザ ID。この bot からの発言にだけ応答する（NODE_ENV=production では無視）",
  },
  {
    name: "E2E_TESTER_BOT_TOKEN",
    required: false,
    description: "e2e 用テスト bot のトークン（`bun run e2e` だけが使う）",
  },
  {
    name: "E2E_CHANNEL_ID",
    required: false,
    description: "e2e の発言を送るチャンネル ID（`bun run e2e` だけが使う）",
  },
];
