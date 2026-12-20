---
title: "停止中に届いた発言に起動後に答える"
status: investigating
priority: medium
summary: "Bot が止まっていた間や Gateway のセッションを作り直す間に届いたメンションと自動応答チャンネルの発言を、起動後に Discord の履歴から見つけ、返答の記録で二重の返答を防ぎながら答える"
---

# 停止中に届いた発言に起動後に答える

## Why

DisQord は、Gateway の `messageCreate` イベントを受け取って発言に答える（`src/index.ts` の `client.on("messageCreate", ...)`）。
プロセスが止まっている間（デプロイの入れ替え、異常終了）に届いた発言は、イベントを受け取るプロセスが無いので、起動した後も答えない。
終了処理の間に届いた発言も、`shutdown()` が `shuttingDown` を立てた後の `messageCreate` を捨てるので答えない（`src/index.ts`）。
Gateway の接続が切れた場合、Discord が取りこぼしたイベントを送り直すのは Resume できたときだけで、セッションを作り直したときは送り直さない（Discord の Gateway の文書の Resuming）。
メンションした利用者には、返答も、Bot が止まっていたことも届かない。

本 change は、起動の後とセッションを作り直した後に、止まっていた間の発言を Discord の履歴から読み直して答える。

## 依存 / 関連 change

- 連携: [reply-message-batching](../reply-message-batching/design.md) — 同じ人の続けての発言を、最後の発言を起点にまとめて扱う考え方を共有する。本 change でも、止まっていた間の同じ人の複数の発言には最後の発言だけで答える
- 連携: [gateway-health-check](../gateway-health-check/design.md) — Gateway の無応答を検出して再起動すると、その間に届いた発言を本 change が拾う。本 change が記録する「発言を受け取れていた最後の時刻」は、無応答の判定と同じく Gateway の接続状態から決める
- 連携: [conversation-regeneration](../conversation-regeneration/design.md) — 再起動で止まった返答（`stopped`）は、本 change も再生成も答え直さない。再生成のボタンは完了した返答の最終ページにだけ付く（同 design の「操作の入口」）ので、最初の生成が止まった返答には押すボタンが無い

## Goals / Non-Goals

**Goals:**

- Bot が止まっていた間と、Gateway のセッションを作り直す間に届いた、Bot へのメンションに答える
- 自動応答チャンネルでは、その間の発言を通常と同じ返答判定にかけ、返答すると決まったものに答える
- 1 つの発言に 2 回答えることを、通常の経路と同じ返答の記録で防ぐ。通常の経路と読み直しが重なる場合、同じデータベースを使う 2 つのプロセスが重なる場合、起動を繰り返す場合を対象にする。記録を消す経路（黙る判定、リアクションだけの返答）の後に残る例外は Open Questions の「記録を消した発言の読み直し」にある
- 遅れて答えたことを、返答の表示とモデルへの指示の両方で示す

**Non-Goals:**

- 発言の本文をデータベースに保存すること。読み直しは Discord の履歴から行い、新たに保存するのは時刻 1 つと、返答の記録への目印だけである
- 再起動で止まった返答（`stopped`）を答え直すこと
- DM。Bot は DM の会話を扱わない（`messageCreate.ts` は `message.guild` の無い発言を捨てる）
- 別々のデータベースを持つ 2 つのプロセスが同時に動くときの二重の返答。今の通常の経路でも防いでおらず、本 change の読み直しも同じ記録で防ぐので、防げる範囲は変わらない

**将来別 change 候補:**

