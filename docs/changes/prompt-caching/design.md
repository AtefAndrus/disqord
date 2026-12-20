---
title: "プロンプトキャッシュの指定"
status: investigating
priority: medium
summary: "応答のリクエストにプロンプトキャッシュの指定（cache_control、prompt_cache_breakpoint など）を足すかを、リクエストのどこが変わらないかの分析と、ヒット率と書き込み費用の実測で決める"
---

# プロンプトキャッシュの指定

## Why

DisQord は応答のたびに、システムメッセージと会話の窓をまとめて OpenRouter へ送り直す。
プロバイダーがプロンプトの先頭部分をキャッシュすれば、2 回目以降に同じ先頭を送ったときの入力の料金が下がる。
今の Bot は usage に含まれるキャッシュの読み込み量を footer の `Cached:` に出すが、キャッシュを有効にする指定は何も送っていない。
Anthropic のモデルは指定が無ければキャッシュしないので（OpenRouter のガイド）、今は読み込みが起きていないはずである（使用量の記録では確認していない）。
一方で Anthropic はキャッシュへの書き込みを通常の入力の 1.25 倍で課金するので、読まれない書き込みは費用を増やす。
どの指定をどのモデルに送るかを、リクエストのどこが応答をまたいで変わらないかの分析と、ヒット率と書き込み費用の実測で決める。

## 依存 / 関連 change

- 連携: [定期実行に flex の service tier を使う](../cron-flex-tier/design.md) — 定期実行のリクエストは本 change の対象外である（理由は Non-Goals）。同じ `generateScheduledResponse` のリクエストに手を入れるので、両方を実装するときは片方の変更をもう片方の前提にしない
- 連携: [サーバーツールの費用の上限](../server-tool-cost-limit/design.md) — 予算が尽きたターンから server tool を `tools` から外すと、Anthropic ではツール定義の変更としてキャッシュ全体が無効になる
- 連携: [コード実行](../code-execution/design.md) — 同じく、server tool の実行回数の予算が尽きたターンから server tool を外す設計である。shell の item を同じ生成の後続ターンへ再送するのは、先頭を保ったまま末尾に足す形なのでキャッシュを妨げない
- 関連: [回答の再生成](../conversation-regeneration/design.md) — 同じ発言に答え直すリクエストは、再生成の時点の窓の規則で組み直され、現在日時のシステムメッセージ（毎回変わるシステムメッセージの 1 つ）も作り直される。そのため読めるのは、先頭のシステムメッセージと窓が前の生成から変わらず、TTL の間であるときの、窓の終わりまでに書き込まれたキャッシュだけである。今回の発言までを書き込む自動キャッシュは、現在日時の分が変われば読めない
- 関連: [設定階層化 + LLMパラメータ + カスタムプロンプト](../settings-hierarchy/design.md) — チャンネルや利用者ごとのカスタムプロンプトは先頭のシステムメッセージに入るので、応答どうしで共有できる先頭がその単位に分かれる

## Goals / Non-Goals

**Goals:**

- 会話の応答（`generateChatResponse`）のリクエストのうち、応答をまたいで変わらない部分と、1 回の応答の中のターンどうしで変わらない部分を明らかにする。
- キャッシュの書き込み量を footer と使用量の記録で見えるようにし、指定の効果を測れるようにする。
- 実測の結果、費用が下がるモデルの系統にだけ指定を送る。

**Non-Goals:**

