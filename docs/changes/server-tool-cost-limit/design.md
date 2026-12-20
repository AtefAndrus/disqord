---
title: "サーバーツールの費用の上限"
status: investigating
priority: low
summary: "stop_server_tools_when の max_cost と step_count_is を使い、1 回の応答で Web 検索などの server tool に使う費用と回数に上限を掛ける"
---

# サーバーツールの費用の上限

## Why

Web 検索などの server tool は OpenRouter の側で実行され、その費用はリクエストの費用に含まれる。
今の Bot が server tool に掛けている上限は、Web 検索の `max_uses`（1 リクエストあたり 4 回）と、OpenRouter が既定で掛ける 1 リクエスト 30 step だけであり、費用そのものの上限は無い。
`max_uses` は Anthropic 以外のモデルの native 検索には効かず、1 回の応答は複数のリクエストを送るので、1 回の応答の検索の回数も費用も、今の Bot からは上限を言えない。
OpenRouter の `stop_server_tools_when` は、server tool の実行を費用や step の数で止める条件をリクエストに載せる仕組みである。
これを使って 1 回の応答の server tool の費用に上限を掛けられるか、[コード実行](../code-execution/design.md) が計画する実行回数の予算とどう合わせるかを決める。

## 依存 / 関連 change

- 連携: [コード実行](../code-execution/design.md) — `runToolLoop()` に server tool の実行回数の予算を持たせ、残りを毎ターン `max_tool_calls` として送り、`stop_server_tools_when` は呼び出し側から指定させない設計である。本 change は同じ予算を `stop_server_tools_when` の `step_count_is` として送り、費用の条件 `max_cost` を加える。どちらが先に実装されても予算は 1 つにする（Design の「コード実行の予算との関係」）
- 連携: [openrouter:web_fetch の server tool](../web-fetch-tool/design.md) — server tool を 1 つ増やす change であり、本 change の上限を共有する
- 連携: [プロンプトキャッシュの指定](../prompt-caching/design.md) — 予算が尽きたターンから server tool を `tools` から外すと、Anthropic ではツール定義の変更としてキャッシュ全体が無効になる
- 連携: [定期実行に flex の service tier を使う](../cron-flex-tier/design.md) — 定期実行の Web 検索のリクエストにも本 change の上限を載せる
- 関連: [画像生成](../image-generation/design.md) — 画像の生成は Images API を client tool から呼ぶので、server tool の上限の対象にならない。同 change は画像の費用を自分で数える

## Goals / Non-Goals

**Goals:**

- 1 回の応答（`runToolLoop` 1 回と、`generateChatResponse` の再試行を合わせたもの）で server tool に使う費用と step の数に上限を掛ける。
- 定期実行の 1 回の実行にも同じ上限を掛ける。
- [コード実行](../code-execution/design.md) の実行回数の予算と、1 つの予算として扱う。

**Non-Goals:**

