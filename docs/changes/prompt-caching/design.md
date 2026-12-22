---
title: "プロンプトキャッシュの指定"
status: implemented
priority: medium
summary: "会話履歴を読む返答のリクエストで、Anthropic と OpenAI のモデルにだけ会話の窓の終わりへキャッシュの区切り（prompt_cache_breakpoint）を付け、書き込み量を footer と使用量の記録に残す"
---

# プロンプトキャッシュの指定

## Why

DisQord は返答のたびに、システムメッセージと会話の窓をまとめて OpenRouter へ送り直す。
プロバイダーがプロンプトの先頭部分をキャッシュすれば、2 回目以降に同じ先頭を送ったときの入力の料金が下がる。
しかし Anthropic のモデルは、指定が無ければキャッシュしない。
GPT-5.6 以降の OpenAI のモデルは指定が無くても書き込みを課金するが、実測した `openai/gpt-6-luna` では、次の返答で読み込まれたのは先頭の一部だけだった。
会話の窓の終わりに区切りを付けて、続けての返答の入力の費用を下げる。
Anthropic では、ツールを使う返答の 2 ターン目以降の入力の費用も下げる。

## 依存 / 関連 change

- 連携: [定期実行に flex の service tier を使う](../cron-flex-tier/design.md) — 定期実行のリクエストは本 change の対象外である（理由は Non-Goals）
- 連携: [サーバーツールの費用の上限](../server-tool-cost-limit/design.md) — 予算が尽きたターンから server tool を `tools` から外すと、Anthropic ではツール定義の変更としてキャッシュ全体が無効になる
- 連携: [コード実行](../code-execution/design.md) — 同じく、server tool の実行回数の予算が尽きたターンから server tool を外す設計である。shell の item を同じ生成の後続ターンへ再送するのは、先頭を保ったまま末尾に足す形なのでキャッシュを妨げない
- 関連: [回答の再生成](../conversation-regeneration/design.md) — 同じ発言に答え直すリクエストは、現在日時のシステムメッセージが作り直される。読めるのは、先頭のシステムメッセージと窓が前の生成から変わらず、TTL の間であるときの、窓の区切りまでのキャッシュである
- 関連: [設定階層化 + LLMパラメータ + カスタムプロンプト](../settings-hierarchy/design.md) — チャンネルや利用者ごとのカスタムプロンプトは先頭のシステムメッセージに入るので、返答どうしで共有できる先頭がその単位に分かれる

## Goals / Non-Goals

**Goals:**

- 会話履歴を読む返答で、費用が下がると実測で確認したモデルの系統にだけ区切りを送る。
- キャッシュの書き込み量を footer と使用量の記録で見えるようにし、指定の効果を後から確認できるようにする。

**Non-Goals:**

