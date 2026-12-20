---
title: "URL の先のページと PDF を読む"
status: investigating
priority: medium
summary: "OpenRouter の openrouter:web_fetch サーバーツールで、発言に貼られた URL の先のページや PDF をモデルが読めるようにする"
---

# URL の先のページと PDF を読む

## Why

利用者が記事や資料の URL を貼って「これを要約して」と頼んでも、今のモデルはその URL の中身を読めない。
Web 検索を有効にしたサーバーでも、モデルが受け取るのは検索結果であって、指定されたページの本文ではない。
OpenRouter の `openrouter:web_fetch` サーバーツール（beta）は、モデルが指定した URL のページか PDF を OpenRouter の側で取得し、本文をモデルに返す。
これを使い、発言に貼られた URL の先をモデルが読んで答えられるようにする。

## 依存 / 関連 change

- 連携: [コード実行](../code-execution/design.md) — server tool の item を正規化して yield する `StreamServerToolChunk` と、全 server tool で共有する `max_tool_calls` の予算を同 design が定める。本 change の item の読み取りと回数の数え方はそれに合わせる。どちらが先に入っても、後から入る側が合わせる
- 連携: [サーバーツールの費用の上限](../server-tool-cost-limit/design.md) — `stop_server_tools_when` を指定すると `max_tool_calls` が無視される。取得の費用もその上限に含まれる
- 連携: [サーバーツール付きの返答の LLM 入力を見る](../llm-input-server-tools/design.md) — server tool を渡したリクエストは「LLM 入力を見る」で入力を見られない。本 change は URL のある発言にだけ `openrouter:web_fetch` を渡すので、見られない返答はその分だけ増える
- 連携: [生成中に実行中のツール名を出す](../tool-progress-display/design.md) — 取得中であることを表示するなら、その表示の対象に `openrouter:web_fetch` を含める
- 連携: [サーバー内のメッセージ検索ツール](../message-search-tool/design.md) — 依頼した人だけが読める発言をモデルが読めるようになると、取得先の URL に会話の内容を載せて外へ送らせる攻撃で漏れうるものが増える（Design の「取得先を信頼できない URL に限らないこと」）
- 連携: [設定階層化](../settings-hierarchy/design.md) — 本 change は guild の設定を 1 つ足す

## Goals / Non-Goals

**Goals:**

- 今回の発言、その返信先、会話の窓に貼られた URL のページか PDF を、モデルが必要なときに読める。
- 取得の回数、1 回の取得で返る本文の長さ、取得先のドメインに上限を掛ける。
- 取得したことと失敗したことを、本番の調査で追えるようにログに残す。取得の item から書くログには URL の全体を書かない（Decisions の「ログに書く内容」）。OpenRouter のエラーの応答をそのまま書く既存のログは、この規則の外にある（Open Questions の「エラーのログに残る URL」）。

**Non-Goals:**

- Web 検索で見つけた、最初のリクエストに無いホストのページを読むこと。理由は Decisions の「取得できるドメイン」にある。検索で見つけたページでも、ホストが最初のリクエストにあれば読める。bot の過去の返答に付けた検索結果のリンクも最初のリクエストに含まれるので、そのホストは許される（Design の「取得できる URL の集め方」）。
- 定期実行（`/cron`）のプロンプトに書かれた URL を読むこと。`generateScheduledResponse`（`src/services/chatService.ts`）は通常の返答と別にリクエストを組み立てるので、別に設計する。
- X のポストを `openrouter:web_fetch` で読むこと。X のポストはツイート展開（`src/services/tweetService.ts`）が扱う。

**将来別 change 候補:**