- client tool（過去の発言の読み込み、Discord 操作、画像生成など）の費用。これらは Bot が実行し、OpenRouter の server tool の loop の外にある。
- 上限の値を guild 設定にすること。
- Web 検索の `max_uses` を外すこと（理由は Decisions）。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 上限を掛ける単位 | 1 回の応答。定期実行は 1 回の実行 | 払う側が費用を意識するのは 1 回の応答である。リクエスト単位の上限を全ターンへ同じ値で送ると、1 回の応答の上限はリクエストの数だけ倍になる |
| 予算を持つ場所 | `runToolLoop()`。毎ターン、残りの予算から `stop_server_tools_when` を作って載せ、ターンの usage から使った分を引く | `requestFields` は全ターンへ同じ値を送る仕組みなので、減っていく値には使えない。上限は server tool の全種類で共有されるので、tool ごとではなく loop が持つ |
| 送るフィールド | `stop_server_tools_when` に `step_count_is` と `max_cost` の 2 つの条件を入れる。`max_tool_calls` は送らない。両方を loop が所有するフィールド（`LOOP_OWNED_REQUEST_FIELDS`）に加え、`requestFields` から取り除く | `stop_server_tools_when` を送ると `max_tool_calls` は無視される（OpenAPI 定義）。`max_cost` だけを送ったとき、既定の 30 step の上限が残るかは文書に無いので、step の上限を `step_count_is` で明示する |
| step の上限の値 | [コード実行](../code-execution/design.md) の実行回数の予算と同じ値と同じ数え方を使う | 2 つの change で別々の回数の上限を持つと、どちらが先に効いたかが分からなくなる。ただし、`step_count_is` の 1 step が `max_tool_calls` と同じく server tool の呼び出し 1 回にあたるかは未確認であり、Phase 0 で確認する |
| 費用の上限の値 | **要判断**（運営者が決める） | 上限が低すぎると、検索の結果が足りないまま答えることになり、高すぎると上限の意味が無い。払う側は既定の鍵ではサービスの運営者、接続した鍵ではサーバーか利用者であり、どの水準にするかは運営の方針で決まる |
| 使った分の数え方 | ターンの usage が報告した費用を引く。引く値（`usage.cost` か `usage.cost_details.server_tool_cost`）は、Phase 0 で確認した `max_cost` の数える範囲に合わせる。費用が報告されないターンは、そのターンに送った残りの全額を使ったものとして扱う | 報告の無いターンを 0 と見なすと、実行したのに予算が減らない。コード実行の予算と同じく安全側に倒す |
| 上限を超えた分 | 受け入れる。1 リクエストあたり、上限を超えた step の費用と、ツールを使わない最後の 1 回の推論の分だけ超えうる | `max_cost` は、累計が上限を超えた後に止まる。止まるときにモデルが出していた呼び出しは実行され、ツールを使えない最後の 1 回で答えを書かせる（OpenAPI 定義の `StopServerToolsWhen`）。超える分は、上限を超えた後のターンで server tool を外すことで、1 回の応答の中で 1 回分に抑える |
| 予算が尽きた後のターン | server tool を `tools` から外す | 残りを 0 にした条件（`step_count: 0` や `max_cost_in_dollars: 0`）の扱いは文書に無い。外す方法は、コード実行の予算と同じである。外したターンでは Anthropic のキャッシュ全体が無効になる |
| Web 検索の `max_uses` | 残す | `max_uses` は、OpenRouter のエンジンと Anthropic の native 検索で検索の回数を確実に止め、超えた呼び出しは課金されない。費用の上限は超えた後に効くので、回数の上限の代わりにならない |
| Web 検索を外した再試行 | `generateChatResponse` が Web 検索の失敗の後に検索なしで答え直すとき、失敗した試行は、送った残りの全額を使ったものとして予算から引く | 失敗した試行の usage は得られない。失敗した検索に課金があるかも分からないので、安全側に倒す |
| 定期実行 | `generateScheduledResponse` の 1 回のリクエストに、同じ上限をそのまま載せる | 定期実行は loop を使わず、server tool を載せるリクエストは 1 回の実行に 1 回だけである（検索なしの再送には server tool が無い） |

## Design

### 今の動作

`chatService.ts` の `runChatLoop` は、Web 検索が有効なら `buildWebSearchServerTool(engine)` を、Web 検索が無効で会話履歴を読み、モデルが tool に対応するなら `openrouter:datetime` を、`runToolLoop` の `serverTools` に渡す。
`runToolLoop`（`src/llm/toolLoop.ts`）は、client tool と server tool を合わせた `tools` を最初に一度だけ作り、全ターンへ同じものを送る。
1 回の応答のリクエストは、`tool_choice: "auto"` のターンが最大 4 回と `tool_choice: "none"` の最後のターンで最大 5 回（`MAX_TURNS`）であり、文脈の溢れからの回復などの再送がこれに加わる。

Web 検索の tool（`src/llm/tools/webSearch.ts`）は、`max_uses` に `MAX_SEARCHES`（4）を、`max_total_results` に 20 を指定する。
リクエストには `max_tool_calls` も `stop_server_tools_when` も載せていないので、OpenRouter の既定の 30 step が 1 リクエストごとに効く。
`max_uses` は 1 リクエストの上限なので、1 回の応答の検索は、server tool が実行されるリクエストの数だけ増えうる。
設定パネルで Web 検索を有効にするときの説明（`describeSearchBilling`）も、上限を「モデルへのリクエスト1回あたり」と書いている。
`tool_choice: "none"` の最後のターンで server tool が実行されるかは文書に無く、未確認である。

