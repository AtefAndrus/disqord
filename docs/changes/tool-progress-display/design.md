---
title: "生成中に実行中のツール名を出す"
status: investigating
priority: low
summary: "返答の生成中に、停止ボタンの横の「生成中...」を、実行中のツールの内容（「過去の発言を読んでいます...」など）に替える"
---

# 生成中に実行中のツール名を出す

## Why

返答の生成中、最後のページには停止ボタンと「生成中...」だけが出る。
モデルがツールを使っている間は本文が増えないので、利用者には、Bot が止まったのか、過去の発言や添付ファイルを読んでいるのかが分からない。
本 change は、ツールの実行中に「生成中...」をそのツールの内容を表す短い文に替え、待っている理由を見えるようにする。

## 依存 / 関連 change

- 連携: [コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) — OpenRouter のサーバーツールの開始と終了を、ストリームの `response.output_item.added` と `done` から `StreamServerToolChunk` として取り出し、updater の `beginServerToolBlock` / `endServerToolBlock` でコード実行の進捗を出している。本 change のサーバーツールの表示（Design の第 2 段階）はこの仕組みに載せ、チャンクと hook を増やさない。あちらは `done` で「完了（n コマンド、うち失敗 m）」に変えるが、本 change の Section の文は実行中のツールだけを表すので、完了の件数は Section に出さない（Decisions の「完了したツールの表示」）。完了の件数をどこに出すかは、あちらで決め直す
- 連携: [画像生成](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/image-generation/design.md) — 画像はクライアントツール `generate_image` で作り、生成中に「画像を生成中」の進捗だけを出す設計がある。その文言は、本 change の第 1 段階で `generate_image` の `progressLabel` になる
- 連携: [openrouter:web_fetch サーバーツール](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/web-fetch-tool/design.md) — 加わるサーバーツールに表示の文言が要る
- 連携: [Web 検索の前後の文章の区切り](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/search-text-break/design.md) — 検索の前後でストリームに何が届くかを調べる点が重なる

## Goals / Non-Goals

**Goals:**

- クライアントツール（`src/llm/tools/` のツール）の実行中、最後のページの「生成中...」を、そのツールの文言に替える。
- ツールが終わったら「生成中...」に戻す。
- Web 検索などのサーバーツールの実行中も、ストリームから開始と終了が分かる範囲で同じ表示をする。
- 確定した返答、停止した返答、エラーの表示には残さない。
- `bun run preview` で、ツールの実行中の表示を確認できる。

**Non-Goals:**

- ツールの引数（検索語、URL、ファイル名など）を表示すること（理由は Decisions）。
- ツールの結果や、実行したツールの一覧を確定した返答に残すこと。
- 表示するかどうかの設定を `/config` に足すこと。

**将来別 change 候補:**

