---
title: "プロンプトキャッシュの指定"
status: in-progress
priority: medium
summary: "会話履歴を読む返答のリクエストで、Anthropic と OpenAI のモデルにだけ会話の窓の終わりへキャッシュの区切り（prompt_cache_breakpoint）を付け、書き込み量を footer と使用量の記録に残す"
---

# プロンプトキャッシュの指定

## Why

DisQord は返答のたびに、システムメッセージと会話の窓をまとめて OpenRouter へ送り直す。
プロバイダーがプロンプトの先頭部分をキャッシュすれば、2 回目以降に同じ先頭を送ったときの入力の料金が下がる。
しかし Anthropic のモデルは指定が無ければキャッシュせず、GPT-5.6 以降の OpenAI のモデルは指定が無いと、返答のたびに書き込みを課金しながら、次の返答では先頭のごく一部しか読み込まない。
会話の窓の終わりに区切りを付けて、続けての返答と、ツールを使う返答の 2 ターン目以降の入力の費用を下げる。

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
| 指定の種類 | 会話の窓の終わりに置く明示の区切り（`prompt_cache_breakpoint: { mode: "explicit" }`）だけを送る | 続けての返答と、ツールを使う返答の両方で費用が下がるか、変わらない（Design の「実測の結果」） |
| 区切りの位置 | 窓の発言と、窓の外にある返信先を並べた列の、最後の `user` の発言 | 最後の発言は Bot の返答（`assistant`）になりうる。`assistant` に付けた区切りは、Anthropic では使われるが、OpenAI では拒否されないまま効果が無い。`user` に付ければ両方で使われる。その後ろにある Bot の返答は、キャッシュの先頭に入らない |
| 送るモデル | モデル ID が `anthropic/` か `openai/` で始まり、かつモデル一覧に `pricing.input_cache_write` があるもの | 書き込み料金の無い OpenAI のモデルは、明示の区切りに対応する GPT-5.6 より前のものである。ID の世代を解釈する判定は、新しいモデルが出るたびに直すことになるので使わない |
| モデルの情報が無いとき | 送らない | 書き込み料金の有無を判定できない。会話履歴を読む返答は、文脈の予算のためにもともと `getModelDetails` を呼ぶので、判定のための通信は増えない |
| Anthropic の 1 回だけの返答 | 常に区切りを送る | 続けての返答もツールの 2 ターン目も無い返答は、書き込みの分だけ入力が最大 25% 高くなる。一方、どちらかが 1 回あれば元が取れる。返答を始める時点では、どちらになるか分からない |
| Gemini | 送らない | 費用は約 4 割に下がるが、区切りを付けたリクエストは、キャッシュが作られない短い会話でも応答までの時間が約 2 秒延びる。返答の開始が遅くなることを避ける |
| Z.AI、DeepSeek、そのほかの系統 | 送らない | Z.AI と DeepSeek は指定なしで返答をまたぐ読み込みが起き、区切りの効果は見えなかった。ほかの系統は測っていない |
| リクエスト直下の自動キャッシュ（`cache_control`） | 送らない | 最後のブロックにだけ書き込むので、次の返答では読まれず、続けての返答は指定なしより約 25% 高い。区切りと併用しても、区切りだけの場合と費用は同じくらいである |
| `prompt_cache_options` | 送らない | `mode: "explicit"` を区切りと併用すると、OpenAI で続けての返答が読まれず、区切りだけより高い。`mode: "explicit"` で区切りを付けず、書き込みを止める指定も、どの流れでも区切りだけより高い |
| TTL | 既定（Anthropic は 5 分、OpenAI は 30 分）のままにする | 長い TTL の書き込みは、Anthropic の 1 時間で入力の 2 倍、OpenAI の 12 時間で 2.5 倍かかる。元が取れるほど間隔の空いた返答が多いかは分かっていない |
| `prompt_cache_key` | 送らない | 会話履歴を読む返答は、窓ごとの UUID を `session_id` として送っている。OpenRouter は `session_id` があればそれを sticky routing の鍵にする（ガイドの Provider Sticky Routing） |
| 観測の手段 | `cache_write_tokens` を footer の `Cache write:` と `usage_logs` の列に足す | 区切りを送る判断が見合っているかは、書き込みと読み込みの量を比べないと分からない。footer は `Cached:` と同じく、値が 0 か報告されないときは出さない |
| `usage_logs` の列の既定値 | 既定値の無い、NULL を許す列にする | 列を足す前の行と、書き込み量が報告されなかった行は、書き込みが 0 だったのではなく不明である |
| 変わる部分の並び | 変わらないシステムメッセージ、会話の窓、返信先、毎回変わるシステムメッセージ、今回の発言の順を保つ。応答ごとに変わるシステムメッセージは `volatileSystemMessages` に入れる | 窓が動かない間、前の返答と同じ先頭が窓の終わりまで続く。分単位の現在日時を先頭側に置くと、その位置より後ろが毎分変わる |