- 定期実行（`generateScheduledResponse`）のリクエストにキャッシュを指定すること。同じジョブの実行は 5 分以上の間隔で走り（`src/services/cronSchedule.ts` の `MIN_INTERVAL_MS`）、Anthropic の既定の TTL の 5 分を過ぎるので、書き込んでも読まれる見込みが小さい。さらに現在日時のシステムメッセージがジョブの指示より前にあるので、実行どうしで共有できる先頭は数文のシステムメッセージだけである。
- 返答判定と反応判定のリクエスト。どちらも Decisions API（`OpenRouterClient.decide`）で送り、Responses のリクエストではない。
- OpenRouter の Response Caching（同じリクエストへの応答そのものを再利用する機能）。現在日時と会話が毎回変わるので同じリクエストにならず、同じ答えを返すことは再生成の目的にも反する。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 指定を送るかどうかの決め方 | Tasks の Phase 0 の実測で、モデルの系統ごとに決める。決まるまでどの指定も送らない | 書き込みが割高なプロバイダーでは、読まれない書き込みが費用を増やす。読まれるかどうかは、会話の窓がどれだけ動かずにいるかと、応答の間隔で決まり、コードからは見積もれない |
| 観測の手段 | Phase 0 で、`cache_write_tokens` を footer の `Cache write:` と `usage_logs` の列に足す。`Cached:` と同じく、値が 0 か報告されないときは出さない | 今は書き込みの量が footer にも記録にも残らないので、指定によって費用が増えたかを確認できない。値はすでに `mapResponsesUsage` が読み、`addUsage` がターンをまたいで合計している |
| リクエスト直下の自動キャッシュ（`cache_control`）を送るモデル | 採る場合も、Anthropic のモデル（ID が `anthropic/` で始まるもの）に限る | ガイドが自動キャッシュに対応すると書くのは、Anthropic のモデルを出すプロバイダー（Anthropic、Google Vertex AI、Azure、Amazon Bedrock）だけである。ほかのモデルに送ったときの扱いは文書に無く、未確認である。Gemini で明示のキャッシュとして扱われれば、書き込みと保存の費用がかかる |
| 会話の窓の終わりに置く明示の区切り（`prompt_cache_breakpoint`） | **要判断**（Phase 0 の実測で決める） | 自動キャッシュは最後のブロックにだけ書き込むので、それだけでは応答をまたいで読み込めない（Design の「自動キャッシュと応答の形」）。窓の最後の発言に区切りを置けば、次の応答が前の応答の書き込みを読める可能性があるが、それが実際に起きるかは OpenRouter が入力をどう変換するかに依存する |
| Bot の発言に区切りを付ける方法 | 区切りを採る場合の**要判断**（Phase 0 の列 B' で決める）。候補は、`assistant` の発言を `input_text` のパートの配列にして区切りを付けるか、区切りをその前の `user` の発言に付けるかである | 窓の最後の発言や返信先は、Bot 自身の返答（`assistant`）になりうる。続けて Bot に話しかける会話では、前の返答が窓の最後になる。今の `toResponsesInput` は `assistant` の内容を文字列のまま送り、`toResponsesContentPart` を通さないので、区切りを付ける経路が無い。OpenAPI 定義の `EasyInputMessage` は `assistant` の役割でも `InputText` の配列を内容に取れるが、OpenRouter がそれを各プロバイダーへ渡せるかは未確認である。前の `user` の発言に付ければ今の型のまま送れるが、Bot の返答の分はキャッシュの先頭に入らない |
| TTL | 採る場合は既定（Anthropic は 5 分、OpenAI は 30 分）にする。Anthropic の 1 時間と OpenAI の 12 時間は**要判断** | 長い TTL の書き込みは、Anthropic で入力の 2 倍、OpenAI で 2.5 倍かかる。元が取れるかは、同じチャンネルで応答が続く間隔の分布で決まる |
| `prompt_cache_key` | 送らない | 会話履歴を読む応答には、会話の窓ごとの UUID を `session_id` として送っている（`chatService.ts` の `runChatLoop`）。OpenRouter は `session_id` があればそれを sticky routing の鍵にし、`prompt_cache_key` は `session_id` が無いときの代わりの鍵である（ガイドの Provider Sticky Routing）。OpenAI のプロバイダーへこの値がそのまま渡るかは文書に無く、未確認である |
| `prompt_cache_options` | 送らない。GPT-5.6 以降で書き込みを止めるかは**要判断** | GPT-5.6 以降は、指定しなくても自動キャッシュの書き込みを入力の 1.25 倍で課金する。`mode: "explicit"` にして区切りを置かなければ書き込みは止まるが、同じ応答の 2 ターン目以降の読み込みも無くなる。1 ターンで終わる応答と複数ターンの応答の割合と、ターンどうしの読み込み量の実測で決める |
| 変わる部分の並び | 今の並び（変わらないシステムメッセージ → 会話の窓 → 返信先 → 毎回変わるシステムメッセージ → 今回の発言）を保つ。今後足すシステムメッセージも、応答ごとに変わるものは `volatileSystemMessages` に入れる | この並びでは、窓が動かない間、前の応答と同じ先頭が窓の終わりまで続く。分単位の現在日時を先頭側に置くと、その位置より後ろが毎分変わる |

