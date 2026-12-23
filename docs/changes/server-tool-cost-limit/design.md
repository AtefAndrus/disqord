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
これを使って 1 回の応答の server tool の費用に上限を掛けられるか、[コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) の実行回数の予算とどう合わせるかを決める。

## 依存 / 関連 change

- 連携: [コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) — `runToolLoop()` に server tool の実行回数の予算を持たせ、残りを毎ターン `max_tool_calls` として送り、`stop_server_tools_when` は呼び出し側から指定させない設計である。本 change は同じ予算を `stop_server_tools_when` の `step_count_is` として送り、費用の条件 `max_cost` を加えることを検討する。`step_count_is` が `max_tool_calls` と同じ回数の上限になるかは未確認である。予算は 1 つにする（Design の「コード実行の予算との関係」）
- 連携: [URL の先のページと PDF を読む](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/web-fetch-tool/design.md) — `openrouter:web_fetch`（以下、Web 取得）を server tool に足す change であり、本 change の上限を共有する。同 change は Web 検索を外す再試行で Web 取得も外す（Decisions の「予算が尽きた後と、Web 取得の再試行の規則」）
- 連携: [プロンプトキャッシュの指定](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/prompt-caching/design.md) — 予算が尽きたターンから server tool を `tools` から外すと、Anthropic ではツール定義の変更としてキャッシュ全体が無効になる
- 連携: [定期実行に flex の service tier を使う](../cron-flex-tier/design.md) — 同 change の tier の再送で、Web 検索を載せた試行が 1 回の実行で 2 回になりうる。実行ごとの予算は本 change が持ち、再送に Web 検索を残すかは本 change の規則で決まる（Decisions の「定期実行」の行）
- 関連: [サーバーツール付きの返答の LLM 入力を見る](../llm-input-server-tools/design.md) — `openrouter:datetime` を渡す理由（Gemini の HTTP 400 の回避）を扱う。本 change は予算が尽きてもこの tool を残す（Decisions の「予算が尽きた後のターン」）
- 関連: [画像生成](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/image-generation/design.md) — 画像の生成は Images API を client tool から呼ぶので、server tool の上限の対象にならない。同 change は画像の費用を自分で数える

## Goals / Non-Goals

**Goals:**

- 1 回の応答（`generateChatResponse` が送るすべてのリクエスト。再試行で始め直す `runToolLoop` と、loop の中の再送を含む）で server tool に使う費用と step の数に上限を掛ける。
- 定期実行の 1 回の実行にも同じ上限を掛ける。
- [コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) の実行回数の予算と、1 つの予算として扱う。

**Non-Goals:**