- 会話履歴を読まない返答に区切りを送ること。窓が無く、返答どうしで共有できる先頭はシステムメッセージだけである。
- 定期実行（`generateScheduledResponse`）に区切りを送ること。同じジョブの実行は 5 分以上の間隔で走り（`src/services/cronSchedule.ts` の `MIN_INTERVAL_MS`）、Anthropic の既定の TTL の 5 分を過ぎるので、書き込んでも読まれる見込みが小さい。窓も無い。
- 返答判定とリアクションの判定に区切りを送ること。どちらも Decisions API（`OpenRouterClient.decide`）で送り、Responses のリクエストではない。返答判定が会話の窓を読む場合も対象外である。
- OpenRouter の Response Caching（同じリクエストへの応答そのものを再利用する機能）を使うこと。現在日時と会話が毎回変わるので、同じリクエストにならない。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 指定の種類 | 会話の窓の終わりに置く明示の区切り（`prompt_cache_breakpoint: { mode: "explicit" }`）だけを送る | 実測では、続けての返答の費用が Anthropic と OpenAI の両方で下がった。ツールを使う返答の費用は、Anthropic で下がり、OpenAI で指定なしの 0.98 倍から 1.04 倍だった（Design の「実測の結果」） |
| 区切りの位置 | 窓の発言と、窓の外にある返信先を並べた列の、最後の `user` の発言 | 最後の発言は Bot の返答（`assistant`）になりうる。実測では、`assistant` に付けた区切りは、Anthropic では読み込みにつながったが、`openai/gpt-6-luna` では拒否されないまま、読み込みが指定なしと変わらなかった。`user` に付けた区切りは、`anthropic/claude-haiku-5.5` と `openai/gpt-6-luna` の両方で読み込みにつながった。その後ろにある Bot の返答は、キャッシュの先頭に入らない |
| 送るモデル | モデル ID が `anthropic/` か `openai/` で始まり、かつモデル一覧の `pricing.input_cache_write` が 0 より大きいもの | GPT-5.6 より前の OpenAI のモデルは、明示の区切りに対応せず、書き込みに料金がかからない（ガイドの OpenAI の節）。モデル一覧の料金の `"0"` は無料を表すので、項目が無いときと同じく送らない。ID の世代を解釈する判定は、新しいモデルが出るたびに直すことになるので使わない |
| モデルの情報が無いとき | 送らない | 書き込み料金の有無を判定できない。会話履歴を読む返答は、文脈の予算のためにもともと `getModelDetails` を呼ぶので、判定のための通信は増えない |
| Anthropic の 1 回だけの返答 | 常に区切りを送る | 書き込みは入力の 1.25 倍で課金されるので、続けての返答もツールの 2 ターン目も無い返答は、入力の料金が最大 25% 高くなる。一方、読み込みの料金はモデルにより入力の 0.1 倍か 0.05 倍なので、書き込んだ範囲が TTL の間に 1 回読まれれば、その範囲の料金は 2 回とも指定なしで送るより低い。返答を始める時点では、どちらになるか分からない |
| Gemini | 送らない | 長い会話の費用は指定なしの 0.4 倍から 0.5 倍に下がったが、区切りを付けると、応答全体が返るまで約 2 秒長くなった。キャッシュの読み書きの記録が 0 だった短い会話では、費用がほとんど下がらないまま、同じだけ長くなった。返答の開始への影響は測っていない |
| Z.AI、DeepSeek、そのほかの系統 | 送らない | Z.AI と DeepSeek の実測では、区切りを付けても費用が下がらなかった。ほかの系統は測っていない |
| リクエスト直下の自動キャッシュ（`cache_control`） | 送らない | 最後のブロックに書き込むので（ガイドの Automatic caching）、`anthropic/claude-haiku-5.5` では次の返答の読み込みの記録が 0 で、続けての返答の費用は指定なしの 1.25 倍だった。区切りと併用した費用は 0.5 倍弱で、区切りだけの場合と大きくは違わない |
| `prompt_cache_options` | 送らない | `openai/gpt-6-luna` では、`mode: "explicit"` を区切りと併用しても、`mode: "explicit"` で区切りを付けずに書き込みを止めても、続けての返答とツールを使う返答の合計は区切りだけより高かった。書き込みを止める指定は、1 回だけの返答では区切りだけより約 2 割安いが、返答を始める時点では 1 回だけで終わるか分からない |
| TTL | 既定（Anthropic は 5 分、OpenAI は 30 分）のままにする | 長い TTL の書き込みは、Anthropic の 1 時間で入力の 2 倍、OpenAI の 12 時間で 2.5 倍かかる。元が取れるほど間隔の空いた返答が多いかは分かっていない |
| `prompt_cache_key` | 送らない | 会話履歴を読む返答は、窓ごとの UUID を `session_id` として送っている。OpenRouter は `session_id` があればそれを sticky routing の鍵にする（ガイドの Provider Sticky Routing） |
| `openrouter:datetime` | `anthropic/` のモデルには渡さない | `anthropic/claude-haiku-5.5` の実測では、この tool か `openrouter:web_search` があると区切りが無視され、プロンプト全体が書き込まれた（Design の「server tool を付けたとき」）。ほかの Anthropic のモデルも同じと見て、まとめて外す。この tool は `google/gemini-3.8-flash` の不具合を避けるためのもので、現在日時はシステムメッセージで伝えている |
| Web 検索が有効なサーバーの Anthropic のモデル | 区切りはそのまま送る | `anthropic/claude-haiku-5.5` の実測では、区切りを付けても付けなくても全体が書き込まれ、次の返答は前の返答のキャッシュを読まず、ツールの 2 ターン目だけが前のターンを読んだ。区切りを外しても、書き込みと読み込みの量は減らない |
| 観測の手段 | `cache_write_tokens` を footer の `Cache write:` と `usage_logs` の列に足す | 区切りを送る判断が見合っているかは、書き込みと読み込みの量を比べないと分からない。footer は `Cached:` と同じく、値が 0 か報告されないときは出さない |
| `usage_logs` の列の既定値 | 既定値の無い、NULL を許す列にする | 列を足す前の行と、書き込み量が報告されなかった行は、書き込みが 0 だったのではなく不明である |
| 一部のリクエストだけが書き込み量を報告した返答 | 書き込み量を不明として扱い、footer に出さず、`usage_logs` に NULL を保存する | 報告された分だけの合計は、返答全体の書き込み量ではない。この規則は書き込み量だけに適用し、ほかの項目は報告された分を合計する |
| 変わる部分の並び | 変わらないシステムメッセージ、会話の窓、返信先、毎回変わるシステムメッセージ、今回の発言の順を保つ。応答ごとに変わるシステムメッセージは `volatileSystemMessages` に入れる | 窓が動かない間、前の返答と同じ先頭が窓の終わりまで続く。分単位の現在日時を先頭側に置くと、その位置より後ろが毎分変わる |