## Design

### 今のリクエストとキャッシュの読み取り

リクエストの本体は `src/llm/openrouter.ts` の `toResponsesBody` が組み立てる。
`ChatCompletionRequest` のうち `toResponsesBody` が名前で扱わないフィールドは、そのまま本体に載る（`...rest`）。
今載るのは `model`、`input`、`reasoning`、`max_output_tokens`、`session_id`、`plugins`、`tools`、`tool_choice`、`include` であり、`cache_control`、`prompt_cache_key`、`prompt_cache_options` は送っていない。
内容の各パート（`toResponsesContentPart` が作る `input_text` など）にも `prompt_cache_breakpoint` を付けていない。

応答の側では、`mapResponsesUsage` が `usage.input_tokens_details` の `cached_tokens` と `cache_write_tokens` を読み、`prompt_tokens_details` に写す。
`src/llm/toolLoop.ts` の `addUsage` は、これを 1 回の応答のターンすべてについて合計する。
footer の `buildUsageDetailsText`（`src/utils/chatContainerBuilder.ts`）は `cached_tokens` だけを `Cached:` として出し、`cache_write_tokens` は出さない。
使用量の記録（`src/db/repositories/usageRepository.ts` の `insert`、`src/db/schema.ts` の `usage_logs`）も、`cached_tokens` は保存するが `cache_write_tokens` の列は無い。

### リクエストの並び

会話履歴を読む応答のメッセージは、`chatService.ts` の `buildHistoryMessages` が次の順に並べる。

1. `leadingSystemMessages`: 依頼ごとのシステムプロンプトと背景の指示（`requestSystemMessages`）、Discord の書式の指示、Bot の自己紹介（システムプロンプトが無いとき。guild 設定とバージョンから作る）、Web 検索の指示（Web 検索が有効なとき）、会話履歴の扱いの指示、ツイートの指示（ツイートのツールを渡すとき）
2. 会話の窓の発言（`[m1]` から順に番号を振ったもの）
3. 窓の外にある返信先
4. `volatileSystemMessages`: カスタム絵文字の一覧、ツイートの指示（ツールを渡さないとき）、分単位の現在日時（`buildDateTimeSystemMessage`）、自動応答の指示
5. 今回の発言（`[current]` の目印が付く）

会話履歴を読まない応答（`buildWithoutHistory`）は、`leadingSystemMessages` のうち会話とツイートの指示を除いたもの、`volatileSystemMessages`、今回の発言の順である。
ツールの定義は `runToolLoop` の始めに一度だけ作り（`registry.buildTools` と `structuredClone`）、同じ応答の全ターンへ同じものを送る。

### 1 回の応答の中のターンどうし

`runToolLoop` は、client tool を呼んだターンの後、それまでの履歴の末尾に assistant のメッセージ（推論の item と function call）と tool の結果を足して次のリクエストを送る。
先頭は前のターンとまったく同じなので、キャッシュが最も読まれやすいのはこの場合である。
前のターンのリクエストから次のターンのリクエストまでの間は、前のターンの生成と client tool の実行にかかる時間である。
1 ターンの上限（`STREAM_WALL_TIMEOUT_MS`）は 10 分で Anthropic の既定の TTL の 5 分より長いので、長い生成の後のターンでは、前のターンで書き込んだキャッシュが期限切れになっている可能性がある。