## Design

### 変更対象ファイル

- 修正: `src/types/index.ts` — テキストのパート（`TextContentPart`、`input_text`）に `prompt_cache_breakpoint` を、`OpenRouterModel` の `pricing` に `input_cache_write` を足す
- 修正: `src/llm/openrouter.ts` — `toResponsesContentPart` で、区切りを `input_text` の `prompt_cache_breakpoint` に写す
- 修正: `src/services/modelService.ts` — `ModelDetails` の `pricing` に `input_cache_write` を足す
- 修正: `src/services/chatService.ts` — 送るモデルの判定（`takesCacheBreakpoint`）と、区切りを付ける処理（`withCacheBreakpoint`）を足し、`buildHistoryMessages` から使う
- 修正: `src/utils/chatContainerBuilder.ts` — `buildUsageDetailsText` に `Cache write:` を足す
- 修正: `src/db/schema.ts`、`src/db/repositories/usageRepository.ts` — `usage_logs` に `cache_write_tokens` の列を足し、保存する

`src/llm/toolLoop.ts` は変えない。
1 回の返答の全ターンは、同じメッセージの列の末尾に足したものを送るので、区切りも同じ位置に残る。

### DBスキーマ変更

`usage_logs` に `cache_write_tokens INTEGER` を足す。
新しいデータベースでは `CREATE TABLE` に含まれ、列の無い既存のデータベースには起動時の `applyMigrations` が `ALTER TABLE` で足す。
既存の行の値は NULL になる。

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

2026-12-22 に、`ChatService` と同じ並びの合成の会話を Responses API へ送り、区切りの有無で費用を比べた。
1 つの会話につき、次の 5 つのリクエストを順に送った。

- B1: 1 回目の返答
- A2: B1 に function call と tool の結果を足した 2 ターン目
- A3: A2 と同じ入力を `tool_choice: "none"` で送るもの
- B2: 窓に 4 発言を足し、現在日時を進めた次の返答
- C: B2 から現在日時と今回の発言だけを変えた返答

次の表は、公開の料金での費用の合計を、指定なしを 1 とした比で示す。
会話の長さは、`anthropic/claude-sonnet-5.5` が約 7,000 トークン、ほかは約 5,000 から 10,000 トークンである。

| モデル | 区切りの位置 | 続けての返答（B1 + B2 + C） | ツールを使う返答（B1 + A2 + A3） |
| --- | --- | --- | --- |
| `anthropic/claude-haiku-5.5` | `user` | 約 0.5 | 約 0.5 |
| `anthropic/claude-sonnet-5.5` | `assistant` | 約 0.5 | 約 0.5 |
| `openai/gpt-6-luna` | `user` | 0.5 弱 | 約 1 |
| `google/gemini-3.5-flash-lite` | `user` | 約 0.4 | 約 0.45 |

`anthropic/claude-sonnet-5.5` は、区切りを `user` の発言に付けた場合を測っていない。
`anthropic/claude-haiku-5.5` では、`user` と `assistant` のどちらに付けても比はほぼ同じだった。

指定の無いリクエストの振る舞いは、系統によって違った。

- Anthropic: 読み込みも書き込みも 0 だった。
- OpenAI: ツールの 2 ターン目は読み込まれるが、次の返答で読み込まれたのは先頭の約 1,100 トークンだけで、残りは書き込みとして課金し直された。
- Z.AI（`z-ai/glm-5.3-flash`）と DeepSeek（`deepseek/deepseek-v4.1-flash`）: 次の返答でも読み込みが起きた。

次の 3 点も確認した。

- C では窓の区切りまで読み込まれた。OpenRouter は、入力の途中にあるシステムメッセージを先頭へ移していない。
- A3 でも Anthropic の読み込みは A2 と同じ量だった。最後のターンを `tool_choice: "none"` で送っても、区切りまでのキャッシュは使われる。
- 1,000 トークン前後の短い会話に区切りを付けても、`anthropic/claude-haiku-5.5`、`openai/gpt-6-luna`、`google/gemini-3.5-flash-lite` のどれも拒否しなかった。

Gemini の応答までの時間は、指定なしで 0.7 から 1.1 秒、区切りありで 2.5 から 3.3 秒だった。
キャッシュが使われたツールの 2 ターン目の 1 回だけは、区切りありでも 1.3 秒だった。