## Design

### 変更対象ファイル

- 修正: `src/types/index.ts` — テキストのパート（`TextContentPart`、`input_text`）に `prompt_cache_breakpoint` を、`OpenRouterModel` の `pricing` に `input_cache_write` を足す
- 修正: `src/llm/openrouter.ts` — `toResponsesContentPart` で、区切りを `input_text` の `prompt_cache_breakpoint` に写す
- 修正: `src/services/modelService.ts` — `ModelDetails` の `pricing` に `input_cache_write` を足す
- 修正: `src/services/chatService.ts` — 送るモデルの判定（`takesCacheBreakpoint`）と、区切りを付ける処理（`withCacheBreakpoint`）を足し、`buildHistoryMessages` から使う。書き込み量を報告しなかったリクエストがある返答と定期実行の使用量から、書き込み量を除く（`withoutCacheWrites`）
- 修正: 同じファイルの `runChatLoop` — `anthropic/` のモデルに `openrouter:datetime` を渡さない
- 修正: `src/llm/toolLoop.ts` — 書き込み量を報告しなかったターンがあることを、結果の `cacheWritesUnknown` で返す
- 修正: `src/utils/chatContainerBuilder.ts` — `buildUsageDetailsText` に `Cache write:` を足す
- 修正: `src/db/schema.ts`、`src/db/repositories/usageRepository.ts` — `usage_logs` に `cache_write_tokens` の列を足し、保存する

`src/llm/toolLoop.ts` は、1 回の返答の全ターンで、同じメッセージの列の末尾に足したものを送る。
そのため、区切りの位置を保つための変更は要らない。

### DBスキーマ変更

`usage_logs` に `cache_write_tokens INTEGER` を足す。
新しいデータベースでは `CREATE TABLE` に含まれ、列の無い既存のデータベースには起動時の `applyMigrations` が `ALTER TABLE` で足す。
既存の行の値は NULL になる。

新しい行の値は、返答のすべてのリクエストが書き込み量を報告したときだけ、その合計になる。
1 つでも報告が無ければ NULL になり、使用量そのものが返らなかったターンや、失敗した Web 検索を外して送り直した返答もこれに当たる。
出力が始まる前に 400 か 404 で拒否され、送り直したリクエストは、ターンの数にも入らないので除いて考える。
画像生成の費用は使用量に足されるが、ターンではないので、書き込み量の扱いを変えない。

### リクエストの並びと区切り

会話履歴を読む返答のメッセージは、`chatService.ts` の `buildHistoryMessages` が次の順に並べる。