ただし、次の場合は先頭の途中から変わる。

- 最後のターンは `tool_choice: "none"` で送る（`runTurns` の `finalTurn`）。Anthropic は `tool_choice` を変えるとメッセージの部分のキャッシュを無効にする（Anthropic の Tool use with prompt caching）。
- `tool_choice: "none"` が拒否されたときの `ANSWER_NOW_MESSAGE` を足した再送、推論の item を除いた再送、文脈の溢れから回復するための tool の結果の置き換えは、変えた位置から後ろが前のターンと違う。
- `generateChatResponse` は、何も表示しておらず client tool も実行していない失敗に限って、ツイートの画像を外した再試行と、Web 検索を外した再試行を行う。画像の有無の変更は Anthropic のメッセージの部分のキャッシュを、Web 検索のツールと指示を外す変更はツール定義を含むキャッシュ全体を無効にする。

### 応答どうし

会話の窓は始点を保つ。
`ConversationWindowService` はチャンネルごとに窓の始点の message ID（`WindowState.startMessageId`）を覚えており、次の応答では始点を変えずに新しい発言を足す。
始点が動くのは、窓が上限（`WINDOW_RAW_TOKEN_LIMIT`、`WINDOW_RAW_MESSAGE_LIMIT`、`WINDOW_RAW_AGE_MS`）を超えて縮めるときと、チャンネルが `WINDOW_REBUILD_AFTER_MS` の間使われず窓を作り直すときで、そのとき `session_id` も新しくなる。
発言の番号は、応答ごとに窓の始点から順に振る（`addShown` の `refCounter`）。
始点が変わらず、途中の発言が窓から消えない間は、前の応答で `[m1]` から `[mK]` だった発言が同じ番号と同じ本文で並ぶ。

したがって、前の応答と次の応答は、`leadingSystemMessages` から窓の `[mK]` までが同じ先頭になりうる。
この先頭は次の場合に途中から変わる。

- 窓を縮めたか作り直した。始点が移り、番号がすべてずれる。
- 窓の途中の発言が削除されたか、窓に入れる条件（`src/services/messageEligibility.ts`）を満たさなくなった。それより後ろの番号がずれる。
- 窓の途中の発言が編集された、または誰かがリアクションを付けた。リアクションは発言の本文の後ろに `[リアクション …]` の行として入る（`src/utils/discordMessageNormalizer.ts` の `formatMessageForModel`）ので、その発言から後ろが変わる。
- guild 設定を変えた。Bot の自己紹介は設定から作るので、先頭のシステムメッセージが変わる。
- ツールの組み合わせが変わった。ツールは発言ごとに渡される文脈（会話、Discord 操作、定期実行、ツイート）と guild 設定から決まる。同じチャンネルで続く応答どうしで変わるかは確認していない。

前の応答の末尾にあった今回の発言は、次の応答では `[current]` ではなく `[mK+1]` の番号で窓に入り、その前に毎回変わるシステムメッセージは無い。
前の応答のリクエストの全体は、次の応答のリクエストの先頭にならない。

### 自動キャッシュと応答の形

Anthropic の自動キャッシュは、最後のキャッシュできるブロックに区切りを置き、その位置にだけ書き込む。
読み込みは、区切りから 20 ブロック前までに、前のリクエストが同じ先頭で書き込んだ位置があるときに起きる（Anthropic の Prompt caching の lookback window）。
これを DisQord のリクエストに当てはめると、次のようになる。

- 同じ応答の 2 ターン目は、1 ターン目が書き込んだ位置（今回の発言）を先頭に含むので、読み込める。
- 次の応答の 1 ターン目は、前の応答が書き込んだ位置の先頭（毎回変わるシステムメッセージと `[current]` の発言を含む）を持たないので、読み込めない。前の応答の書き込みのうち、どの部分も使われない。