- 異常終了で `生成中...` と停止ボタンのまま残ったページを、起動時に失敗の表示へ書き換えること。起動時の `markPendingFailed`（`src/services/replyRecordService.ts`）は記録の状態を `failed` にするだけで、ページは変えない

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 読み直しを始める契機 | 起動では `ClientReady` で全 guild を読む。その後は shard ごとに、その shard の 2 回目以降の `shardReady` で、その shard の guild だけを読む。`shardResume` では読まない | discord.js の `shardReady` は、READY を受け取った時点ではなく、READY に含まれる guild がそろった後（`WebSocketShard` の `allReady`）に、セッションを作るたびに出る（`node_modules/discord.js/src/client/websocket/WebSocketShard.js` の `checkReady`、`WebSocketManager.js`）。最初の接続でも shard ごとに 1 回出るので、回数は shard ごとに数える。guild を待つ時間が切れたときも、届かなかった guild を `unavailableGuilds` に入れて出る（`checkReady` の `waitGuildTimeout`）ので、その guild はその回の読み直しから外れる（Open Questions）。作り直したセッションには取りこぼしが送り直されない。`shardResume` は送り直しが終わった合図なので、読み直す発言が無い |
| メンションを読み直す期間の始まり | 読み直しを始める時刻から、期間の上限（下の行）だけ遡った時刻 | 記録の無いメンションは、リアクションと記録を作る前の返信（下の「答えない発言」）を除けば、答えていないメンションである。黙る判定はメンションにかからないので、前のプロセスがいつまで受け取れていたかを知らなくても、上限の期間を読めば足りる。[reply-message-batching](../reply-message-batching/design.md) が終了処理で捨てたまとまりの発言も期間には入るが、本文の無いメンションの後の本題は答える対象にならない（下の「本文の無いメンション」の行） |
| 自動応答チャンネルを読み直す期間の始まり | プロセスが発言を受け取れていた最後の時刻を `bot_state` に定期的に書き、そこから一定の幅だけ前を始まりにする。終了処理の始まりにも書く。セッションの作り直しでは、同じ時刻をメモリから使う | 自動応答チャンネルでは、返答判定が黙ると決めた発言の記録を消す（`messageCreate.ts` の `deletePendingWithoutPages`）。黙った発言を覚える `ReplyGateService` の `silenced` はメモリにしかなく、再起動で消える。そのため、記録の無い発言が黙った発言なのか受け取っていない発言なのかを、記録からは区別できない。受け取れていた最後の時刻より後の発言なら、どのプロセスも判定していない。時刻の書き方と幅は Design の「受け取れていた最後の時刻」にある |
| 読み直す期間の終わり | その shard が READY を受け取った時刻。`Events.Raw` で受け取る `READY` の dispatch から取る | READY の後に届いた発言は、discord.js が通常の経路へ渡す。最初の接続では、クライアントの準備がそろうまで dispatch を溜め、そろった後に順に処理する（`WebSocketManager.js` の `handlePacket`）。セッションの作り直しでは溜めずに処理する。`shardReady` の時刻を終わりにすると、READY から guild がそろうまでの間の発言を、通常の経路と読み直しの両方が扱う。終わりを READY に置いても重なりは無くならない。期間は発言の ID（作成時刻を含む snowflake、Discord の Reference の Snowflakes）で比べ、終わりは Bot が READY を受け取ったローカルの時刻なので、作成が READY の受信より前で、配信が READY の後になった発言は両方に入る。終わりを READY に置くのは、この重なりを READY の前後の短い間に限るためである。重なった発言は同じプロセスの中で扱われ、下の記録の取り合いに加えて、通常の経路が同じイベントの再到着に使う確認（`messageCreate.ts` の `wasSilenced` と `answeredWithReaction`）がかかる |
| 期間の上限 | メンションと自動応答で別の上限を置く（**要判断**。案: メンションは 1 時間、自動応答は 10 分） | 遅れた返答の価値は時間とともに下がり、自動応答はメンションほど返答を求められていない。1 時間は、会話の窓が遡る長さ（`WINDOW_RAW_AGE_MS`、`src/services/conversationWindow.ts`）と、返答判定が判定した発言を覚える長さ（`REMEMBER_MS`、`src/services/replyGateService.ts`）に揃う。hermes-agent の既定は 6 時間（`window_seconds` の既定値 21600） |
| 受け取れていた最後の時刻が無い起動 | メンションだけを読み、自動応答チャンネルは読まない | 本 change を入れる前のバージョンから入れ替えた最初の起動が当たる。始まりが分からないまま自動応答チャンネルを読むと、前のプロセスが黙ると決めた発言を判定し直す |
| メンションを探す方法 | guild ごとに Search Guild Messages を 2 つに分けて呼ぶ。1 つは `mentions` に Bot のユーザー ID を入れ、もう 1 つは `mentions_role_id` にその guild で Bot が持つロールをすべて入れる。どちらにも `min_id` と `include_nsfw=true` を付け、結果は発言の ID で重複を除いて合わせる | 許可チャンネルが設定されていない（`allowedChannels` が null の）guild では、どのチャンネルのメンションにも答える（`src/utils/autoReplyChannel.ts` の `getChannelResponseMode`）。チャンネルごとに履歴を読むと、guild のチャンネルの数だけ REST を呼ぶ。検索なら guild ごとに 2 回から始められる（1 回 25 件まで）。文書は `mentions` と `mentions_role_id` を別々の絞り込みの条件として載せ、両方を付けた 1 回の検索がどちらかに当たる発言を返すかは書いていない（**未確認**）ので、1 回にまとめない。通常の経路の `message.mentions.has(botId, { ignoreEveryone: true })` は、Bot の member が持つロールのどれかへのメンションでも true を返す（`node_modules/discord.js/src/structures/MessageMentions.js` の `has` の `ignoreRoles` の分岐）ので、Bot 専用のロールに限らず、Bot が持つロールをすべて入れる（`mentions_role_id` は 100 件まで）。検索は既定で年齢制限のあるチャンネルを除く（`include_nsfw` の既定は false） |
| 自動応答チャンネルの発言を探す方法 | 自動応答チャンネルと、それを親に持つ進行中のスレッドを、Get Channel Messages の `after` で読む。スレッドは guild の進行中のスレッドの一覧から、`last_message_id` が期間の始まりより後のものだけを読む | 検索は、長く読まれていない発言では件数より少なく返すことがあり、件数で続きを判断しないよう文書に書かれている（Search Guild Messages）。メンションの無い発言を漏れなく集める用途には、チャンネルの履歴を使う。自動応答チャンネルの数は設定で決まる |
| 答えない発言 | 返答の記録がある発言（下の `failed` の 1 種類を除く）、Bot 自身がリアクションを付けた発言、Bot の返信（`message_reference` がその発言を指す Bot の発言）がある発言 | 記録は返答を始めたときに作られ（`createPending`）、判定で黙ると決めたときは消される。残った記録は、何かを表示したか、表示する前にプロセスが終わったもの（次の行）である。リアクションだけで答えた発言は記録を消す（`messageCreate.ts` の `answeredWithReaction` の周辺）。記録を作る前に返信で断る経路（OpenRouter の接続を求める案内、添付のエラー、本文の無いメンションへの入力エラー）も記録を残さない。この 2 つは Discord 側の痕跡で見分ける |
| 本文の無いメンション | 本文（スタンプ、埋め込みの絵文字、投票の文を含む `inputText`）が空で添付も無いメンション（`prepareInput` が「メッセージを入力してください。」を返す条件）には答えず、入力エラーも遅れて返さない。reply-message-batching が入った後に、その後の本題を拾うかは**要判断** | 拾うには 3 つを決める必要がある。(1) 起点: reply-message-batching の通常の経路は本文の無いメンションの「次の発言」を本題とし、読み直しが別の発言を選ぶと、同じ依頼の記録が別の発言に付く。(2) 答えたかの判断: 本題が答えられていれば記録は本題の側にだけあるので、本題の記録を見る。(3) メンションとしての扱い: メンションだけで答えるチャンネルでは、メンションの無い本題を `messageCreate.ts` が最初に捨てる（`responseMode === "mention-only"` の確認）ので、読み直しの処理へ「メンションへの返答として扱う」ことと課金する API キーの決め方（`resolveForMention`）を渡す必要がある。決めるまでは、`@Bot` の直後に本題を送り、まとまりが確定する前に Bot が止まった依頼には答えない。本題はメンションの検索にも、メンションだけで答えるチャンネルでは自動応答チャンネルの履歴にも入らない |
| `failed` の記録の扱い | `page_count` が NULL で、ページの行が 1 件も無く、期間内の Bot 自身の発言にその発言の停止ボタン（`customId` が `stop_response_<発言 ID>`）を持つものが無い `failed` だけを、まだ答えていない発言とみなす。ほかの `failed` には答えない | 生成のエラーは送ったページの数を入れて `failed` で確定し（`finalize(..., "failed", renderedPageCount)`）、エラーの返信も送る。リアクションだけの経路が `failed` にするときは 0 を入れる。`page_count` が NULL のまま `failed` になるのは起動時の `markPendingFailed` だけで、前のプロセスが記録を作った後、確定せずに終わったことを表す。ページの行が無くても、ページが無いとは限らない。初期ページは `channel.send()` が返った後に `appendPage` で行を足す（`messageCreate.ts` の `botMessageCreated`）ので、その間に終わると、初期ページは Discord に残り、行は無い。初期ページは返信ではないので `message_reference` では見つからないが、生成中の表示は `appendPage` の後に始まるので、残った初期ページは停止ボタン（`buildStreamingContainer` に渡す `triggerMessageId`、`src/utils/buttonBuilder.ts`）を持ったままである |
| 二重の返答を防ぐ仕組み | 記録の無い発言は通常の経路と同じ `createPending`（`INSERT OR IGNORE`）で取る。上の `failed` は、`failed` から `pending` への CAS で取り直す。読み直しでは、記録を取る前の返信（OpenRouter の接続を求める案内、添付のエラー、入力エラー）を送らず、その条件に当たる発言は返信せずに飛ばしてログに残す | 同じデータベースを使うかぎり、通常の経路と読み直しのどちらが先に取っても、記録が残っている間は、もう一方は記録を見て手を引く（`messageCreate.ts` の `findByTrigger` の確認）。先に取った側が黙ると決めるか、リアクションだけで答えて記録を消した後は、記録では防げない（Open Questions の「記録を消した発言の読み直し」）。この取り合いは `createPending` より後の返信だけを守る。通常の経路は、課金する API キーが無いときの案内と、判定を通さない発言の添付のエラーを `createPending` より前に送る（`messageCreate.ts` の `resolveForMention` の後と `prepareInput`）ので、2 つのプロセスが重なると、通常の経路と読み直しの両方がこの返信を送りうる。読み直しがこれらを送らなければ、重なっても返信は通常の経路の 1 回だけになる。止まっていた間の発言に遅れて断りを返す価値も低い |
| 落ちて残った記録の取り直し | 読み直しで作った記録と取り直した記録に目印を付け、目印のある `failed` は次の起動で取り直さない | 読み直した発言の処理中にプロセスが落ちると、次の起動の `markPendingFailed` がまた `page_count` NULL の `failed` を残す。目印が無ければ、起動のたびに同じ発言を処理して落ち続けうる。hermes-agent の `max_attempts`（既定 3）と同じ目的で、遅れた返答の価値は低いので 1 回にする。目印は記録の行にあるので、行が消えると目印も消える。返答判定が黙ると決めたとき（`messageCreate.ts` の `decision === "silent"` の後）と、リアクションだけで答えたとき（`answeredWithReaction` に足した後）は、`deletePendingWithoutPages` で行を消す。そのため目印が防ぐのは落ちて残った記録の取り直しだけで、1 つの発言を読み直す回数を 1 回に限るものではない（Open Questions の「記録を消した発言の読み直し」） |
| 1 回の読み直しで答える件数 | 上限を置き、超えた分には答えずログに件数を残す（**要判断**。案: guild ごとに 5 件） | 1 件ごとに有料の生成がかかり、自動応答では判定もかかる。hermes-agent の `max_dispatches`（既定 10）にあたる |
| 同じ人の複数の発言 | チャンネルと発言者の組ごとに、答えたかを見る前に最後の発言を選び、その発言が答えていない発言のときだけ答える。通常の経路の処理に渡すのは最後の発言だけである | 会話履歴が有効な guild では、前の発言は記録の無い人の発言として会話の窓に入るので、最後の発言への返答が前の発言も読める。「起きてる？」の後に送った本題に 2 回答えずに済む。会話履歴が無効な guild では通常の経路が窓を組まない（`messageCreate.ts` の `settings.historyEnabled` の確認）ので、前の発言は判定にも生成にも届かず、最後の発言の本文だけで答える。reply-message-batching の通常の経路はこのとき断片の本文を最後の発言につなぐので、同じまとまりでも、読み直しと通常の経路で判定と生成に届く本文が変わる（Open Questions の「読み直しで断片をつながないこと」）。答えた発言を先に除いてから最後を選ぶと、reply-message-batching が断片 A と B をまとめて B に答えた組で、記録の無い A が最後になり、A にもう一度答える。[busy-followup-handling](../busy-followup-handling/design.md) が前の依頼の記録を消して追加の発言に答えた組も同じである。ただし、この規則が効くのは、最後の発言が候補として集まる場合に限る（Open Questions の「候補に入らない最後の発言」） |
| 答える順序と同時実行 | 古い発言から 1 件ずつ、通常の経路と同じ処理（`createMessageCreateHandler` の関数）で答える。処理は `createInFlightTracker` に登録する | 同じチャンネルの返答が発言の順に並ぶ。REST と生成の同時実行を通常の経路より増やさない。登録すれば、終了処理が通常の返答と同じく完了を待つ |
| 会話の窓 | `detached: true` で組む | 窓の縮小は現在時刻を基準に古い発言を落とす（`conversationWindow.ts` の `shrinkToLimits` と `WINDOW_SHRUNK_AGE_MS`）ので、遅れて組むと窓が縮み、空にもなる。`detached` は発言が投稿された時点の会話を読み、チャンネルに保持した窓も変えない（`BuildConversationWindowInput` の注釈）。「解説する」が同じ理由で使っている（`src/bot/events/explainCommand.ts`） |
| 遅れの伝え方 | 最初のページを発言への返信（`allowedMentions` の `repliedUser: false`）にし、フッターの注記（`FinalMetadata.note`）に「Bot の停止中に届いた発言への返答」と書く。モデルには、発言の日時と、遅れて答えていることを system 指示で伝える | 通常のページは返信ではなく `channel.send` で送る（`messageCreate.ts`）。間に別の発言が挟まった後では、返信でないと何への返答か分からない。注記は Web 検索の失敗の案内と同じ場所に出る。日時の system 指示は現在の時刻を書く（`chatService.ts` の `buildDateTimeSystemMessage(new Date(), ...)`）ので、発言の日時を足さないと「今日」「さっき」の解釈がずれる |
| 起動後の読み直しを始める時期 | READY から一定時間待って始める（案: 30 秒）。セッションの作り直しでは待たない | 入れ替えのとき、前のプロセスが終了処理の最中だと、その生成はまだページを送りうる。前のプロセスは SIGTERM から `CHAT_SHUTDOWN_TIMEOUT_MS`（8 秒）で抜ける（`src/index.ts`）。待たずに `failed` を取り直すと、前のプロセスの後のページがその記録に入り、2 つの返答が 1 つの記録に混ざる（下の「2 つのプロセスが重なるとき」） |
| 機能の切り替え | 運営者が環境変数で有効にする（**要判断**。guild ごとの設定にするか） | 有効にすると、止まっていた間のメンションに、利用者の API キーで遅れて生成する。guild ごとの設定にするなら、設定パネルと `guild_settings` の列が要る。[settings-hierarchy](../settings-hierarchy/design.md) が guild の設定の置き場所を扱う |