1. `leadingSystemMessages`: カスタムプロンプト、Discord の書式の指示、Bot の自己紹介、会話履歴の扱いの指示など、返答をまたいで変わらないもの
2. 会話の窓の発言（`[m1]` から順に番号を振ったもの）
3. 窓の外にある返信先
4. `volatileSystemMessages`: カスタム絵文字の一覧、ツイートの指示（ツールを渡さないとき）、分単位の現在日時、自動応答の指示
5. 今回の発言（`[current]` の目印が付く）

区切りは、2 と 3 を並べた列の最後の `user` の発言に 1 つだけ付ける。
区切りは内容のパートにしか付けられないので、その発言の内容だけを、文字列からテキストのパート 1 つの配列に変える。
2 と 3 に `user` の発言が無ければ付けない。
OpenRouter は、Anthropic へ送るときに、この区切りを既定の TTL の `cache_control` に変換する（ガイドの Explicit prompt caching）。

ツイートの画像を外した再送と Web 検索を外した再送は、組み立て済みのメッセージから該当するものだけを除く。
文脈の溢れからの再送は、tool の結果だけを置き換える。
どれも区切りの付いた発言を変えないので、区切りの位置は最初のリクエストと同じである。

### 実測の結果

2026-12-22 に、`ChatService` と同じ並びの合成の会話を Responses API へ送り、指定の有無で費用を比べた。
1 つの条件につき、次の 5 つのリクエストを順に送った。
どれもストリームを使わないリクエストである。

- B1: 1 回目の返答
- A2: B1 に function call と tool の結果を足した 2 ターン目
- A3: A2 と同じ入力を `tool_choice: "none"` で送るもの
- B2: 窓に 4 発言を足し、現在日時を進めた次の返答
- C: B2 から現在日時と今回の発言だけを変えた返答

次の表の比は、同じ回に測った指定なしを 1 としたものである。
「続けて」は B1、B2、C の合計、「ツール」は B1、A2、A3 の合計、「1 回」は B1 だけの比である。
費用の種類の「入力」は上流の入力の費用（`cost_details.upstream_inference_input_cost`）、「請求」は出力も含む請求の合計（`usage.cost`）を指す。
入力の長さは条件ごとに最大で約 5% 違うので、その程度の差は指定の効果とは言えない。
どの行も 1 回ずつの測定である。
キャッシュの読み書きの量は、応答に報告が無い場合も 0 と記録した。
そのため、この節で記録が 0 だったと書く値は、読み書きが無かったのか、報告が無かったのかを区別できない。

| モデル | 指定 | 入力のトークン数 | 費用の種類 | 続けて | ツール | 1 回 |
| --- | --- | --- | --- | --- | --- | --- |
| `anthropic/claude-haiku-5.5` | `user` に区切り | 約 10,000 | 入力 | 0.53 | 0.52 | 1.29 |
| `anthropic/claude-haiku-5.5` | `user` に区切り | 約 10,000 | 請求 | 0.53 | 0.52 | 1.26 |
| `anthropic/claude-haiku-5.5` | `user` に区切り | 約 1,200 から 2,000 | 請求 | 0.64 | 0.68 | 1.04 |
| `anthropic/claude-haiku-5.5` | `assistant` に区切り | 約 10,000 | 入力 | 0.47 | 0.47 | 1.19 |
| `anthropic/claude-haiku-5.5` | `cache_control` だけ | 約 10,000 | 入力 | 1.25 | 0.49 | 1.25 |
| `anthropic/claude-haiku-5.5` | `cache_control` と `user` に区切り | 約 10,000 | 入力 | 0.49 | 0.47 | 1.20 |
| `anthropic/claude-sonnet-5.5` | `assistant` に区切り | 約 7,000 | 入力 | 0.46 | 0.46 | 1.24 |
| `openai/gpt-6-luna` | `user` に区切り | 約 8,000 | 入力 | 0.44 | 0.98 | 0.98 |
| `openai/gpt-6-luna` | `user` に区切り | 約 8,000 | 請求 | 0.48 | 1.04 | 1.05 |
| `openai/gpt-6-luna` | `user` に区切り | 約 800 から 1,500 | 請求 | 0.66 | 0.98 | 1.00 |
| `openai/gpt-6-luna` | `assistant` に区切り | 約 6,000 | 入力 | 0.97 | 0.97 | 0.97 |
| `openai/gpt-6-luna` | `mode: "explicit"` と `user` に区切り | 約 8,000 | 入力 | 0.76 | 1.05 | 1.01 |
| `openai/gpt-6-luna` | `mode: "explicit"` だけ | 約 8,000 | 入力 | 0.88 | 2.06 | 0.81 |
| `google/gemini-3.5-flash-lite` | `user` に区切り | 約 5,000 | 入力 | 0.39 | 0.45 | 0.39 |
| `google/gemini-3.5-flash-lite` | `user` に区切り | 約 5,000 | 請求 | 0.41 | 0.48 | 0.41 |
| `google/gemini-3.5-flash-lite` | `user` に区切り | 約 7,500 | 請求 | 0.40 | 0.45 | 0.40 |
| `google/gemini-3.5-flash-lite` | `user` に区切り | 約 700 から 1,300 | 請求 | 0.99 | 0.94 | 0.82 |
| `z-ai/glm-5.3-flash` | `user` に区切り | 約 8,000 | 入力 | 3.31 | 1.75 | 1.84 |
| `deepseek/deepseek-v4.1-flash` | `assistant` に区切り | 約 5,500 | 入力 | 1.03 | 1.50 | 1.02 |