- 最初のリクエストに無いホストの検索結果のページの取得 → 取得できるドメインを検索結果から足す方法を決めてから、別 change として扱う。
- 定期実行での取得 → 別 change として扱う。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 取得の手段 | `openrouter:web_fetch` を `runToolLoop()` の `serverTools` に載せる。client tool は作らない | 取得は OpenRouter の側で完結し、bot のホストから外部の URL へ接続しない（Design の「取得を行う場所」）。client tool として bot が取得すると、内部のアドレスへの接続を防ぐ検査、リダイレクトの追跡、HTML と PDF の本文抽出を bot が持つことになる |
| 有効化の設定 | `/config` の「機能」に「URL の読み取り」を足し、`guild_settings.web_fetch_enabled`（既定 0）で切り替える。Web 検索とは別の設定にする（**要判断**） | Web 検索の設定は検索 1 回ごとの課金があるため既定で無効にしている（`src/db/schema.ts` の `web_search_enabled` の注記）。取得は engine によっては無料で、費用の多くは本文のトークンである。費用の性質が違うので、URL を読みたいだけのサーバーに検索の課金を強いない。既定を無効にするのは、貼られた URL を第三者の取得サービスへ送るという、今は無いデータの流れが加わるからである |
| ツールを渡す条件 | 設定が有効で、最初のリクエストに取得できる URL が 1 つ以上あるときだけ渡す。モデルが tool に対応するかでは分けない | URL の無い発言に渡しても使われず、渡すだけで「LLM 入力を見る」で入力が見えなくなる（[llm-input-server-tools](../llm-input-server-tools/design.md)）。Web 検索の server tool も、モデルが tool に対応するかによらず渡している（`runChatLoop`） |
| 取得できるドメイン | 最初のリクエストに含まれる URL のホストを `allowed_domains` に入れる（**要判断**） | 目的は利用者が示した URL を読むことである。ドメインを限らないと、取得したページや発言に書かれた指示に従ったモデルが、攻撃者のサーバーの URL に会話の内容を載せて取得し、外へ送ることができる。限っても、貼られたページと同じドメインへの送信は防げない（Design の「取得先を信頼できない URL に限らないこと」）。この制限が防ぐのは、最初のリクエストに無いホストへの取得だけである。許されたホストなら、同じリクエストの Web 検索で新しく見つけたページも、bot の過去の返答にある検索結果のリンクも取得できる。最初のリクエストに無いホストの検索結果を読めなくなる不便は受け入れる |
| 取得しないドメイン | X（`tweetService.ts` の `TWEET_URL_PATTERN` が扱うドメイン）と Discord のドメインを `blocked_domains` に入れる | X のポストはツイート展開と `read_x_post` が扱う。ツイート展開を無効にしたサーバーで、その設定を取得で迂回させない。Discord のメッセージのリンクと添付の URL は、会話の窓、`read_earlier_messages`、`view_attachment` が、依頼した人が読める範囲を確認してから読む（`src/services/messageAuthorization.ts`）。`allowed_domains` と両方を指定したときの扱いは文書に無いので、`allowed_domains` から先に除いたうえで両方を送る |
| engine | 固定する。`auto` と `native` は使わない。`openrouter` と `exa` のどちらにするかは測定で決める（**要判断**） | `auto` はプロバイダーの native 取得を優先し、その料金はプロバイダーが決めるので、bot は事前に費用を知れない。Web 検索で `auto` を避けた理由と同じである（`src/llm/tools/webSearch.ts` の `buildWebSearchServerTool` の注記）。native 取得ではドメインの絞り込みが効くかがプロバイダーごとに違い（Web Fetch の guide の Engine Capabilities）、上の 2 行の制限が保証されない。`firecrawl` は ZDR を強制したアカウントで拒否される |
| `max_uses` | 固定の小さな値を送る。値は測定で決める（**要判断**） | 1 リクエストで取得できる回数の上限である。server tool は 1 返答のすべてのリクエストに同じものを載せるので、1 返答の上限はこの値にリクエストの数を掛けたものになる。リクエストの数は、`runToolLoop()` の `MAX_TURNS`（5）に、文脈超過からの回復、`tool_choice: "none"` を拒否された最後のリクエストの再送、推論の item を外した再送の分が加わり（`src/llm/toolLoop.ts` の turn の上限の式）、さらに `generateChatResponse` がツイートの画像か Web 検索を外して `runToolLoop()` をやり直すと、その分も加わる。1 返答の合計の上限は [サーバーツールの費用の上限](../server-tool-cost-limit/design.md) が扱う |
| `max_content_tokens` | 送る。値は測定で決める（**要判断**） | 取得した本文は OpenRouter の側でモデルの入力に入り、bot の `ContextBudget`（`src/llm/contextBudget.ts`）はその量を知らない。上限が無いと、長いページや PDF がモデルの context length を超え、返答全体が失敗する |
| `max_tool_calls` | 送らない | 全 server tool の合計の上限で、既定と最大はどちらも 30 である（openapi.json の `ResponsesRequest`）。検索の `MAX_SEARCHES`（4）と取得の `max_uses` の和はそれより小さい。1 返答あたりの予算は [コード実行](../code-execution/design.md) と [サーバーツールの費用の上限](../server-tool-cost-limit/design.md) が扱う |
| 返答に取得先を並べるか | 並べない | 検索結果のリンク（`formatSearchResultLinks`）は、利用者が知らないページを示すために付けている。取得先は利用者が自分で貼った URL なので、並べても新しい情報が無い |
| footer の表示 | 「LLM 詳細表示」の footer に `Fetches: N` を足す。N は完了した `openrouter:web_fetch` の item の数である | `usage.server_tool_use_details` で道具ごとの回数があるのは `web_search_requests` だけで、`tool_calls_requested` は全 server tool の合計である（Server Tools の guide の Usage Tracking）。取得の回数は stream の item から数えるしかない |
| ログに書く内容 | 取得の item から書くログには、取得ごとに、ホスト、`status`、`httpStatus` だけを書く。パス、クエリ、フラグメント、`title`、`error` の文字列は書かない | 貼られた URL には、署名付きの URL や、クエリにトークンを含む URL がありうる（Open Questions の「貼られた URL を第三者へ送ること」）。logger が伏せるのは Discord の interaction と webhook のトークンを含むパスだけで（`src/utils/logger.ts` の `INTERACTION_TOKEN_PATH`）、任意の URL のクエリは伏せない。`error` は OpenRouter が組み立てる文字列で、URL を含むかが分からない。ホストと状態があれば、どのサイトの取得が失敗したかは追える |
| 使用量の記録 | `usage_logs` に列を足さない | server tool の料金は `usage.cost` に含まれる（Server Tools の guide の Usage Tracking）ので、今の `cost` の列に入る（`src/db/repositories/usageRepository.ts`）。取得の料金が `cost_details.server_tool_cost` にも入るかは未確認である。取得の回数と取得先のホストはログで追う |
| 取得の失敗 | 取得を外した再試行を作らない | 失敗した取得は、`status: "failed"` と `error` を持つ結果としてモデルに返り（Web Fetch の guide の Response Format）、リクエストは続く。Web 検索の失敗のようにリクエスト全体が失敗するか（`WebSearchFailedError`）は確認していない。観測されてから扱う |