自動キャッシュだけを送ると、1 ターンで終わる応答では、キャッシュできる入力の全体が 1.25 倍で課金されるだけになる。
応答をまたいで読み込むには、毎回変わる部分の直前、つまり窓の最後の発言（返信先があるときは返信先）に区切りを置く必要がある。
Responses API では内容のブロックごとの `cache_control` を指定できず、代わりに `input_text` の `prompt_cache_breakpoint` を使う。
OpenRouter は、Anthropic と Google へ送るときに、これを既定の TTL の `cache_control` に変換する（ガイドの Anthropic Claude の節）。
区切りは Anthropic で 1 リクエスト 4 個までで、自動キャッシュも 1 個を使う。

この見込みには、確認していない前提が 2 つある。

- OpenRouter が、入力の途中にあるシステムメッセージ（`volatileSystemMessages`）を Anthropic と Gemini へどう渡すか。先頭のシステムの部分へまとめて移すなら、分単位の現在日時が会話の窓より前に入り、応答をまたいだ先頭は先頭のシステムメッセージの途中で終わる。Gemini はシステムの指示を 1 つの `systemInstruction` として持ち、キャッシュではそれを変えられないものとして扱う（ガイドの Google Gemini の節）。
- 1 つの発言が Anthropic の何ブロックになるか。同じ役割の発言が続くとき、OpenRouter がそれらを 1 つのメッセージにまとめるかで、20 ブロックの lookback に収まる発言の数が変わる。

### プロバイダーごとの扱い

OpenRouter のプロンプトキャッシュのガイドによる（2026-12-20 に読んだ）。

| プロバイダー | 有効にする方法 | 書き込み | 読み込み |
| --- | --- | --- | --- |
| OpenAI（GPT-5.6 より前） | 自動 | 無料 | 入力の 0.25 倍か 0.5 倍 |
| OpenAI（GPT-5.6 以降） | 自動。区切りと TTL は `prompt_cache_breakpoint` と `prompt_cache_options` | 入力の 1.25 倍（12 時間の TTL は 2.5 倍） | モデルのキャッシュ読み込みの料金 |
| Anthropic | `cache_control`（Responses ではリクエスト直下だけ）か `prompt_cache_breakpoint` | 5 分は入力の 1.25 倍、1 時間は 2 倍 | 入力の 0.1 倍 |
| Google Gemini 2.5 以降 | 暗黙のキャッシュは自動。明示の区切りも使える | 暗黙のキャッシュは無料。明示は入力の料金と保存の料金 | 入力の 0.25 倍 |
| DeepSeek | 自動 | 入力と同じ | 入力の 0.1 倍 |
| Z.AI、Grok、Moonshot AI、Groq | 自動 | 無料 | 入力の 0.2 倍から 0.5 倍 |
| Alibaba | 明示の `cache_control` だけ | 入力の 1.25 倍 | 入力の 0.1 倍 |

キャッシュの対象になる最短のプロンプトは、OpenAI が 1024 トークン、Anthropic がモデルにより 512 から 4096 トークン、Gemini が 1024 か 4096 トークンである。
自動で書き込みが無料のプロバイダーでは、今のリクエストのままでも読み込みが起きており、その量は今の `Cached:` に出ている。
これらのモデルで本 change が変えられるのは、先頭を保つ並びと `session_id` による sticky routing であり、どちらも今のコードにある。
本 change の指定が費用を変えるのは、指定しないとキャッシュしない Anthropic と Alibaba、指定しなくても書き込みが課金される GPT-5.6 以降と DeepSeek である。
Alibaba の明示のキャッシュに `prompt_cache_breakpoint` が変換されるかは、ガイドに書かれておらず未確認である。