### 先頭が途中から変わる場合

`ConversationWindowService` は窓の始点（`WindowState.startMessageId`）を覚えており、次の返答では始点を変えずに新しい発言を足す。
始点が変わらない間は、前の返答で `[m1]` から `[mK]` だった発言が、同じ番号と同じ本文で並ぶ。
次の場合は、変わった位置から後ろのキャッシュが読まれない。

- 窓を縮めたか作り直した。始点が移り、番号がすべてずれる。このとき `session_id` も新しくなる。
- 窓の途中の発言が削除されたか、窓に入れる条件（`src/services/messageEligibility.ts`）を満たさなくなった。
- 窓の途中の発言が編集されたか、リアクションが付いた。リアクションは発言の本文の後ろの行に入る（`src/utils/discordMessageNormalizer.ts` の `formatMessageForModel`）。
- guild 設定か、渡すツールの組み合わせが変わった。Bot の自己紹介は設定から作り、ツールの定義は Anthropic のキャッシュの先頭に含まれる。

### 効果の確認方法

`usage_logs` の `cached_tokens` と `cache_write_tokens` の合計を、モデルごとに `prompt_tokens` の合計と比べる。
行は返答ごとに 1 つで、値は全ターンの合計なので、同じ返答の中の読み込みと、返答をまたいだ読み込みは分けられない。
Anthropic の 5 分の TTL では、書き込みが入力の 1.25 倍、読み込みが 0.1 倍で課金されるので、書き込み量の 0.25 倍が読み込み量の 0.9 倍より小さければ、区切りで費用が下がっている。
運用で測った値は、公開のリポジトリに書かない。

## Tasks

- [x] `cache_write_tokens` を footer の `Cache write:` と `usage_logs` の列に足し、0 か報告が無いときに footer に出さないこと、移行が既存の行を NULL のまま残すことをテストで固定する
- [x] `anthropic/` と `openai/` の、書き込み料金のあるモデルにだけ区切りを送り、ほかのモデルとモデルの情報が無いときのメッセージが文字列のままであることをテストで固定する
- [x] 区切りが、窓と返信先の最後の `user` の発言に 1 つだけ付き、再送とツールの 2 ターン目でも同じ位置に残ることをテストで固定する
- [x] 会話履歴を読まない返答と定期実行に区切りを送らないことをテストで固定する
- [ ] 会話履歴を有効にし、`anthropic/claude-haiku-5.5` で `bun run e2e chat history-set history-recall read-earlier` を実行する。`read-earlier` は複数ターンの返答を通る。footer の `Cache write:` と `Cached:` も見る
- [ ] 会話履歴を有効にし、`openai/gpt-6-luna` で `bun run e2e history-set history-recall` を実行する
- [ ] `docs/changes/prompt-caching/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- 実装した Bot から実 API へ区切りを送る確認は済んでいない。実測は、同じ並びのリクエストを組み立てるスクリプトで行った。
- Anthropic の読み込みは、区切りから 20 ブロック前までに前の書き込みがあるときに起きる（Anthropic の Prompt caching の lookback window）。実測では、返答の間に 4 発言が増えた場合だけを確認した。返答の間に多くの発言が足されるチャンネルでは、前の書き込みが範囲から外れ、書き込みだけが続く可能性がある。
- 窓の外にある `user` の発言へ返信した返答では、区切りがその返信先に付く。次の返答の窓の後ろにその発言は無いので、この書き込みは次の返答では読まれない可能性が高い。同じ返答のツールの 2 ターン目では読まれる。
- 1 回だけで終わる返答が多いサーバーでは、Anthropic のモデルの費用が増える。増減は、返答の費用を払う側（運営者の既定の鍵、サーバーの鍵、利用者の鍵）にそのまま及ぶ。
- 停止ボタンで打ち切った返答は、ふつうキャッシュの割引を受けない（ガイドの Cancelled requests）。

## 参照

- [OpenRouter Prompt Caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching.md) — プロバイダーごとの料金、自動キャッシュ、`prompt_cache_breakpoint` と `prompt_cache_options`、sticky routing と `session_id`、打ち切ったリクエストの課金
- [OpenRouter Response Caching](https://openrouter.ai/docs/guides/features/response-caching.md) — 同じリクエストへの応答の再利用
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `InputText.prompt_cache_breakpoint`（`PromptCacheBreakpoint`）、`PublicPricing.input_cache_write`、`OpenAIResponsesUsage.input_tokens_details` の `cached_tokens` と `cache_write_tokens`
- [Anthropic Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) — 書き込みと読み込みの料金、20 ブロックの lookback window