- Web 検索の検索語を表示すること。モデルが書いた文字列をそのまま出すことになるので、表示の前に整える規則と合わせて別に決める。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 文言の置き場所 | クライアントツールは `IClientTool` に必須の `progressLabel` を足し、各ツールのファイルに書く。サーバーツールは item の `type` から文言を引く表を一つ持つ | ツールを足す人が、そのツールのファイルで文言も決める。必須にすれば、文言の無いツールを足すと型の検査で分かる。サーバーツールは `src/llm/tools/` のクラスを持たないので、表を別に持つ |
| 文言の形 | 「過去の発言を読んでいます」のような日本語の動作の文。末尾に「...」を付けて「生成中...」と同じ形にする。長さは `ToolRegistry.register()` で上限を検査する | 停止ボタンの横の文が、同じ大きさと形のまま中身だけ替わるので、表示が跳ねない。上限があれば、生成中の分割で上限の長さを予約する案（「分割の予約」）も取れる |
| 引数を表示するか | 表示しない | 引数はモデルが書いた文字列で、会話にあった個人の情報や、メンションや Markdown の記法を含みうる。表示の前に整える規則が要り、ツールごとに意味のある部分も違う。待っている理由を伝えるには、ツールの種類だけで足りる。OpenClaw の Discord も、既定（`commandText: "status"`）ではツールの名前だけを出す |
| 表示する場所 | 最後のページの Section（停止ボタンの横）の文。`buildStreamingContainer` の `STREAMING_LABEL` を差し替える | 今「生成中...」がある場所の文を替えるだけで、メッセージも行も増えない。本文のページに進捗の行を足す方式は、本文の途中に進捗が挟まって見える。ただし、生成中の分割は Section の文の長さを本文の予算から引く（`updateStreamingMessages` の `measureTextBudget(STREAMING_LABEL)`）ので、文言が長くなる分だけ、生成中のページの区切りは今より早く来うる（「分割の予約」は **要判断**） |
| 分割の予約 | **要判断**。文言の上限の長さの分を常に予約する案と、その時点の文の長さだけを予約する案がある | 上限を常に予約すると、生成中のページの区切りが文言の変化で動かないが、今ちょうど 1 ページに収まる本文が、生成中には 2 ページ目へ送られうる。その時点の文だけを予約すると、ツールが始まった時に区切りが前へ動きうるが、確定済みのページ（`pageState.fixed`）は動かないので、影響は最後のページに限られる。どちらでも確定した返答の分割は変わらない。確定の分割（`updateFinalMessages`）は Section の文を予約に使わないからである |
| 完了したツールの表示 | 出さない。ツールが終わったら、続けて実行中のツールの文言か「生成中...」に戻す。サーバーツールとクライアントツールで同じ規則にする | Section の文は、今なぜ待っているかを示す 1 行である。完了の件数を残すと、次のツールが始まるか本文が届くまでの短い間だけ表示されて消え、ツールの種類によって文の意味が変わる |
| 確定した返答から消す方法 | 何もしない。確定、停止、エラーの描画は Section を持たないので、文言は残らない | `buildFinalContainer` は Section を置かず、`buildStoppedContainer` と `cleanupBotMessagesOnFatalError` も停止ボタンを置かない |
| Discord への書き込みの頻度 | 文言の変化も本文と同じ更新の仕組みに載せ、更新の間隔（`STREAM_UPDATE_INTERVAL`）を基本にする。更新の時点で実行中でないツールは表示しない。ただし今の仕組みには間隔を待たない描画がある（Open Questions の「間隔を待たない描画」） | ツールの開始のたびに編集すると、短いツールが続く応答で編集が連続し、rate limit を早く使う。更新の時点で実行中のツールだけを出せば、一瞬で終わるツールの文言が点滅することもない |
| 表示の設定 | 設けない（常に表示する）。hermes-agent の `display.tool_progress` や OpenClaw の `streaming.progress.toolProgress` は表示の有無を選べる | 両者が既定で表示を絞るのは、進捗を別のメッセージや行として足すからである。本 change は既にある「生成中...」の文を替えるだけで、メッセージも行も増やさない |

## Design

### 現在の動作

`runToolLoop()`（`src/llm/toolLoop.ts`）は、モデルがツールを呼んだターンの終わりに `updater.commitTurn("tool_calls")` を呼び、続く `dispatchCalls()` で呼び出しを 1 件ずつ順に実行する。
各呼び出しの前に `updater.beginToolBlock(call.name)`、後に `updater.endToolBlock(call.name, outcome.render)` を呼ぶ。
どちらも `invokeUpdater()` を通るので、updater の処理が終わるまで、最長 `UPDATER_CALL_TIMEOUT_MS`（10 秒）ツールの実行を待たせる。

Discord の updater（`DiscordStreamingUpdater`、`src/bot/events/streamingUpdater.ts`）の `beginToolBlock` と `endToolBlock` は何もしない。
`commitTurn("tool_calls")` は、ツールに移る前にまだ表示していない本文を更新の間隔を待たずに表示する。
その後、次のターンの本文が届くまで、表示は変わらない。

最後のページの Section は、`buildStreamingContainer`（`src/utils/chatContainerBuilder.ts`）が `STREAMING_LABEL`（「生成中...」）と停止ボタンで作る。
本文を分割するとき、`updateStreamingMessages` は `measureTextBudget(STREAMING_LABEL)` の分を予約する。
更新は、本文が届いたとき（`stageContent`）に、前の更新から `STREAM_UPDATE_INTERVAL`（2 秒）以上経っていれば行う。
本文が届かない間は更新の契機が無い。