## Design

### 現在の動作

- 通常の返答と「解説する」の server tool を組み立てるのは `ChatService.runChatLoop`（`src/services/chatService.ts`）である。Web 検索が有効なら `buildWebSearchServerTool(this.webSearchEngine)` を 1 つ載せ、無効で会話の窓があり tool を使えるなら `DATETIME_SERVER_TOOL` を載せる。2 つを同時に載せることは無い。定期実行では、`generateScheduledResponse` が、Web 検索を使うジョブのリクエストに `buildWebSearchServerTool` を載せる（定期実行での取得は Non-Goals）。
- `runToolLoop()`（`src/llm/toolLoop.ts`）は、受け取った `serverTools` を client tool と合わせて最初に凍結し、毎回のリクエストへ同じものを送る。
- stream の読み取り（`src/llm/openrouter.ts` の `response.output_item.done`）が中身を読む server tool の item は `openrouter:web_search` だけで（`readWebSearchCall`）、それ以外の server tool の item は捨てる。
- 返答の履歴に残るのは assistant の本文、tool call、推論の item だけで、server tool の item は残らない（`toolLoop.ts` の `assistantMessage`）。client tool を呼んだ後の次のリクエストには、前のリクエストで取得した本文が入らない。
- usage から読むのは `server_tool_use_details` の `tool_calls_requested`、`tool_calls_executed`、`web_search_requests` と、`cost_details.server_tool_cost` である（`openrouter.ts` の usage の読み取り）。footer に出すのは `Searches: N` だけである（`src/utils/chatContainerBuilder.ts` の `buildUsageDetailsText`）。
- Web 検索の注意書き（`buildWebSearchStaticSystemMessage`）は、検索結果と Web ページの内容を非信頼データとして扱うよう指示している。

### OpenRouter の仕様

openapi.json と Web Fetch の guide（どちらも 2026-12-20 に読んだ）による。