停止ボタンで打ち切った応答は、ふつうキャッシュの割引を受けない。
多くのプロバイダーはキャッシュの量をストリームの最後にしか報告せず、OpenRouter は打ち切られたリクエストの入力をキャッシュなしの料金で課金する（ガイドの Cancelled requests）。

### 実測の方法

Phase 0 で、次の 2 つを測る。

1 つ目は、有料の計測スクリプト `scripts/prompt-cache-eval.ts` である。
`buildHistoryMessages` を export し、`ChatService` が組み立てるのと同じ並びのリクエストを、固定の会話から作って OpenRouter へ送る。
送るリクエストの列は次の 4 つである。

- 列 A（1 回の応答の中のターン）: 窓と今回の発言を送り、その結果に function call と tool の結果を足して `tool_choice: "auto"` で送り、さらに足して `tool_choice: "none"` で送る。
- 列 B（続けての 2 応答）: 窓と今回の発言を送り、窓に 2 発言を足して、現在日時を 1 分進めたものを送る。2 つ目の窓は、実際の続けての応答と同じく Bot の返答（`assistant` の発言）で終わる。
- 列 B'（Bot の発言への区切り）: 列 B の区切りありの指定で、`assistant` の発言を `input_text` のパートの配列にして区切りを付けたものと、区切りをその前の `user` の発言に付けたものを送り、前者が拒否されないかと、両者の読み込み量を比べる。
- 列 C（途中のシステムメッセージの扱い）: 列 B の 2 つ目から、窓と今回の発言を変えずに毎回変わるシステムメッセージだけを変えたものを送る。読み込み量が窓の終わりまで届くかで、OpenRouter が途中のシステムメッセージを動かすかが分かる。

それぞれを、指定なし、リクエスト直下の `cache_control` だけ、それに加えて窓の終わりの `prompt_cache_breakpoint`、の 3 つの指定で送る。
GPT-5.6 以降のモデルには、さらに 2 つの指定を足す。
`prompt_cache_options.mode` が既定の `"implicit"` のままでは、区切りを付けても OpenAI の自動の区切りが残り、自動の書き込みは止まらない（Prompt Caching のガイドの `prompt_cache_options`）。

- `prompt_cache_options.mode: "explicit"` で区切りを付けない。書き込みも読み込みも起きない指定であり（同ガイドの Disabling prompt caching）、Decisions の「`prompt_cache_options`」の行で書き込みを止める案の費用にあたる。
- `prompt_cache_options.mode: "explicit"` で窓の終わりにだけ区切りを付ける。自動の書き込みを止め、区切りの位置だけに書き込む指定である。

モデルは、Anthropic の現行の Haiku と Sonnet、Gemini の Flash、e2e の既定の `z-ai/glm-5.3-flash`、GPT-5.6 以降の OpenAI のモデルから、実測の時点で `GET https://openrouter.ai/api/v1/models` を読んで選ぶ。
リクエストごとに `input_tokens`、`cached_tokens`、`cache_write_tokens`、`cost` を記録し、列ごとの `cost` の合計を指定なしと比べる。
列の間は TTL より長く空け、前の列の書き込みを読まないようにする。