この updater は、通常の返答（`src/bot/events/messageCreate.ts`）と「解説する」（`src/bot/events/explainCommand.ts`）が使う。
「解説する」はクライアントツールを渡さないので、そこで出るのはサーバーツールの文言だけである。

サーバーツールについて、`src/llm/openrouter.ts` の `chatStream()` は、完了した `openrouter:web_search` の item（`response.output_item.done`）から検索語と結果を読む。
`openrouter:shell` と `openrouter:web_fetch` の item は `StreamServerToolChunk` の `started` と `finished` として、ほかのサーバーツールの item は届いたことだけを `seen` として渡す。
`runToolLoop()` は、このうち shell だけを updater へ渡す。
`chatService` は updater に渡った時点で「表示した」と見なして再試行をやめるので、ほかのサーバーツールを渡すときは、その扱いを決める必要がある。
OpenAPI の定義では、`openrouter:web_search` の item の `status` は `in_progress` を取りうる。
[コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) の design は、`openrouter:shell` では実行の前に `status: "in_progress"` の `added` が届き、完了時に `done` が届くことを実際のリクエストで確認している。
`openrouter:web_search` でも検索の前に `added` が届くかは確認していない（**未確認**）。
定義には `response.web_search_call.in_progress` などのイベントもあるが、これは OpenAI の `web_search_call` の item のためのもので、OpenRouter の `openrouter:web_search` に対して届くかも確認していない（**未確認**）。

### 第 1 段階: クライアントツール

`IClientTool` に `progressLabel: string` を足し、登録済みのすべてのツールに文言を書く。
例を示す。実装のときに語を整える。

| ツール | 文言 |
| ------ | ---- |
| `read_earlier_messages` | 過去の発言を読んでいます |
| `view_attachment` | 添付ファイルを開いています |
| `read_x_post` | X の投稿を読んでいます |
| `propose_cron_job` | 定期実行の案を作っています |
| `list_pins` | ピン留めを読んでいます |
| `create_poll` | 投票を作っています |

updater は registry を持たないので、`dispatchCalls()` が `dispatcher` を通して registry から文言を取り、`beginToolBlock(name, label)` で渡す。

`DiscordStreamingUpdater` は、実行中のツールの文言を状態として持つ。

- `beginToolBlock` は文言を状態に入れ、更新を予約して、Discord の書き込みを待たずに戻る。ツールの実行を、表示の編集の分だけ遅らせないためである。
- `endToolBlock` は状態を消し、更新を予約する。次のツールが続けて始まれば、予約された更新はその文言を出す。
- 更新の予約は、前の更新から `STREAM_UPDATE_INTERVAL` が経つ時刻に 1 回だけ動くタイマーにする。本文が届かない間も、文言の変化を表示するためである。予約が既にあれば足さず、`markFinalized()` で取り消す。
- 更新は、その時点の状態の文言（無ければ `STREAMING_LABEL`）で Section を組む。前回の表示と本文も文言も同じなら、編集しない。
- 今の reconciliation の直列化（`updateInFlight`、`dirty`）はそのまま使う。

`buildStreamingContainer` は、Section の文を引数で受け取る。
分割で予約する長さは、Decisions の「分割の予約」で決める。

### 第 2 段階: サーバーツール

`openrouter:web_search` などのサーバーツールは、`chatStream()` が `output_item.added` を受け取ったときに始まり、`done` で終わったとみなす。
[コード実行](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/code-execution/design.md) の `StreamServerToolChunk` と `beginServerToolBlock` / `endServerToolBlock` を使い、updater はクライアントツールと同じ状態に文言を入れる。
同じターンの中で複数のサーバーツールが重なったときは、最後に始まったものの文言を出し、それが終わったら残っているものの文言に戻す。
ターンの途中で本文が届いている間も、文言は Section に出し続ける。