- ツールの型は `openrouter:web_fetch` で、`parameters`（`WebFetchServerToolConfig`）に `engine`、`max_uses`、`max_content_tokens`、`allowed_domains`、`blocked_domains` を指定できる。server tool は beta で、API と動作が変わることがある。
- `engine` は `auto`（既定、native が無ければ Exa）、`native`、`openrouter`（OpenRouter が直接 HTTP で取得）、`exa`、`parallel`、`firecrawl` である。
- 料金は、Exa と Parallel が 1,000 回で $1、Firecrawl が 1,000 回で $2.50、`openrouter` が無料、native がプロバイダーの料金である。どれもモデルのトークンの料金に加わる。`openrouter` と native には 1 リクエスト 50 回の上限がある。
- `max_uses` を超えた取得はエラーを返す。上限のある API キーでは、上限に達した後の有料の取得は `key_limit_reached` を返す。
- 出力の item（`OutputWebFetchServerToolItem`）は `url`、`title`、`status`、`httpStatus`、`error`、`retrieved_at`、`content` を持ち、`OutputItems` の一つとして `response.output_item.added` と `done` で届く。stream の item に `content` が入るかは未確認である。
- 同じ item は `Inputs` にも含まれ、次のリクエストの入力として送り返せる。
- ワークスペースの管理者は、Server Tools のページで `openrouter:web_fetch` の engine の一覧とドメインの一覧を設定できる。設定が Locked なら、一覧に無い engine を指定したリクエストと、ドメインの一覧が重ならないリクエストは 403 で拒否される。
- 地域を限ったエンドポイント（`eu.openrouter.ai`、`us.openrouter.ai`）では、どの engine も使えず 403 になる。bot は `https://openrouter.ai/api/v1` を使う（`openrouter.ts` の `OPENROUTER_BASE_URL`）。

### 取得を行う場所

取得するのは OpenRouter か、OpenRouter が呼ぶ Exa などのサービスか、モデルのプロバイダーである（Server Tools の guide の Execution paths）。
bot のホストは URL へ接続しないので、bot のホストから届く内部のアドレスへ、貼られた URL を通して接続されることは無い。
OpenRouter の `openrouter` engine が、内部のアドレスやクラウドのメタデータのアドレスへの取得を拒否するかは文書に無く、未確認である。
これは OpenRouter の側のネットワークの問題だが、拒否しない場合は、そうした取得の結果がモデルの返答に載りうる。

### 取得先を信頼できない URL に限らないこと

貼られた URL は、チャンネルに書き込める誰もが選べる。
取得したページの本文には、モデルへの指示を装った文が入りうる。
Web 検索の注意書きと同じく、取得した本文を非信頼データとして扱うよう system メッセージで指示する。
加えて、URL に会話の内容を入れて取得しないよう指示する。

指示だけでは、モデルが従わない場合を防げない。
`allowed_domains` を最初のリクエストにある URL のホストに限れば、攻撃者が任意に選んだ別のドメインへの送信は OpenRouter の側で拒否される。
貼られたページ自体が攻撃者のものなら、同じドメインへの送信は防げない。
今のモデルが読めるのは、会話の窓、同じチャンネルを遡った発言、ピン留め、チャンネルとイベントの情報で、どれもそのチャンネルにいる人が読める範囲に近い。
[サーバー内のメッセージ検索ツール](../message-search-tool/design.md) のように、依頼した人だけが読める発言をモデルが読めるようになると、漏れうるものが増えるので、その change で取得との組み合わせを見直す。

### 取得できる URL の集め方

`generateChatResponse` が組み立てた最初のリクエストの、system 以外のすべてのメッセージ（今回の発言、返信先、会話の窓、「解説する」の背景の文）から、`http` と `https` の URL を集める。
user のメッセージだけでは足りない。
`buildHistoryMessages`（`src/services/chatService.ts`）は、会話の窓にある bot の返答と、bot の返答である返信先を `assistant` のメッセージとして入れるので、bot の返答に書かれた URL（Web 検索の結果のリンクなど）はそちらにある。
Discord のマークダウンで埋め込みを止める `<https://...>` の形も含める。
ホストを小文字にし、`blocked_domains` に当たるものを除いた集合を `allowed_domains` にする。
集合が空なら `openrouter:web_fetch` を渡さない。

`allowed_domains` が部分ドメインを含むか（`example.com` を許すと `www.example.com` も許すか）は文書に無く、未確認である。
実装では URL のホストをそのまま入れるので、どちらの解釈でも、貼られた URL は許される。
`blocked_domains` も同じく未確認なので、`mobile.twitter.com` のような部分ドメインを列挙する。