`anthropic/claude-sonnet-5.5` と `deepseek/deepseek-v4.1-flash` は、区切りを `user` の発言に付けた場合を測っていない。
`z-ai/glm-5.3-flash` は、キャッシュの読み書きの記録がどちらの条件でも 0 だった B1 でも費用が高いので、この比は区切りだけの影響とは言えない。
`openai/gpt-6-luna` の短い会話の 0.66 は、ほとんどが C で下がった分である。
C は B2 の窓を再利用したリクエストで、窓に 4 発言を足した B2 の読み込みの記録は、区切りの有無によらず 0 だった。
約 8,000 トークンの会話では、区切りを付けた B2 でも読み込みが起きた。

指定の無いリクエストでは、キャッシュの読み書きの記録が系統によって違った。

- Anthropic: 読み込みも書き込みも、記録は 0 だった。
- `openai/gpt-6-luna`: 約 5,000 トークン以上の会話では、ツールの 2 ターン目に B1 の書き込みが読み込まれた。次の返答で読み込まれたのは約 1,100 トークンだけで、残りは書き込みとして報告された。
- `z-ai/glm-5.3-flash`: B2 と C の両方で読み込みが起きた。
- `deepseek/deepseek-v4.1-flash`: B2 で読み込みが起き、C の記録は 0 だった。

`user` か `assistant` に区切りだけを付けたリクエストからは、次のことが分かった。

- Anthropic の C の読み込み量は、B2 の読み込みと書き込みの合計に等しかった。現在日時のシステムメッセージが変わっても、窓の区切りまでが読み込まれている。`openai/gpt-6-luna` の `user` の区切りでも、C の読み込みは窓の終わりの付近まで届いた。
- Gemini の C は、B2 と同じ量の読み込みと書き込みの両方を報告した。B2 の書き込みが C で使われたかは、この値からは分からない。
- Anthropic の A3 の読み込み量は、A2 と同じだった。`tool_choice` の変更による読み込みの減少は見られなかった。
- 1,000 トークン前後の短い会話に `user` の区切りを付けても、`anthropic/claude-haiku-5.5`、`openai/gpt-6-luna`、`google/gemini-3.5-flash-lite` のどれも拒否しなかった。

`openai/gpt-6-luna` に `mode: "explicit"` と区切りを併用すると、B2 の読み込みの記録は 0 で、C では B2 の書き込みが読み込まれた。

Gemini では、リクエストを送ってから応答全体が返るまでの時間も測った。
指定なしは 0.7 から 1.1 秒、区切りありは 2.5 から 3.3 秒で、長い会話の A2 だけは区切りありでも 1.3 秒だった。

### server tool を付けたとき