## Design

### 変更対象ファイル

- 新規: `src/services/missedMessageRecovery.ts` — 期間の決定、候補の収集、答えない発言の除外、件数の上限、順序の決定
- 修正: `src/index.ts` — 受け取れていた最後の時刻の定期的な書き込みと終了処理での書き込み、shard ごとの READY の時刻の記録（`Events.Raw`）、`ClientReady` と shard ごとの `shardReady` からの読み直しの開始
- 修正: `src/db/repositories/botState.ts` — 時刻の読み書き
- 修正: `src/db/schema.ts`、`src/db/repositories/replyRecord.ts`、`src/services/replyRecordService.ts` — 読み直しの目印の列、`failed` から `pending` への CAS、読み直しで作る記録
- 修正: `src/bot/events/messageCreate.ts` — 読み直した発言として処理する引数（発言の日時）を受け、窓を `detached` で組み、最初のページを返信で送り、注記を付け、system 指示を足す
- 修正: `src/services/chatService.ts` — 遅れて答えることを伝える system 指示
- 修正: `src/config/envVars.ts` — 有効にする環境変数と期間の上限
- 修正: `scripts/e2e/index.ts`、`scripts/e2e/scenarios.ts` — bot を起動する前に投稿するシナリオ
- 修正: `AGENTS.md` — 新しい e2e シナリオの説明