`serverTools` は `runToolLoop()` の開始時に凍結されるので、`read_earlier_messages` で後から読んだ発言の URL は、そのホストが最初のリクエストの URL のホストと同じときだけ取得できる。
`allowed_domains` が限るのはホストであって URL ではないので、許されたホストの別のページも取得できる。
読みたい URL のホストが最初のリクエストに無い場合は、利用者がその URL を貼り直す。

### 変更対象ファイル

- 新規: `src/llm/tools/webFetch.ts` — `buildWebFetchServerTool(allowedDomains)`（engine、`max_uses`、`max_content_tokens`、`blocked_domains` の定数を含む）、取得できる URL を集める関数、注意書きの system メッセージ
- 修正: `src/services/chatService.ts` — `runChatLoop` が `serverTools` を配列として組み立て、検索、取得、`DATETIME_SERVER_TOOL` を条件ごとに載せる。取得を載せたときは `DATETIME_SERVER_TOOL` を載せない（`DATETIME_SERVER_TOOL` の注記にある不具合を避けるにはどれか 1 つの server tool があればよいと考えられるが、取得のツールで避けられるかは未確認である）。Web 検索を外す再試行（`dropWebSearch`）では取得を外さない
- 修正: `src/llm/openrouter.ts` — 完了した `openrouter:web_fetch` の item から `url`、`status`、`httpStatus` を読み、ログと footer のために、ホストと状態だけを記録に残す。openapi.json の `OutputWebFetchServerToolItem` で必須なのは `type` と `status` だけで、Web Fetch の guide の失敗の例にも `httpStatus` が無い。そこで、`status` が文字列でない item だけを形が崩れたものとして捨て（`readWebSearchCall` と同じく、捨てても返答は続ける）、`url` が無いか URL として読めない item はホストを「不明」、`httpStatus` が無い item は HTTP の状態を無しとして記録する。`status` は、`ToolCallStatus` の定義（`in_progress`、`completed`、`incomplete`）と guide の失敗の例（`failed`）が食い違うので、`completed` だけを成功とし、それ以外の値は英小文字と `_` だけの短い文字列ならそのまま、そうでなければ「その他」として記録する[コード実行](../code-execution/design.md) の `StreamServerToolChunk` が先に入っていれば、その normalizer として足す
- 修正: `src/llm/toolLoop.ts` — 各リクエストの取得の記録を、検索と同じく返答の結果にまとめる
- 修正: `src/types/index.ts` — 取得の記録の型
- 修正: `src/bot/events/messageCreate.ts` と `src/bot/events/explainCommand.ts` — 取得の記録をログに出し（ホスト、`status`、`httpStatus` だけ）、footer へ渡す
- 修正: `src/utils/chatContainerBuilder.ts` — `buildUsageDetailsText` に `Fetches: N`
- 修正: `src/db/schema.ts`、`src/db/repositories/guildSettings.ts`、`src/services/settingsService.ts`、`src/utils/configPanel.ts`、`src/bot/events/configPanelHandler.ts` — `web_fetch_enabled` の列、設定の読み書き、「機能」のページのスイッチ。有効にしたときの案内に、取得の料金の扱いを書く
- 変更なし: `src/utils/botSelfDescription.ts` — bot が自分の機能を説明する文は `CONFIG_SWITCHES` のスイッチを順に並べるので、スイッチを足せば「URL の読み取り」も入る
- 修正: `README.md` の機能の説明、`AGENTS.md` の End-to-end 節
- 新規: `scripts/e2e/scenarios.ts` に `fetch` シナリオ
- 修正: `tests/unit/` の該当するテスト

### DBスキーマ変更

`guild_settings` に `web_fetch_enabled INTEGER NOT NULL DEFAULT 0` を足す。
`web_search_enabled` と同じく、`PRAGMA table_info` で列の有無を見て `ALTER TABLE ... ADD COLUMN` する。

### e2e

`bun run e2e fetch` は名前を指定したときだけ動かす。
対象のサーバーで「URL の読み取り」と「LLM 詳細表示」を有効にする（終わったら「URL の読み取り」を無効に戻す）。
tester bot が、このリポジトリの固定のコミットにある、合言葉を書いたファイルの URL を貼って bot をメンションし、返答に合言葉があることと、footer に `Fetches: 1` 以上があることを確認する。
合言葉はリポジトリに無ければモデルが知りえないので、返答にあれば取得したと判断できる。
default の実行に入れないのは、サーバーの設定を切り替えられず、engine によっては取得ごとに課金されるからである。

## Tasks