文言は item の `type` から引く表で決める（`openrouter:web_search` なら「Web を検索しています」）。
表に無い `type` は「ツールを使っています」にする。

この段階は、`openrouter:web_search` の `added` が検索の前に届くことを確認してから実装する。
検索が終わった後に `added` と `done` が続けて届くなら、文言はほとんど表示されず、この段階の効果は無い。

### 変更対象ファイル

- 修正: `src/llm/tools/registry.ts` — `IClientTool` の `progressLabel` と、`register()` での長さの検査
- 修正: `src/llm/tools/` の各ツール — `progressLabel`
- 修正: `src/llm/toolLoop.ts` — `IToolLoopUpdater` の `beginToolBlock` に文言を渡す。第 2 段階でサーバーツールのチャンクを updater へ渡す
- 修正: `src/services/chatService.ts` — `createTrackingUpdater` の受け渡し
- 修正: `src/bot/events/streamingUpdater.ts` — 実行中のツールの状態、更新の予約、分割の予約
- 修正: `src/utils/chatContainerBuilder.ts` — `buildStreamingContainer` の Section の文
- 修正: `src/llm/openrouter.ts` — 第 2 段階で、`openrouter:web_search` の item も `StreamServerToolChunk` の `started` と `finished` にする
- 修正: `scripts/preview/fixtures.ts` — ツールの実行中の表示の例
- 修正: `tests/unit/` の `bot/events/streamingUpdater.test.ts`、`llm/toolLoop.test.ts`、`utils/chatContainerBuilder.test.ts`、`llm/registry.test.ts`

## Tasks

- [ ] 第 2 段階の前提として、Web 検索を使う応答のストリームを記録し、`openrouter:web_search` の `added` が検索の前に届くかを調べる（[Web 検索の前後の文章の区切り](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/search-text-break/design.md) の調査と同じ記録を使える）
- [ ] 文言の一覧と上限の長さ、分割の予約を決め、`status` を `planned` にする
- [ ] 第 1 段階を実装し、単体テストとプレビューを足す
- [ ] `bun run e2e chat` と、`docs/e2e.md` が `read_earlier_messages` と `view_attachment` に挙げる履歴のシナリオを実行する（ツールを使う応答の描画の変更を通す）
- [ ] 第 2 段階を実装し、`bun run e2e search` を実行する
- [ ] 手動確認: 過去の発言を読ませる質問をして、生成中に停止ボタンの横の文が替わり、確定した返答には残らないことを見る
- [ ] `docs/changes/tool-progress-display/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **短いツールは表示されない**: 更新の間隔の中で終わるツールは表示しないので、ピン留めやリアクションのような短いツールの文言はほとんど出ない。待たされる時間が長いツールほど表示されるので、目的には合うと考えている。
- **編集の回数**: ツールが長く続く応答では、本文が増えない間にも文言の変化のための編集が加わる。今は編集の無かった時間に編集が入る。
- **間隔を待たない描画**: `DiscordStreamingUpdater` の `reconcile()` は、描画の途中に `stageContent` が来て `dirty` が立つと、描画の直後に 1 回だけ更新の間隔を確認せずにもう一度描画する。`commitTurn("tool_calls")` の描画も間隔を待たない。文言の変化をこの描画にも載せると、間隔の中に始まった短いツールの文言が表示されることがあり、Decisions の「更新の時点で実行中でないツールは表示しない」は、間隔を待つ描画についてだけ成り立つ。文言の変化だけで `dirty` を立てるか、この描画では文言を出さないかを実装の前に決める。
- **e2e の検査**: 生成中の表示は確定すると消えるので、今の e2e は最後の表示しか読まず、この表示を検査しない。単体テストとプレビューで確認する。

## 参照

- [OpenClaw の Discord の文書（streaming.progress.toolProgress、commandText）](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md)
- [hermes-agent の設定の文書（display.tool_progress）](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/configuration.mdx)
- OpenRouter の OpenAPI の定義（`https://openrouter.ai/openapi.json`）: `StreamEvents`、`OutputItems`、`OutputWebSearchServerToolItem`