- client tool（過去の発言の読み込み、Discord 操作、画像生成など）の費用。これらは Bot が実行し、OpenRouter の server tool の loop の外にある。
- 上限の値を guild 設定にすること。
- Web 検索の `max_uses` を外すこと（理由は Decisions）。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 上限を掛ける単位 | 1 回の応答。定期実行は 1 回の実行 | 払う側が費用を意識するのは 1 回の応答である。リクエスト単位の上限を全ターンへ同じ値で送ると、1 回の応答の上限はリクエストの数だけ倍になる |
| 予算を持つ場所 | `generateChatResponse` が 1 回の応答につき 1 つの予算を作り、試行ごとの `runToolLoop()` に同じものを渡す。`runToolLoop()` は毎ターン、残りの予算から `stop_server_tools_when` を作って載せ、ターンの usage から使った分を引く | `generateChatResponse` は、ツイートの画像を外す再試行と Web 検索を外す再試行で、新しい `runToolLoop()` を始める（`runChatLoop` を呼び直す）。予算が `runToolLoop()` の中で生まれると、再試行のたびに満額に戻る。`requestFields` は全ターンへ同じ値を送る仕組みなので、減っていく値には使えない。上限は server tool の全種類で共有されるので、tool ごとではなく応答が持つ |
| 送るフィールド | `stop_server_tools_when` に `step_count_is` と `max_cost` の 2 つの条件を入れる。`max_tool_calls` は送らない。両方を loop が所有するフィールド（`LOOP_OWNED_REQUEST_FIELDS`）に加え、`requestFields` から取り除く | `stop_server_tools_when` を送ると `max_tool_calls` は無視される（OpenAPI 定義）。`max_cost` だけを送ったとき、既定の 30 step の上限が残るかは文書に無いので、step の上限を `step_count_is` で明示する |
| step の上限の値 | [コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) の実行回数の予算と同じ値と同じ数え方を使う。ただし `step_count_is` で送った値が、`max_tool_calls` で送った値と同じ回数の上限になるとは見なさない | 2 つの change で別々の回数の上限を持つと、どちらが先に効いたかが分からなくなる。一方、`StopServerToolsWhen` は、条件が成り立った時点でモデルが出していた呼び出しを実行すると定めているので、`step_count_is` は並列の呼び出しの分だけ値を超えうる。`max_tool_calls` が同じ場面で超えた呼び出しを実行するかは文書に無い。`step_count_is` の 1 step が呼び出し 1 回にあたるかも未確認である。どちらも Phase 0 で確認し、`step_count_is` だけが超えるなら、回数の上限を保つか費用の上限を足すかを**要判断**とする（Design の「コード実行の予算との関係」） |
| 費用の上限の値 | **要判断**（運営者が決める） | 上限が低すぎると、検索の結果が足りないまま答えることになり、高すぎると上限の意味が無い。払う側は既定の鍵ではサービスの運営者、接続した鍵ではサーバーか利用者であり、どの水準にするかは運営の方針で決まる |
| 使った分の数え方 | ターンの usage が報告した費用を引く。引く値（`usage.cost` か `usage.cost_details.server_tool_cost`）は、Phase 0 で確認した `max_cost` の数える範囲に合わせる。費用が報告されないターンは、そのターンに送った残りの全額を使ったものとして扱う | 報告の無いターンを 0 と見なすと、実行したのに予算が減らない。コード実行の予算と同じく安全側に倒す |
| 上限を超えた分 | 費用は超えることを受け入れる。1 リクエストあたり、上限を超えさせた step の費用に加えて、条件が成り立った時点でモデルが出していたすべての呼び出しの費用と、ツールを使わない最後の 1 回の推論の分だけ超えうる。回数も、その時点で出ていた呼び出しの数だけ超えうる | `max_cost` は、累計が上限を超えた後に止まる。止まるときにモデルが出していた呼び出しは実行され、ツールを使えない最後の 1 回で答えを書かせる（OpenAPI 定義の `StopServerToolsWhen`）。この規則は `step_count_is` にも同じく掛かる。モデルが 1 回の応答で並列に出す呼び出しの数に上限は文書に無く、残った呼び出しが有料の検索や取得であれば、その数だけ費用が超える。`max_uses` が 1 リクエストあたりの検索の回数を止めるのは OpenRouter のエンジンと Anthropic の native 検索だけで、Anthropic 以外の native 検索とほかの有料の server tool には同じ上限が無いので、1 リクエストで超える額の上限は言えない。超える分は、上限を超えた後のターンで有料の server tool を外すことで、1 回の応答の中で 1 リクエスト分に抑える。超える額と回数を受け入れるかは「step の上限の値」の行の**要判断**に含める |
| 予算が尽きた後のターン | 有料の server tool（Web 検索、Web 取得、コード実行など）を `tools` から外す。`openrouter:datetime` は残し、それだけが残るリクエストには `stop_server_tools_when` を載せない | 残りを 0 にした条件（`step_count: 0` や `max_cost_in_dollars: 0`）の扱いは文書に無い。外す方法は、コード実行の予算と同じである。外したターンでは Anthropic のキャッシュ全体が無効になる。`openrouter:datetime` はトークンの分のほかに費用が掛からない（OpenRouter の Datetime のガイドの Pricing）。Bot は Web 検索が無効なとき、`view_attachment` が画像を返した次のターンで `google/gemini-3.8-flash` が HTTP 400 を返すのを避けるために、この tool を載せている（`chatService.ts` の `DATETIME_SERVER_TOOL` の注記と [サーバーツール付きの返答の LLM 入力を見る](../llm-input-server-tools/design.md)）。外すと、予算が尽きた後に画像の結果を送るターンでこの回避策が消える |
| Web 検索が有効な guild で予算が尽きたとき | **要判断**。Web 検索を外したターンに `openrouter:datetime` を足すかを決める | コード実行を渡さない返答では、Web 検索が有効な guild のリクエストに `openrouter:datetime` が載っていない。コード実行の予算を持つ返答では、`runChatLoop` が最初から Web 検索と並べて載せている（`anthropic/` のモデルを除く）。予算が尽きて Web 検索を外すと server tool が 1 つも無いリクエストになり、上の HTTP 400 の条件に当たる。今の Web 検索を外す再試行では、`anthropic/` 以外のモデルに `runChatLoop` が `openrouter:datetime` を渡すので、この条件に当たらない。loop の途中で `openrouter:datetime` を足すと、ツール定義がもう一度変わる |
| Web 検索の `max_uses` | 残す | `max_uses` は、OpenRouter のエンジンと Anthropic の native 検索で検索の回数を確実に止め、超えた呼び出しは課金されない。費用の上限は超えた後に効くので、回数の上限の代わりにならない |
| 再送と再試行の数え方 | loop の中の再送（文脈の溢れからの回復、`tool_choice: "none"` が拒否されたときの再送、推論の item を除いた再送）と、`generateChatResponse` の再試行（ツイートの画像を外す、Web 検索を外す）を区別しない。送ったリクエストごとに、報告された費用を引き、報告が無ければそのリクエストに送った残りの全額を引く | 再送も、server tool を載せていれば費用が掛かりうる点は通常のターンと同じである（Web 検索を外す再試行の `anthropic/` のモデルのように、server tool が残らないリクエストもある）。失敗したリクエストの usage は得られないことがあり、失敗した検索に課金があるかも分からないので、安全側に倒す |
| 予算が尽きた後と、Web 取得の再試行の規則 | 予算が尽きたら、Web 取得を含むすべての有料の server tool を外す。[URL の先のページと PDF を読む](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/web-fetch-tool/design.md) は、Web 検索を外す再試行（`dropWebSearch`）で予算の残りによらず取得も外すので、2 つの規則は食い違わない | 予算は払う側を守るための上限で、どの有料の server tool にも同じく効かなければ上限にならない。この規則では、費用が報告されないまま Web 検索で失敗した試行が残りの全額を使うので、検索を外した再試行は取得も載せずに送られる。再試行のために予算の一部を残しておくかは**要判断** |
| 定期実行 | `generateScheduledResponse` が 1 回の実行につき 1 つの予算を持ち、Web 検索を載せる試行ごとに残りを載せ、上と同じ規則で引く | [定期実行に flex の service tier を使う](../cron-flex-tier/design.md) は、flex の試行が 429 か 403 で拒否されたとき、Web 検索を残したまま tier だけを外して送り直す。そのため Web 検索を載せた試行は 1 回の実行で 2 回になりうる。拒否された試行は usage を返さないので、この規則では残りの全額を使ったと見なし、tier の再送は Web 検索を外して送ることになる。応答が始まる前に HTTP のエラーで拒否された試行を、費用を使わなかったものとして扱ってよいかは**要判断**であり、同 change の Phase 0 で拒否された試行の課金を確認してから決める。扱ってよければ、tier の再送は Web 検索を残したまま残りの予算で送る |