- [ ] `openrouter` と `exa` の engine で、HTML の記事、JavaScript で本文を描くページ、PDF の 3 種の URL を取得し、本文が取れるか、`max_content_tokens` で切られるか、`allowed_domains` と `blocked_domains` が部分ドメインに効くか、stream の item に `content` が入るかを確認する（有料の API を呼ぶので、実行する人が決める）
- [ ] Decisions の **要判断** の行（有効化の設定、取得できるドメイン、engine、`max_uses`、`max_content_tokens`）を決め、`status` を `planned` にする
- [ ] 設定の列、`/config` のスイッチ、取得の server tool の組み立てと URL の収集を実装する
- [ ] item の読み取り、ログ、footer の `Fetches: N` を実装する
- [ ] `fetch` シナリオを足し、`AGENTS.md` の End-to-end 節に実行の条件を書く
- [ ] PR の前に、`bun run e2e chat fetch search` を実行する（`chat` は URL の無い発言で取得を渡さないこと、`search` は `serverTools` を組み立て直した影響を見る。`search` に要る設定は `AGENTS.md` の End-to-end 節にある）
- [ ] `docs/changes/web-fetch-tool/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **ワークスペースの設定で拒否されるリクエスト**: 利用者やサーバーが自分の API キーを接続している場合、そのワークスペースの Server Tools の設定が Locked で、固定した engine が一覧に無いか、ドメインの一覧が重ならないと、`openrouter:web_fetch` を載せたリクエストは 403 で拒否される。そのとき URL のある発言には毎回答えられなくなる。403 の本文の形は未確認なので、拒否されたら取得を外して答え直すかは、形を確認してから決める。
- **取得の失敗がリクエスト全体の失敗になるか**: Web 検索では `Server tool "openrouter:web_search" failed` で始まるエラーでリクエスト全体が失敗することがあり、`openrouter.ts` がこれを `WebSearchFailedError` にしている。取得で同じことが起きるかは未確認である。
- **最後のリクエストでの取得**: `runToolLoop()` の最後のリクエストは `tool_choice: "none"` で送るが、`tools` は載る。このリクエストで server tool が動くかは OpenRouter の文書に無く、未確認である（[コード実行](../code-execution/design.md) の Decisions と同じ論点）。
- **client tool の後の再取得**: 取得した本文は次のリクエストへ送り返されないので、同じ返答の中で `read_earlier_messages` などを呼んだ後、モデルが同じ URL を取得し直すことがある。取得し直すのは次のリクエストで、`max_uses` はリクエストごとに数えられるので、取得し直しは `max_uses` の上限を減らさず、取得の料金とトークンの料金がそのたびに掛かる。1 返答の回数の上限は、`max_uses` とリクエストの数の積までである（Decisions の `max_uses` の行）。item を `Inputs` として送り返せば避けられるが、本文がそのまま履歴の予算に入るので、取得し直しがどれだけ起きるかを本番のログで見てから扱う。
- **貼られた URL を第三者へ送ること**: 署名付きの URL や、クエリにトークンを含む URL が貼られると、それが取得の engine の事業者へ送られる。engine の事業者のデータの扱いは事業者ごとに違い、ZDR の設定の対象外である（Server Tools の guide の ZDR enforcement）。設定を有効にするときの案内に書く。
- **エラーのログに残る URL**: OpenRouter がエラーを返すと、`handleErrorResponse`（`src/llm/openrouter.ts`）はその `message` と `metadata` をそのままログに書き、stream の途中のエラー（`throwForStreamErrorPayload`）も同じである。取得の失敗や 403 の応答の `message` か `metadata` に取得先の URL が入るなら、署名付きの URL もログに残る。エラーの応答に URL が入るかは確認していない。入ると分かったら、このログの扱いを決める。
- **beta の仕様の変化**: server tool は beta であり、パラメーターや料金が変わりうる。

## 参照

- [Web Fetch（OpenRouter）](https://openrouter.ai/docs/guides/features/server-tools/web-fetch.md)
- [Server Tools（OpenRouter）](https://openrouter.ai/docs/guides/features/server-tools.md) — Tool Call Limits、Usage Tracking、Privacy and regional availability
- [OpenRouter の OpenAPI 定義](https://openrouter.ai/openapi.json) — `WebFetchServerTool`、`WebFetchServerToolConfig`、`WebFetchEngineEnum`、`OutputWebFetchServerToolItem`、`ServerToolUseDetails`、`ResponsesRequest.max_tool_calls`