2026-12-22 に、Bot が送った続けての 2 つの返答のリクエスト（約 4,100 トークン）を、項目を 1 つずつ変えて `anthropic/claude-haiku-5.5` へ送り直した。
どの条件も 1 回ずつの測定である。

| 条件 | 1 つ目の書き込み | 次の返答の読み込み |
| --- | --- | --- |
| `openrouter:datetime` と区切り | 全体 | 0 |
| `openrouter:web_search` と区切り | 全体 | 0 |
| `openrouter:web_search` だけ（区切りなし） | 全体 | 0 |
| `openrouter:datetime` だけ（区切りなし） | 全体 | 0 |
| `openrouter:datetime` と、パートの `cache_control` | 全体 | 0 |
| client tool と区切り（server tool なし） | 区切りまで | 区切りまで |
| client tool だけ（区切りなし） | 0 | 0 |

`openrouter:datetime` のリクエストに `prompt_cache_options: { mode: "explicit" }` を足すと、書き込みは報告されなくなったが、読み込みも 0 だった。
`openrouter:web_search` を付けた 2 つの条件では、1 つ目のリクエストに、組み立てた function call と tool の結果を足した 2 ターン目も送り（`tool_choice` はどれも `none`）、どちらも 1 つ目の書き込みの全体を読み込んだ。
推論の指定、`plugins`、`safety_identifier`、毎回変わるシステムメッセージを外しても、結果は変わらなかった。
`openai/gpt-6-luna` では、`openrouter:datetime` を付けた Bot の返答（e2e の `history-set` と `history-recall`）で、2,832 トークンのうち 2,378 トークンが前の返答から読み込まれた。
`openai/gpt-6-luna` と Web 検索の組み合わせは測っていない。
`openrouter:shell`（[コード実行](../code-execution/design.md)）と `openrouter:web_fetch` は、どのモデルでも測っていない。

### 先頭が途中から変わる場合

`ConversationWindowService` は窓の始点（`WindowState.startMessageId`）を覚えており、次の返答では始点を変えずに新しい発言を足す。
始点が変わらない間は、前の返答で `[m1]` から `[mK]` だった発言が、同じ番号と同じ本文で並ぶ。
次の場合は、変わった位置から後ろのキャッシュが読まれない。

- 窓を縮めたか作り直した。始点が移り、番号がすべてずれる。このとき `session_id` も新しくなる。
- 窓の途中の発言が削除されたか、窓に入れる条件（`src/services/messageEligibility.ts`）を満たさなくなった。
- 窓の途中の発言が編集されたか、リアクションが付いた。リアクションは発言の本文の後ろの行に入る（`src/utils/discordMessageNormalizer.ts` の `formatMessageForModel`）。
- guild 設定か、渡すツールの組み合わせが変わった。Bot の自己紹介は設定から作り、ツールの定義は Anthropic のキャッシュの先頭に含まれる。

### 効果の確認方法

`usage_logs` を、`usage_complete` が 1 で、`cached_tokens` と `cache_write_tokens` がどちらも NULL でない行に絞り、同じ行の集まりから `prompt_tokens`、`cached_tokens`、`cache_write_tokens` の合計をモデルごとに出す。
列を足す前の行を含めると、書き込みだけが合計から抜け、読み込みと比べられない。
行は返答ごとに 1 つで、値は全ターンの合計なので、同じ返答の中の読み込みと、返答をまたいだ読み込みは分けられない。

Anthropic は指定が無ければキャッシュしないので、キャッシュの無い料金と比べれば区切りの効果になる。
5 分の TTL の書き込みは入力の 1.25 倍なので、読み込みの料金を入力の r 倍とすると、書き込み量の 0.25 倍が読み込み量の (1 - r) 倍より小さいときに費用が下がっている。
r はモデルによって違い、`anthropic/claude-haiku-5.5` は 0.1、`anthropic/claude-sonnet-5.5` は 0.05 である（Anthropic の Pricing の表）。
`cached_tokens` は報告されたターンの分だけの合計であり、一部のターンの報告が欠けた行をこの絞り込みでは完全には除けないので、読み込み量は実際より少なく出ることがある。
OpenAI は指定が無くても書き込みと読み込みが起きるので、この式では区切りの効果を測れない。
運用で測った値は、公開のリポジトリに書かない。