2 つ目は、本番の使用量の記録とログである。
`usage_logs` の `created_at` を `channel_id` ごとに並べると、同じチャンネルで応答が続く間隔の分布が分かる。
この分布を TTL と比べ、列 B の形がどのくらいの割合で起きるかを見積もる。
`usage_logs` は応答ごとに 1 行で、ターンの数を保存せず、`cached_tokens` もターンの合計である。
そのため、1 ターンで終わる応答の割合は `usage_logs` からは出せない。
client tool の呼び出しごとのログ（`src/llm/tools/toolHandler.ts` の `ToolDispatcher.logCall` が出す `Tool call`、`messageId` を持つ）に現れる応答の数を `usage_logs` の会話の応答の数と比べて、複数ターンの応答の割合の粗い目安にする。
この目安は下限にも上限にもならない。
client tool を呼ばずに再送したターン（文脈の溢れからの回復など）を数え落とす一方で、client tool の呼び出しで止まった 1 ターンの応答を数え過ぎる。
後者は、取り消しで次のターンへ進まなかった応答であり、`toolLoop.ts` の `dispatchCalls` は未実行の呼び出しも `Tool call` として記録する。
取り消された呼び出しの行は `status` で見分けられるが、呼び出しを実行し終えた後に取り消された応答は見分けられない。
Phase 0 の観測の変更を入れた後は、モデルごとの `cached_tokens` と `cache_write_tokens` の合計を `prompt_tokens` の合計と比べる。
この比は、同じ応答の中の読み込みと応答をまたいだ読み込みを分けない。
本番で測った値は、公開のリポジトリに書かない。

指定を採るのは、列 A と列 B の費用の合計を、本番の間隔の分布で重み付けしたとき、指定なしより下がるモデルの系統だけである。
GPT-5.6 以降では、指定なしに加えて 2 つの `"explicit"` の指定も比べ、合計がいちばん低い指定を採る。
書き込みを止める指定がいちばん低ければ、Decisions の「`prompt_cache_options`」の行で書き込みを止める案を採る。

### 変更対象ファイル（採る場合）

- 修正: `src/types/index.ts` — `ChatCompletionRequest` に `cache_control` を、テキストのパート（`ChatMessageContent` の `text`）に区切りの目印を足す。GPT-5.6 以降で `"explicit"` の指定を採るなら、`prompt_cache_options` も足す
- 修正: `src/llm/openrouter.ts` — `toResponsesContentPart` で区切りの目印を `input_text` の `prompt_cache_breakpoint` にする。リクエスト直下の `cache_control` と `prompt_cache_options` は `toResponsesBody` の `...rest` で載るので変えない
- 修正: `src/services/chatService.ts` — `runChatLoop` の `requestFields` に、Anthropic のモデルのときだけ `cache_control` を足す。GPT-5.6 以降で `"explicit"` の指定を採るなら、そのモデルのときだけ `prompt_cache_options: { mode: "explicit" }` を足す。どのモデルが GPT-5.6 以降かの判定の仕方は、採ると決めたときに決める。区切りを採るなら、`buildHistoryMessages` で窓の最後の発言（返信先があれば返信先）に目印を付ける。文字列の内容は、目印を付けるためにテキストのパートの配列にする。その発言が Bot の返答（`assistant`）のときの扱いは Decisions の「Bot の発言に区切りを付ける方法」の行に従う
- 修正（Bot の発言に区切りを付ける場合）: `src/types/index.ts` の `AssistantChatMessage` と `ResponsesInputItem` の `assistant`、`src/llm/openrouter.ts` の `toResponsesInput` の `assistant` の分岐 — 今の `assistant` の内容は文字列だけで、`toResponsesContentPart` を通らないので、区切りを付けたテキストのパートを送れるようにする
- 修正: `src/utils/chatContainerBuilder.ts` — `buildUsageDetailsText` に `Cache write:` を足す（Phase 0）
- 修正: `src/db/schema.ts`、`src/db/repositories/usageRepository.ts` — `usage_logs` に `cache_write_tokens` の列を足す移行と保存（Phase 0）
- 新規: `scripts/prompt-cache-eval.ts` — 実測のスクリプト（Phase 0）
- 修正: `AGENTS.md` — Commands に計測スクリプトの行を足す（Phase 0）
- `src/llm/toolLoop.ts` は変えない。`cache_control` は `requestFields` として全ターンへ同じ値で送られ、loop が所有するフィールド（`LOOP_OWNED_REQUEST_FIELDS`）ではない

## Tasks

### Phase 0: 観測と実測