### DBスキーマ変更

- `bot_state` に、受け取れていた最後の時刻（ms）の行を 1 つ足す。表は既にある（`src/db/schema.ts`）。
- `reply_records` に、読み直しで扱ったことを示す列を足す（案: `recovered INTEGER NOT NULL DEFAULT 0`）。
  既存の行は 0 で、通常の経路は 0 のまま作る。

### 受け取れていた最後の時刻

この時刻は自動応答チャンネルの読み直しだけが使う。

プロセスは一定の間隔（案: 30 秒）で、Gateway に接続できていると判定できたときだけ、現在時刻を `bot_state` に書く。
終了処理の始まり（`shuttingDown` を立てたとき）にも、同じ判定を満たすときだけ書く。
判定は [gateway-health-check](../gateway-health-check/design.md) の規則と同じにし、すべての shard の `status` が `Status.Ready` で、heartbeat の ACK（shard の `lastPingTimestamp`）が古すぎないことを条件にする。
`client.isReady()` は使わない。
`isReady()` が見る `WebSocketManager` の `status` は、最初に `Ready` になった後に戻らない（`WebSocketManager.js` で `status` に代入するのは初期化と `triggerClientReady` だけである）ので、切断の間も true のままである。
判定を満たさない間に書かないのは、切断や無応答で取りこぼしている間の時刻で、取りこぼし始めた時刻を上書きしないためである。
無応答を検出して再起動するときも、終了処理は判定を満たさないので書かず、無応答になる前の時刻が残る。