## Design

### 今の動作

`chatService.ts` の `runChatLoop` は、Web 検索が有効なら `buildWebTools()` の検索と取得を、Web 検索が無効で会話履歴を読み、モデルが tool に対応し、`anthropic/` のモデルでないなら `openrouter:datetime` を、`runToolLoop` の `serverTools` に渡す。
コード実行を使う返答では、これに `openrouter:shell` を加え、Web 検索が有効でも同じ条件で `openrouter:datetime` を並べる。
`runToolLoop`（`src/llm/toolLoop.ts`）は、client tool と server tool を合わせた `tools` を最初に一度だけ作り、全ターンへ同じものを送る。
1 回の応答のリクエストは、`tool_choice: "auto"` のターンが最大 4 回と `tool_choice: "none"` の最後のターンで最大 5 回（`MAX_TURNS`）であり、文脈の溢れからの回復などの再送がこれに加わる。

Web 検索の tool（`src/llm/tools/webSearch.ts`）は、`max_uses` に `MAX_SEARCHES`（4）を、`max_total_results` に 20 を指定する。
コード実行を渡さない返答のリクエストには `max_tool_calls` も `stop_server_tools_when` も載せていないので、OpenRouter の既定の 30 step が 1 リクエストごとに効く。
コード実行を渡す返答では、server tool の実行回数の予算の残りが `max_tool_calls` として載る（「コード実行の予算との関係」）。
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

[コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) は、`runToolLoop()` に server tool の実行回数の予算（既定 8）を、shell を渡す返答にだけ持たせ、残りを毎ターン `max_tool_calls` として送り、ターンの `tool_calls_requested` を予算から引く。
同 change は、`stop_server_tools_when` を送ると `max_tool_calls` が無視されるので、`stop_server_tools_when` を呼び出し側から指定させないと決めている。

本 change は、その予算を置き換えずに広げる。

- 回数の予算は同じ 1 つの値と数え方（`tool_calls_requested` を引き、報告の無いターンは全量を使ったと見なす）のまま、送り方を `max_tool_calls` から `stop_server_tools_when` の `step_count_is` に変える。
- 同じ配列に費用の予算の `max_cost` を足す。
- `max_tool_calls` と `stop_server_tools_when` の両方を、loop が所有するフィールドとして `requestFields` から取り除く。呼び出し側から指定させないという同 change の決定は、そのまま保たれる。
- 予算が尽きたら server tool を外すことも同じである。ただし本 change では、外すのは有料の server tool に限り、`openrouter:datetime` は残す（Decisions の「予算が尽きた後のターン」）。
- 予算の入れ物は `runToolLoop()` の中ではなく `generateChatResponse` で 1 回の応答につき 1 つ作り、試行ごとの `runToolLoop()` に渡す。同 change も、失敗した試行の分を予算から引くとしており、再試行をまたいで予算が続くことを前提にしている。

この置き換えで回数の予算が同じ上限として働くには、2 つの条件が要る。

- `step_count_is` の 1 step が、`max_tool_calls` の 1 step と同じく server tool の呼び出し 1 回にあたること。モデルの 1 回の応答（並列の呼び出しを複数含みうる）を数えるのであれば、回数の予算は `step_count_is` で表せない。
- 上限に達した時点で出ていた呼び出しの扱いが、2 つで同じであること。`StopServerToolsWhen` はそれらを実行すると定めており、`step_count_is` は並列の呼び出しの分だけ値を超えうる。`max_tool_calls` が上限を超えた呼び出しを実行するかは、Server Tools のガイドにも OpenAPI 定義にも書かれていない。

どちらかが成り立たなければ、`stop_server_tools_when` と `max_tool_calls` は同時に効かない（前者があると後者は無視される）ので、回数の上限を `max_tool_calls` で保つか、回数を超えうることを受け入れて費用の上限を足すかを選ぶことになる。
この選択は**要判断**であり、Phase 0 で 2 つの条件を確認してから決め、`status` を進める。

回数の予算は同 change が実装しているので、本 change は、予算を持つ返答の範囲をすべての返答へ広げることと、送り方の変更と、費用の予算の追加を行い、同 change の Decisions の「1 発言あたりの実行回数」の行を、送るフィールドに合わせて書き換える。

### 変更対象ファイル

- 修正: `src/types/index.ts` — `ChatCompletionRequest` に `stop_server_tools_when` を足す
- 修正: `src/llm/toolLoop.ts` — `IToolLoopParams` で回数と費用の予算を受け取り、毎ターン `stop_server_tools_when` を作り、loop の中の再送を含むすべてのターンで使った分を引く。`LOOP_OWNED_REQUEST_FIELDS` に `max_tool_calls` と `stop_server_tools_when` を足す。予算が尽きたターンから、`openrouter:datetime` を除く server tool を外す
- 修正: `src/services/chatService.ts` — `generateChatResponse` で 1 回の応答の予算を作り、試行ごとの `runChatLoop` に渡す。`runChatLoop` が組み立てる `serverTools` は、予算が尽きていれば有料の server tool を除く（`openrouter:datetime` は今の条件のまま渡す）。`generateScheduledResponse` は 1 回の実行の予算を持ち、試行ごとに上限を載せる
- 修正: `src/llm/tools/webSearch.ts` — `describeSearchBilling` の説明に、1 回の応答あたりの費用の上限を足す。`max_uses` の説明は今のまま 1 リクエストあたりとする

## Tasks

### Phase 0: 実測（有料）