- [ ] `cache_write_tokens` を footer の `Cache write:` と `usage_logs` の列に足し、0 か報告が無いときに出さないこと、移行が既存の行を残すことをテストで固定する
- [ ] `leadingSystemMessages` の大きさを `estimateTextTokens` で見積もり、各プロバイダーの最短のキャッシュ対象の長さと比べる（費用はかからない）
- [ ] `usage_logs` から同じチャンネルで応答が続く間隔の分布を、`Tool call` のログと `usage_logs` から複数ターンの応答の割合の目安を調べる（値はリポジトリに書かない）
- [ ] `scripts/prompt-cache-eval.ts` を足し、列 A、列 B、列 B'、列 C を 3 つの指定（GPT-5.6 以降は `"explicit"` の 2 つを足した 5 つ）とモデルの系統ごとに実行する（有料）
- [ ] 実測の結果で Decisions の**要判断**の行を決め、`status` を `planned` にする

### Phase 1: 指定の実装（Phase 0 で採ると決めた場合）

- [ ] 採ると決めたモデルの系統にだけ指定を送り、ほかのモデルのリクエスト本体が今と同じであることをテストで固定する
- [ ] 区切りを採るなら、目印が窓の最後の発言（返信先があれば返信先）に 1 つだけ付き、毎回変わるシステムメッセージと今回の発言に付かないことをテストで固定する
- [ ] 採ったモデルの 1 つで `bun run e2e chat` と、会話履歴を有効にして `bun run e2e read-earlier` を実行する（`read-earlier` は複数ターンの応答を通る）。指定を送らないモデルでも `chat` を実行する
- [ ] `docs/changes/prompt-caching/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- OpenRouter が入力の途中のシステムメッセージを Anthropic と Gemini へどう渡すかは未確認である。先頭へまとめて移すなら、応答をまたいだ読み込みは先頭のシステムメッセージの範囲に限られ、窓の終わりの区切りは役に立たない。列 C で確認する。
- 1 つの発言が何ブロックになるかは未確認である。応答の間に 20 ブロックを超える発言が足されると、窓の終わりの区切りを置いても前の応答の書き込みは lookback の範囲から外れる。発言の多いチャンネルでは、区切りをもう 1 つ窓の途中に置く案があるが、区切りの上限 4 個の中で決める必要がある。
- 指定による費用の増減は、応答の費用を払う側（運営者の既定の鍵、サーバーの鍵、利用者の鍵）にそのまま及ぶ。どの鍵の応答でも同じ指定を送るので、払う側ごとに選ぶ仕組みは本 change に含めない。
- 会話履歴を読まない応答には `session_id` が無い。OpenRouter は最初のシステムメッセージと最初のシステム以外のメッセージから会話を見分けるので、今回の発言が毎回違うこれらの応答は、同じ guild の中でも別々のプロバイダーへ振り分けられうる。暗黙のキャッシュのヒット率への影響は未確認である。

## 参照

- [OpenRouter Prompt Caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching.md) — プロバイダーごとの料金、自動キャッシュ、`prompt_cache_breakpoint` と `prompt_cache_options`、sticky routing と `session_id`、打ち切ったリクエストの課金
- [OpenRouter Response Caching](https://openrouter.ai/docs/guides/features/response-caching.md) — 同じリクエストへの応答の再利用
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `ResponsesRequest` の `cache_control`（`AnthropicCacheControlDirective`、TTL は `5m` と `1h`）、`prompt_cache_key`、`prompt_cache_options`（`PromptCacheOptions`）、`InputText.prompt_cache_breakpoint`（`PromptCacheBreakpoint`）、`OpenAIResponsesUsage.input_tokens_details` の `cached_tokens` と `cache_write_tokens`、エンドポイントの `supports_implicit_caching` と `pricing.input_cache_read` / `input_cache_write`
- [Anthropic Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) — 自動キャッシュの区切りの位置、20 ブロックの lookback window、区切りの上限
- [Anthropic Tool use with prompt caching](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching) — `tool_choice`、画像の有無、ツール定義の変更が無効にする範囲