読み直しが使う値は、書き込みに上書きされる前に取る。
起動では、定期の書き込みを始める前に `bot_state` から読んでメモリに写し、その後で書き込みを始める。
セッションの作り直しでは、その shard の READY を受け取った時点で、メモリにある最後の時刻を写す。
READY を受け取ってから guild がそろうまで、shard の `status` は `Ready` ではない（`WebSocketShard.js` の `onReadyPacket` が `WaitingForGuilds` にする）ので、その間に書き込みは起きない。

読み直しの期間は、この時刻から一定の幅だけ前を始まりにする。
幅は、書き込みの間隔と処理の遅れに、reply-message-batching が待つ時間の上限を足したものより長くする。
まとまりを待っている間の発言は受け取った後に答える前に捨てられうるので、その分も期間に入れる。
始まりを早めにずらすので、異常終了の直前に通常の経路が判定した発言も期間に入るが、それらには記録があるか、記録が消えていれば、黙った発言をもう一度判定するだけである。

### 読み直しの流れ

1. メンションと自動応答チャンネルのそれぞれの期間（始まりと終わり）を決め、時刻を snowflake にする（discord.js の `SnowflakeUtil`）。
2. 対象の guild を順に回る。guild ごとに、メンションをユーザーとロールの 2 つの検索で集めて発言の ID で重複を除き、自動応答チャンネルとそのスレッドの発言を履歴で集める。Bot の返信と初期ページで答えた発言を見分けるため、同じ期間の Bot 自身の発言も検索（`author_id`）で集め、その `message_reference` が指す発言と、停止ボタンの `customId` が指す発言を集める。
3. 候補から、Bot と Webhook の発言（e2e の試験用 bot を除く）と、期間より古い発言を除く。
4. チャンネルと発言者の組ごとに最後の発言を 1 つ選ぶ。この時点では、答えた発言も選ぶ対象に残す。
5. 選んだ発言が答えない発言（Decisions の表）なら、その組には答えない。Bot のリアクションは検索の結果に含まれない（Search Guild Messages は `reactions` を返さない）ので、記録の無いメンションは個別に取得して `reactions` の `me` を見る。本文の無いメンションは答えない（Decisions の表）。
6. 残った発言を古い順に並べ、guild ごとの上限で切る。
7. 1 件ずつ、通常の経路の処理に「読み直した発言」として渡す。記録の取り合いに負けた発言は、通常の経路が先に扱ったものとして飛ばす。