## Tasks

- [x] `cache_write_tokens` を footer の `Cache write:` と `usage_logs` の列に足し、0 か報告が無いときに footer に出さないこと、移行が既存の行を NULL のまま残すことをテストで固定する
- [x] 一部のリクエストが書き込み量を報告しなかった返答の行が NULL になり、ほかの項目の合計が変わらないことをテストで固定する
- [x] `anthropic/` と `openai/` の、書き込み料金が 0 より大きいモデルにだけ区切りを送り、ほかのモデルとモデルの情報が無いときのメッセージが文字列のままであることをテストで固定する
- [x] 区切りが、窓と返信先の最後の `user` の発言に 1 つだけ付き、再送とツールの 2 ターン目でも同じ位置に残ることをテストで固定する
- [x] 会話履歴を読まない返答と定期実行に区切りを送らないことをテストで固定する
- [x] `anthropic/` のモデルに `openrouter:datetime` を渡さないことをテストで固定する
- [x] 会話履歴を有効にし、`anthropic/claude-haiku-5.5` で `bun run e2e chat history-set history-recall read-earlier view-image` を実行し、`history-recall` の返答で `cached_tokens` が 0 より大きいことを `usage_logs` で確認する。`read-earlier` は複数ターンの返答を、`view-image` は server tool の無いリクエストで tool が返す画像を通る
- [x] 会話履歴を有効にし、`openai/gpt-6-luna` で `bun run e2e history-set history-recall` を実行する
- [ ] `docs/changes/prompt-caching/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- 実 API での確認は、`anthropic/claude-haiku-5.5` と `openai/gpt-6-luna` だけで行った。ほかのモデルでは、区切りの効き方が違う可能性がある。
- Anthropic の読み込みは、区切りから 20 ブロック前までに前の書き込みがあるときに起きる（Anthropic の Prompt caching の lookback window）。実測では、返答の間に 4 発言が増えた場合だけを確認した。返答の間に多くの発言が足されるチャンネルでは、前の書き込みが範囲から外れ、書き込みだけが続く可能性がある。
- 窓の外にある `user` の発言へ返信した返答では、区切りがその返信先に付く。次の返答の窓の後ろにその発言は無いので、この書き込みは次の返答では読まれない可能性が高い。同じ返答のツールの 2 ターン目では読まれうる。
- Anthropic の文書は、`tool_choice` の変更がメッセージの部分のキャッシュを無効にすると書いている。最後のターンは `tool_choice: "none"` で送るので、実測で見られなかった読み込みの減少が、ほかの条件では起きる可能性がある。
- OpenRouter が途中のシステムメッセージを上流へどう渡すかは、キャッシュの量からしか見ていない。Anthropic と OpenAI の結果は、先頭へ移されていないという見方と矛盾しないが、上流へ渡った形そのものは確認していない。
- 1 回だけで終わる返答が多いサーバーでは、Anthropic のモデルの費用が増える。増減は、返答の費用を払う側（運営者の既定の鍵、サーバーの鍵、利用者の鍵）にそのまま及ぶ。
- 停止ボタンで打ち切った返答は、ふつうキャッシュの割引を受けない（ガイドの Cancelled requests）。

## 参照

- [OpenRouter Prompt Caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching.md) — プロバイダーごとの料金、自動キャッシュ、`prompt_cache_breakpoint` と `prompt_cache_options`、sticky routing と `session_id`、打ち切ったリクエストの課金
- [OpenRouter Response Caching](https://openrouter.ai/docs/guides/features/response-caching.md) — 同じリクエストへの応答の再利用
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `InputText.prompt_cache_breakpoint`（`PromptCacheBreakpoint`）、`PublicPricing.input_cache_write`、`OpenAIResponsesUsage.input_tokens_details` の `cached_tokens` と `cache_write_tokens`
- [Anthropic Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) — 書き込みと読み込みの料金、20 ブロックの lookback window、`tool_choice` の変更が無効にする範囲