`generateChatResponse` は、Web 検索の失敗（`WebSearchFailedError`）で何も表示していなければ、Web 検索を外して 1 回答え直す。
定期実行の `generateScheduledResponse` は loop を使わず、Web 検索を載せた 1 回のリクエストと、失敗したときの検索なしの再送だけを送る。

費用の観測は今もできる。
`mapResponsesUsage`（`src/llm/openrouter.ts`）は `usage.cost`、`usage.cost_details.server_tool_cost`、`usage.server_tool_use_details` の `tool_calls_requested`、`tool_calls_executed`、`web_search_requests` を読む。
footer は `Cost:` と `Searches:` を出し、使用量の記録（`usage_logs`）は `cost` と `server_tool_cost` を保存する。

### OpenRouter の上限の仕組み

`ResponsesRequest` には、server tool の loop を止めるリクエスト直下のフィールドが 2 つある（OpenAPI 定義と Server Tools のガイド）。

- `max_tool_calls`: server tool の step の合計の上限。既定と最大が 30 で、server tool の呼び出し 1 回が 1 step を使う。尽きると、モデルに集めた情報で答えを書かせる。`stop_server_tools_when` があると無視される。
- `stop_server_tools_when`: 止める条件の配列（1 個以上）で、どれか 1 つが成り立つと止まる。条件は `step_count_is`（`step_count`）、`has_tool_call`（`tool_name`）、`max_tokens_used`（`max_tokens`）、`max_cost`（`max_cost_in_dollars`）、`finish_reason_is`（`reason`）の 5 種類である。条件が成り立ったときにモデルが tool の呼び出しを出していれば、それを実行し、tool の呼び出しを禁じた最後の 1 回で自然文の答えを書かせる。

`max_cost` は「loop 全体の累計の費用が上限を超えたら止める」と定義されている。
累計にモデルの推論の費用が含まれるのか、server tool の費用だけなのかは書かれておらず、未確認である。
推論の費用も含むなら、高いモデルでは検索を 1 回もしないうちに上限に達しうる。
provider の native の tool（`engine: "native"` の検索など）は、OpenRouter が数える `tool_calls_requested` に含まれない（Server Tools のガイド）。
native の検索の費用と回数を `max_cost` や `step_count_is` が止めるかも未確認である。
止まらないなら、Anthropic 以外の native 検索の費用を止める手段は、エンジンの選択だけのままになる。

### コード実行の予算との関係

[コード実行](../code-execution/design.md) は、`runToolLoop()` に server tool の実行回数の予算（既定 8）を持たせ、残りを毎ターン `max_tool_calls` として送り、ターンの `tool_calls_requested` を予算から引く。
同 change は、`stop_server_tools_when` を送ると `max_tool_calls` が無視されるので、`stop_server_tools_when` を呼び出し側から指定させないと決めている。

本 change は、その予算を置き換えずに広げる。

- 回数の予算は同じ 1 つの値と数え方（`tool_calls_requested` を引き、報告の無いターンは全量を使ったと見なす）のまま、送り方を `max_tool_calls` から `stop_server_tools_when` の `step_count_is` に変える。
- 同じ配列に費用の予算の `max_cost` を足す。
- `max_tool_calls` と `stop_server_tools_when` の両方を、loop が所有するフィールドとして `requestFields` から取り除く。呼び出し側から指定させないという同 change の決定は、そのまま保たれる。
- 予算が尽きたら server tool を外すことも同じである。

この置き換えは、`step_count_is` の 1 step が `max_tool_calls` の 1 step と同じ数え方であるときに限って成り立つ。
`step_count_is` が数えるのがモデルの 1 回の応答（並列の呼び出しを複数含みうる）であれば、回数の予算は `step_count_is` で表せず、費用の条件と回数の条件のどちらかを諦めることになる。
Phase 0 でこれを確認してから `status` を進める。

先に実装される change が loop の予算を作り、後の change がそれを広げる。
本 change が先なら、回数の予算も本 change で作る。
同 change が先なら、本 change は送り方の変更と費用の予算の追加だけを行い、同 change の Decisions の「1 発言あたりの実行回数」の行を、送るフィールドに合わせて書き換える。

### 変更対象ファイル