検索は、`sort_by=timestamp` と `sort_order=asc` で古い順に読み、次のページは前のページの最後の発言の ID を `min_id` にして読む。
文書は返った件数で続きを判断しないよう求めている（Search Guild Messages）ので、25 件より少ないページでは止めない。
発言が 1 件も無いページが返るか、検索ごとのページ数の上限（案: 8 ページ）に達したら止め、上限で止めたときはログに残す。
除外と発言者ごとのまとめは、集め終えてから行う。
`offset` で進める方法は採らない。`total_results` は発言の作成と削除が続く間は正しくないことがあると文書にあり、終わりの判断に使えない。
検索が HTTP 202（索引の準備中）を返したら、`retry_after` 秒待って 1 回だけ再試行し、それでも 202 ならその guild のその検索を諦めてログに残す。
検索の結果の発言に `components` が含まれるかは**未確認**である。
含まれなければ、停止ボタンを調べるために Bot 自身の発言を Get Channel Messages で取り直す。

REST の呼び出しは discord.js の REST に任せる。
`@discordjs/rest`（2.6.3）は、route ごとの制限と全体の毎秒 50 回（Discord の Rate Limits の文書の Global Rate Limit）に合わせて待ち、429 を受けると待ってから送り直す（`node_modules/@discordjs/rest/dist/index.js`）。
読み直しは guild とチャンネルを順に回るので、同時に送る要求は 1 本である。

### 読み直した発言の処理

通常の経路との違いは次の 4 点だけにし、判定、課金する API キーの決め方、添付の扱い、生成、記録の確定は通常の経路と同じにする。

- 会話の窓を `detached: true` で組む。
- 最初のページを発言への返信で送る。
- フッターに遅れて答えた旨の注記を付ける。
- 発言の日時と遅れて答えていることを、system 指示で伝える。

記録を作る `createPending` に目印を付ける引数を足し、`failed` の取り直しも目印を付けて行う。

### 2 つのプロセスが重なるとき

同じデータベースを使う新しいプロセスが起動すると、起動時の `markPendingFailed` が、前のプロセスの生成中の記録も `failed` にする（`src/index.ts` の `bootstrap`）。
その後に前のプロセスが送ったページは、記録には加わらないが Discord には残る。
`ReplyRecordService.appendPage` が送ったページを消させるのは、`finalize` で確定した（`finalized_at` のある）記録だけで、`markPendingFailed` は `finalized_at` を NULL のまま残すからである。
前のプロセスの最後の `finalize` も `pending` でない記録を変えないので、その返答の記録は `failed` のまま残る。