- [ ] 並列で複数回検索させる質問を `step_count_is: 1` で送り、`tool_calls_requested` と `web_search_requests` から、1 step が呼び出し 1 回か、モデルの応答 1 回かを確認する
- [ ] 同じ質問を `max_tool_calls: 1` でも送り、`tool_calls_executed` を `step_count_is: 1` のときと比べて、上限に達した時点で出ていた呼び出しがそれぞれ実行されるかを確認する
- [ ] 1 回の検索より低い `max_cost` を、推論の高いモデルと安いモデルで送り、検索が実行されるか、止まったときの `cost` と `server_tool_cost` から、`max_cost` の累計が推論の費用を含むかを確認する
- [ ] `max_cost` だけを送ったとき、既定の 30 step の上限が残るかを確認する
- [ ] Anthropic 以外のモデルで `engine: "native"` の検索に `max_cost` を送り、止まるかを確認する
- [ ] 条件で止まったことが結果のどこかに示されるかを確認する
- [ ] 結果で Decisions を見直し、費用の上限の値を運営者に決めてもらい、`status` を `planned` にする

### Phase 1: 実装

- [ ] `runToolLoop()` の予算を実装し、毎ターンの `stop_server_tools_when` が残りの予算から作られること、報告の無いターンで全額が引かれること、尽きた後のターンで有料の server tool が外れて `openrouter:datetime` が残ること、`requestFields` に入れた `max_tool_calls` と `stop_server_tools_when` が送られないことをテストで固定する
- [ ] ツイートの画像を外す再試行と Web 検索を外す再試行で予算が満額に戻らないこと、loop の中の再送でも使った分が引かれること、予算が尽きた再試行に Web 取得を含む有料の server tool が載らず、Web 検索が無効なときと同じ条件で `openrouter:datetime` が載ることをテストで固定する
- [ ] 定期実行で、試行ごとに残りの予算が載ること、usage の無い拒否された試行の後の再送が Decisions の「定期実行」の行のとおりに組み立てられることをテストで固定する
- [ ] [コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) の design が残っていれば、Decisions の「1 発言あたりの実行回数」の行と Tasks の該当項目を、送るフィールドに合わせて書き換える
- [ ] Web 検索を有効にして `bun run e2e search` を、Web 検索と会話履歴を有効にして `bun run e2e read-earlier` を（server tool を載せた複数ターンの応答を通る）、定期実行と Web 検索を有効にして `bun run e2e cron-search` を実行する
- [ ] `docs/changes/server-tool-cost-limit/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- 上限で検索が止まった応答では、モデルは集めた情報が足りないまま答える。止まったことを利用者に示すかは、止まったことが結果から分かるか（Phase 0）で決める。
- 予算が尽きた後に server tool を外すと、そのターンのツール定義が前のターンと変わる。Anthropic は、推論を保持するモデルでツール定義を変えたリクエストに、前の推論のブロックを送り返すと 400 を返すことがある（Anthropic の Tool use with prompt caching）。OpenRouter が送り返す推論の item がこれに当たるかは未確認である。当たる場合、loop の既存の「推論の item を除いた再送」で回復できるかを Phase 1 のテストで確認する。
- 推論の費用も `max_cost` に数えられる場合、費用の上限は server tool の費用の上限ではなく、server tool を使う間の応答全体の費用の上限になる。その場合に値をどう決めるかは、運営者の判断に含める。

## 参照

- [OpenRouter Server Tools](https://openrouter.ai/docs/guides/features/server-tools.md) — Tool Call Limits の `max_tool_calls` と `stop_server_tools_when`、`server_tool_use_details` の各数の意味、費用が `usage.cost` に含まれること
- [OpenRouter Datetime](https://openrouter.ai/docs/guides/features/server-tools/datetime.md) — Pricing の、トークンの分のほかに費用が掛からないこと
- [OpenRouter Web Search](https://openrouter.ai/docs/guides/features/server-tools/web-search.md) — `max_uses` と、それが server tool の step の予算も使うこと
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `ResponsesRequest.max_tool_calls`、`StopServerToolsWhen` と `StopServerToolsWhenCondition` の 5 種類の条件（`StopServerToolsWhenMaxCost` の `max_cost_in_dollars` など）
- [Anthropic Tool use with prompt caching](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching) — ツール定義の変更が無効にするキャッシュの範囲と、推論を保持するモデルでの 400