- 修正: `src/types/index.ts` — `ChatCompletionRequest` に `stop_server_tools_when` を足す
- 修正: `src/llm/toolLoop.ts` — 回数と費用の予算を持ち、毎ターン `stop_server_tools_when` を作る。`LOOP_OWNED_REQUEST_FIELDS` に `max_tool_calls` と `stop_server_tools_when` を足す。予算が尽きたターンから server tool を外す
- 修正: `src/services/chatService.ts` — Web 検索を外した再試行の前に、失敗した試行の分を予算から引く。`generateScheduledResponse` のリクエストに上限を載せる
- 修正: `src/llm/tools/webSearch.ts` — `describeSearchBilling` の説明に、1 回の応答あたりの費用の上限を足す。`max_uses` の説明は今のまま 1 リクエストあたりとする

## Tasks

### Phase 0: 実測（有料）

- [ ] 並列で複数回検索させる質問を `step_count_is: 1` で送り、`tool_calls_requested` と `web_search_requests` から、1 step が呼び出し 1 回か、モデルの応答 1 回かを確認する
- [ ] 1 回の検索より低い `max_cost` を、推論の高いモデルと安いモデルで送り、検索が実行されるか、止まったときの `cost` と `server_tool_cost` から、`max_cost` の累計が推論の費用を含むかを確認する
- [ ] `max_cost` だけを送ったとき、既定の 30 step の上限が残るかを確認する
- [ ] Anthropic 以外のモデルで `engine: "native"` の検索に `max_cost` を送り、止まるかを確認する
- [ ] 条件で止まったことが結果のどこかに示されるかを確認する
- [ ] 結果で Decisions を見直し、費用の上限の値を運営者に決めてもらい、`status` を `planned` にする

### Phase 1: 実装

- [ ] `runToolLoop()` の予算を実装し、毎ターンの `stop_server_tools_when` が残りの予算から作られること、報告の無いターンで全額が引かれること、尽きた後のターンで server tool が外れること、`requestFields` に入れた `max_tool_calls` と `stop_server_tools_when` が送られないことをテストで固定する
- [ ] Web 検索を外した再試行で、失敗した試行の分が予算から引かれることと、定期実行のリクエストに上限が載ることをテストで固定する
- [ ] [コード実行](../code-execution/design.md) の design が残っていれば、Decisions の「1 発言あたりの実行回数」の行と Tasks の該当項目を、送るフィールドに合わせて書き換える
- [ ] Web 検索を有効にして `bun run e2e search` を、Web 検索と会話履歴を有効にして `bun run e2e read-earlier` を（server tool を載せた複数ターンの応答を通る）、定期実行と Web 検索を有効にして `bun run e2e cron-search` を実行する
- [ ] `docs/changes/server-tool-cost-limit/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- 上限で検索が止まった応答では、モデルは集めた情報が足りないまま答える。止まったことを利用者に示すかは、止まったことが結果から分かるか（Phase 0）で決める。
- 予算が尽きた後に server tool を外すと、そのターンのツール定義が前のターンと変わる。Anthropic は、推論を保持するモデルでツール定義を変えたリクエストに、前の推論のブロックを送り返すと 400 を返すことがある（Anthropic の Tool use with prompt caching）。OpenRouter が送り返す推論の item がこれに当たるかは未確認である。当たる場合、loop の既存の「推論の item を除いた再送」で回復できるかを Phase 1 のテストで確認する。
- 推論の費用も `max_cost` に数えられる場合、費用の上限は server tool の費用の上限ではなく、server tool を使う間の応答全体の費用の上限になる。その場合に値をどう決めるかは、運営者の判断に含める。

## 参照

- [OpenRouter Server Tools](https://openrouter.ai/docs/guides/features/server-tools.md) — Tool Call Limits の `max_tool_calls` と `stop_server_tools_when`、`server_tool_use_details` の各数の意味、費用が `usage.cost` に含まれること
- [OpenRouter Web Search](https://openrouter.ai/docs/guides/features/server-tools/web-search.md) — `max_uses` と、それが server tool の step の予算も使うこと
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `ResponsesRequest.max_tool_calls`、`StopServerToolsWhen` と `StopServerToolsWhenCondition` の 5 種類の条件（`StopServerToolsWhenMaxCost` の `max_cost_in_dollars` など）
- [Anthropic Tool use with prompt caching](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching) — ツール定義の変更が無効にするキャッシュの範囲と、推論を保持するモデルでの 400