読み直しが `failed` を `pending` へ取り直すと、前のプロセスの `appendPage` が再び通り、前のプロセスの返答と読み直しの返答が 1 つの記録に混ざる。
起動後の読み直しを前のプロセスの終了処理より後に始めるのは、これを避けるためである。
前のプロセスが SIGTERM を受けずに動き続ける重なり方では、この待ち時間では防げない（下の Open Questions）。

## Tasks

- [ ] 「要判断」の 4 行（期間の上限、本文の無いメンション、件数の上限、機能の切り替え）と Open Questions の 5 項目（候補に入らない最後の発言、記録を消した発言の読み直し、読み直しで断片をつながないこと、期間の終わりが候補の収集に効いていない、イベントだけが途絶えた間の最後の時刻）を決め、検索の遅れを測ってから `status` を `planned` にする
- [ ] 受け取れていた最後の時刻の書き込みと読み出しを実装し、テストする
- [ ] 読み直しの目印の列、`failed` の取り直し、読み直しで作る記録を実装し、テストする
- [ ] 候補の収集と除外、件数の上限、順序の決定を実装し、REST をモックしてテストする（検索のページ送り、ユーザーとロールの両方の検索に当たる発言、停止ボタンの残った初期ページ、答えた発言が最後にある組、本文の無いメンション、記録を取る前の返信の条件に当たる発言を含む）
- [ ] 読み直しを始める契機を、shard ごとの `shardReady` の回数と READY の時刻でテストする
- [ ] 読み直した発言の処理（`detached` の窓、返信の最初のページ、注記、system 指示）を実装し、テストする
- [ ] bot を起動する前に試験用 bot がメンションを投稿し、起動後に注記付きの返答が届くことを確認する e2e シナリオを足す。今の e2e はシナリオより先に bot を起動する（`scripts/e2e/index.ts`）ので、`shutdown` と同じく単独で走る特別な扱いが要る。`AGENTS.md` の End-to-end 節に説明を足す
- [ ] 足したシナリオと、通常の経路を変えるので `chat` を実行する
- [ ] 手動確認: 自動応答チャンネルで、止まっていた間に人が投稿した発言（メンション無し）が、起動後に判定を通って返答されること。試験用 bot の発言は、メンションしないと答えない（`messageCreate.ts` の `isE2eTester` の確認）ので、e2e では確認できない
- [ ] `docs/changes/missed-mention-recovery/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **検索の索引の遅れ**: 停止の直前に投稿されたメンションが、起動直後の Search Guild Messages の結果に入るかは確認していない（**未確認**）。索引に入るまでの時間が長ければ、検索では取りこぼす。測って遅れが大きければ、許可チャンネルが設定された guild ではそのチャンネルの履歴を読み、検索は許可チャンネルが無い guild だけに使う。
- **返信の通知の扱い**: 検索の `mentions` に、Bot の発言への返信で相手を通知する設定のもの（返信の ping）が含まれるかは**未確認**である。通常の経路は、返信の ping も `message.mentions.has` でメンションとして扱う（**未確認**: discord.js が返信先の発言者を `mentions.users` に入れるのは、Discord が `mentions` に入れたときに限られるかどうか）。
- **SIGTERM を受けない重なり**: 前のプロセスが動き続けたまま新しいプロセスが起動すると、起動を待っても前のプロセスの生成と混ざりうる。今の通常の経路でも、新しいプロセスの `markPendingFailed` が前のプロセスの生成中の返答の記録を `failed` にし、返答のページが記録から漏れるので、この重なり方は本 change と関係なく避けるべき運用である。
- **候補に入らない最後の発言**: 同じ人の最後の発言で組を判断する規則は、最後の発言が候補として集まるときにしか効かない。たとえば、自動応答チャンネルでメンションした人が、その生成中にメンション無しで追加の発言を送り、[busy-followup-handling](../busy-followup-handling/design.md) が前のメンションの記録を消して追加の発言に答えた場合、追加の発言はメンションの検索に入らず、自動応答チャンネルの期間（メンションより短い）からも外れうる。このとき読み直しは、記録の無い前のメンションを最後の発言とみなし、訂正前の依頼に答える。メンションの期間に入る同じ人の発言を、メンションでなくても組の判断に加えるかを決める（**要判断**）。
- **記録を消した発言の読み直し**: 黙る判定とリアクションだけの返答は記録の行を消すので、その発言は、目印も含めて記録の無い発言に戻る。次の 2 つの場合に、同じ発言をもう一度扱う。(1) 読み直しで黙ると判定した自動応答チャンネルの発言は、次の起動の自動応答の期間にまだ入っていると（そのプロセスが受け取れていた最後の時刻を書く前に落ちたときや、発言が書いた時刻から幅の内にあるとき）、もう一度判定される。判定の費用がまたかかり、判定がぶれれば 2 回目は答える。(2) 同じデータベースを使う 2 つのプロセスが重なり、片方の読み直しが発言を取得して Bot のリアクションが無いと見た後、記録を取る前に、もう片方がその発言にリアクションで答えて記録を消すと、読み直しの `createPending` が通り、リアクションで答えた発言にもう一度答える。同じプロセスの中では `wasSilenced` と `answeredWithReaction` がこれを止めるが、どちらもメモリにしかなく、プロセスをまたいでは効かない。黙った発言とリアクションで答えた発言の痕跡をデータベースに残すかは、会話の窓の判定（記録の無い発言を人の発言として扱う）にも関わるので、**要判断**である。
- **読み直しで断片をつながないこと**: 読み直しは組の最後の発言だけを通常の経路に渡すので、[reply-message-batching](../reply-message-batching/design.md) が通常の経路で行う断片の結合（判定の `new_message` をつないだ本文にし、窓に入らなかった断片を生成の入力につなぐ）を受けない。会話履歴が有効なら前の断片は判定の `recent_messages` と生成の窓に人の発言として入るが、無効なら判定にも生成にも届かない。停止の間に捨てたまとまりを読み直したとき、届いていれば通常の経路が判定したはずの本文と違う本文で判定し、答える。組の前の発言を reply-message-batching の結合に渡すかは**要判断**である。
- **期間の終わりが候補の収集に効いていない**: 期間の終わりを READY に置いたが、読み直しの流れは検索に `min_id` だけを渡し、履歴を `after` で読み、手順 3 でも期間より古い発言だけを除く。そのため READY の後の発言が同じ人の最後の発言に選ばれ、止まっていた間の発言を組から押し出しうる。検索には `max_id` を付け、Get Channel Messages は `before` と `after` を併用できないので集めた後に除く、という形で終わりを当てるかを決める（**要判断**）。
- **イベントだけが途絶えた間の最後の時刻**: 受け取れていた最後の時刻は、shard が `Ready` で heartbeat の ACK が返る間は書き続けるので、ACK が返るのに dispatch だけが届かない状態（[gateway-health-check](../gateway-health-check/design.md) も検出しない状態）では、実際に受け取れなくなった時刻を追い越す。その後に切断を検出して読み直しても、途絶の初めに投稿された自動応答チャンネルの発言は、書き込みの間隔などから決めた幅では期間に入らないことがある。この状態を受け入れるか、別の基準で最後の時刻を決めるかは**要判断**である。
- **遅れて使えるようになった guild**: `shardReady` の時点で `unavailableGuilds` に入っていた guild は、その回の読み直しで読まない。後で `guildCreate` で届いた guild を読み直すかは決めていない。読み直さなければ、その guild の止まっていた間の発言には答えない。
- **遅れた返答への驚き**: 1 時間前のメンションに急に返答が付くと、利用者は既に別の手段で解決しているかもしれない。上限の期間と件数で範囲を抑えるが、驚きそのものは残る。

## 参照

- [Discord の Gateway の文書（Resuming）](https://docs.discord.com/developers/events/gateway#resuming) — Resume したときだけ取りこぼしたイベントが送り直される
- [Discord の Message リソース（Get Channel Messages、Search Guild Messages）](https://docs.discord.com/developers/resources/message)
- [Discord の Rate Limits の文書](https://docs.discord.com/developers/topics/rate-limits)
- [Discord の Reference（Snowflakes）](https://docs.discord.com/developers/reference#snowflakes) — 発言の ID は作成時刻を含む
- [hermes-agent の Discord の取りこぼし回収（`recovery.py`）](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/plugins/platforms/discord/recovery.py) と、[その設定を読む `adapter.py`](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/plugins/platforms/discord/adapter.py) の `_run_missed_message_backfill` と `_should_backfill_discord_message` — 期間、`max_dispatches`、`max_attempts`、返信の参照で答えたかを見る判定
- [hermes-agent の Discord の利用者向けの文書（`missed_message_backfill`）](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/apps/docs/content/en/user-guide/messaging/discord.md)
