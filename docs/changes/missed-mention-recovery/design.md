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
- 連携: [conversation-regeneration](../conversation-regeneration/design.md) — 再起動で止まった返答（`stopped`）を答え直す手段は再生成であり、本 change は答え直さない

## Goals / Non-Goals

**Goals:**

- Bot が止まっていた間と、Gateway のセッションを作り直す間に届いた、Bot へのメンションに答える
- 自動応答チャンネルでは、その間の発言を通常と同じ返答判定にかけ、返答すると決まったものに答える
- 1 つの発言に 2 回答えない。通常の経路と読み直しが重なる場合、同じデータベースを使う 2 つのプロセスが重なる場合、起動を繰り返す場合のどれでも防ぐ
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
| 読み直しを始める契機 | 最初の `ClientReady` と、2 回目以降の `shardReady`。`shardResume` では読まない | discord.js は READY を受け取るたび、つまりセッションを作るたびに `shardReady` を出す（`node_modules/discord.js/src/client/websocket/WebSocketManager.js`）。作り直したセッションには取りこぼしが送り直されない。`shardResume` は送り直しが終わった合図なので、読み直す発言が無い |
| 読み直す期間の始まり | プロセスが発言を受け取れていた最後の時刻を `bot_state` に定期的に書き、それを始まりにする。終了処理の始まりにも書く。セッションの作り直しでは、同じ時刻をメモリから使う | 自動応答チャンネルでは、返答判定が黙ると決めた発言の記録を消す（`messageCreate.ts` の `deletePendingWithoutPages`）。黙った発言を覚える `ReplyGateService` の `silenced` はメモリにしかなく、再起動で消える。そのため、記録の無い発言が黙った発言なのか受け取っていない発言なのかを、記録からは区別できない。受け取れていた最後の時刻より後の発言なら、どのプロセスも判定していない |
| 読み直す期間の終わり | READY を受け取った時刻 | `messageCreate` のリスナーはログインより前に登録される（`src/index.ts`）ので、READY の後に届いた発言は通常の経路が扱う。両方が同じ発言を扱っても、下の記録の取り合いで片方だけが答える |
| 期間の上限 | メンションと自動応答で別の上限を置く（**要判断**。案: メンションは 1 時間、自動応答は 10 分） | 遅れた返答の価値は時間とともに下がり、自動応答はメンションほど返答を求められていない。1 時間は、会話の窓が遡る長さ（`WINDOW_RAW_AGE_MS`、`src/services/conversationWindow.ts`）と、返答判定が判定した発言を覚える長さ（`REMEMBER_MS`、`src/services/replyGateService.ts`）に揃う。hermes-agent の既定は 6 時間（`window_seconds` の既定値 21600） |
| 始まりの時刻が無い起動 | メンションだけを上限の期間で読み、自動応答チャンネルは読まない | 本 change を入れる前のバージョンから入れ替えた最初の起動が当たる。始まりが分からないまま自動応答チャンネルを読むと、前のプロセスが黙ると決めた発言を判定し直す |
| メンションを探す方法 | guild ごとに Search Guild Messages を、`mentions`（Bot のユーザー ID）、`mentions_role_id`（Bot のロール）、`min_id`、`include_nsfw=true` で呼ぶ | 許可チャンネルが設定されていない（`allowedChannels` が null の）guild では、どのチャンネルのメンションにも答える（`src/utils/autoReplyChannel.ts` の `getChannelResponseMode`）。チャンネルごとに履歴を読むと、guild のチャンネルの数だけ REST を呼ぶ。検索なら guild ごとに 1 回から始められる（1 回 25 件まで）。通常の経路はロールへのメンションにも答える（`message.mentions.has` に `ignoreRoles` を付けていない）ので、ロールでも探す。検索は既定で年齢制限のあるチャンネルを除く（`include_nsfw` の既定は false） |
| 自動応答チャンネルの発言を探す方法 | 自動応答チャンネルと、それを親に持つ進行中のスレッドを、Get Channel Messages の `after` で読む。スレッドは guild の進行中のスレッドの一覧から、`last_message_id` が期間内のものだけを読む | 検索は、長く読まれていない発言では件数より少なく返すことがあり、件数で続きを判断しないよう文書に書かれている（Search Guild Messages）。メンションの無い発言を漏れなく集める用途には、チャンネルの履歴を使う。自動応答チャンネルの数は設定で決まる |
| 答えない発言 | 返答の記録がある発言（下の `failed` の 1 種類を除く）、Bot 自身がリアクションを付けた発言、Bot の返信（`message_reference` がその発言を指す Bot の発言）がある発言 | 記録は返答を始めたときに作られ（`createPending`）、判定で黙ると決めたときは消される。残った記録は、何かを表示したか、表示する前にプロセスが終わったもの（次の行）である。リアクションだけで答えた発言は記録を消す（`messageCreate.ts` の `answeredWithReaction` の周辺）。記録を作る前に返信で断る経路（OpenRouter の接続を求める案内、添付のエラー）も記録を残さない。この 2 つは Discord 側の痕跡で見分ける |
| `failed` の記録の扱い | `page_count` が NULL で、ページの行が 1 件も無い `failed` だけを、まだ答えていない発言とみなす。ほかの `failed` には答えない | 生成のエラーは送ったページの数を入れて `failed` で確定し（`finalize(..., "failed", renderedPageCount)`）、エラーの返信も送る。リアクションだけの経路が `failed` にするときは 0 を入れる。`page_count` が NULL のまま `failed` になるのは起動時の `markPendingFailed` だけで、前のプロセスが記録を作ってから 1 ページも送らずに終わったことを表す。終了処理の間に初期ページを送らずに戻る経路（`messageCreate.ts` の `chatService.isClosing` の確認）がこの記録を残す |
| 二重の返答を防ぐ仕組み | 記録の無い発言は通常の経路と同じ `createPending`（`INSERT OR IGNORE`）で取る。上の `failed` は、`failed` から `pending` への CAS で取り直す | 同じデータベースを使うかぎり、通常の経路と読み直しのどちらが先に取っても、もう一方は記録を見て手を引く（`messageCreate.ts` の `findByTrigger` の確認） |
| 同じ発言を読み直す回数 | 読み直しで扱う発言は 1 回だけにする。読み直しで作った記録と取り直した記録に目印を付け、目印のある記録は次の起動で取り直さない | 読み直した発言の処理中にプロセスが落ちると、次の起動の `markPendingFailed` がまた `page_count` NULL の `failed` を残す。目印が無ければ、起動のたびに同じ発言を処理して落ち続けうる。hermes-agent の `max_attempts`（既定 3）と同じ目的で、遅れた返答の価値は低いので 1 回にする |
| 1 回の読み直しで答える件数 | 上限を置き、超えた分には答えずログに件数を残す（**要判断**。案: guild ごとに 5 件） | 1 件ごとに有料の生成がかかり、自動応答では判定もかかる。hermes-agent の `max_dispatches`（既定 10）にあたる |
| 同じ人の複数の発言 | チャンネルと発言者の組ごとに、最後の発言だけに答える | 前の発言は記録の無い人の発言として会話の窓に入るので、最後の発言への返答でまとめて扱える。「起きてる？」の後に送った本題に 2 回答えずに済む |
| 答える順序と同時実行 | 古い発言から 1 件ずつ、通常の経路と同じ処理（`createMessageCreateHandler` の関数）で答える。処理は `createInFlightTracker` に登録する | 同じチャンネルの返答が発言の順に並ぶ。REST と生成の同時実行を通常の経路より増やさない。登録すれば、終了処理が通常の返答と同じく完了を待つ |
| 会話の窓 | `detached: true` で組む | 窓の縮小は現在時刻を基準に古い発言を落とす（`conversationWindow.ts` の `shrinkToLimits` と `WINDOW_SHRUNK_AGE_MS`）ので、遅れて組むと窓が縮み、空にもなる。`detached` は発言が投稿された時点の会話を読み、チャンネルに保持した窓も変えない（`BuildConversationWindowInput` の注釈）。「解説する」が同じ理由で使っている（`src/bot/events/explainCommand.ts`） |
| 遅れの伝え方 | 最初のページを発言への返信（`allowedMentions` の `repliedUser: false`）にし、フッターの注記（`FinalMetadata.note`）に「Bot の停止中に届いた発言への返答」と書く。モデルには、発言の日時と、遅れて答えていることを system 指示で伝える | 通常のページは返信ではなく `channel.send` で送る（`messageCreate.ts`）。間に別の発言が挟まった後では、返信でないと何への返答か分からない。注記は Web 検索の失敗の案内と同じ場所に出る。日時の system 指示は現在の時刻を書く（`chatService.ts` の `buildDateTimeSystemMessage(new Date(), ...)`）ので、発言の日時を足さないと「今日」「さっき」の解釈がずれる |
| 起動後の読み直しを始める時期 | READY から一定時間待って始める（案: 30 秒）。セッションの作り直しでは待たない | 入れ替えのとき、前のプロセスが終了処理の最中だと、その生成はまだページを送りうる。前のプロセスは SIGTERM から `CHAT_SHUTDOWN_TIMEOUT_MS`（8 秒）で抜ける（`src/index.ts`）。待たずに `failed` を取り直すと、前のプロセスの後のページがその記録に入り、2 つの返答が 1 つの記録に混ざる（下の「2 つのプロセスが重なるとき」） |
| 機能の切り替え | 運営者が環境変数で有効にする（**要判断**。guild ごとの設定にするか） | 有効にすると、止まっていた間のメンションに、利用者の API キーで遅れて生成する。guild ごとの設定にするなら、設定パネルと `guild_settings` の列が要る。[settings-hierarchy](../settings-hierarchy/design.md) が guild の設定の置き場所を扱う |

## Design

### 変更対象ファイル

- 新規: `src/services/missedMessageRecovery.ts` — 期間の決定、候補の収集、答えない発言の除外、件数の上限、順序の決定
- 修正: `src/index.ts` — 受け取れていた最後の時刻の定期的な書き込みと終了処理での書き込み、`ClientReady` と `shardReady` からの読み直しの開始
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

プロセスは、Gateway に接続している間、一定の間隔（案: 30 秒）で現在時刻を `bot_state` に書く。
終了処理の始まり（`shuttingDown` を立てたとき）にも書く。
読み直しの期間は、この時刻から少し前（書き込みの間隔と処理の遅れの分）を始まりにする。
始まりを早めにずらすので、異常終了の直前に通常の経路が判定した発言も期間に入るが、それらには記録があるか、記録が消えていれば、黙った発言をもう一度判定するだけである。

接続中かどうかを `client.isReady()` で判断できるかは、セッションの作り直しの間に `false` になるかを確認していないので**未確認**である。
`false` にならなければ、`client.ws.status` かシャードの状態で判断する。

### 読み直しの流れ

1. 期間（始まりと終わり）を決め、始まりの時刻を snowflake にする（discord.js の `SnowflakeUtil`）。
2. 参加中の guild を順に回る。guild ごとに、メンションを検索で集め、自動応答チャンネルとそのスレッドの発言を履歴で集める。Bot の返信で答えた発言を見分けるため、同じ期間の Bot 自身の発言も検索（`author_id`）で集め、その `message_reference` が指す発言を集める。検索が HTTP 202（索引の準備中）を返したら、`retry_after` 秒待って 1 回だけ再試行し、それでも 202 ならその guild のメンションを諦めてログに残す。
3. 候補から、Bot と Webhook の発言（e2e の試験用 bot を除く）、答えない発言（Decisions の表）、上限の期間より古い発言を除く。Bot のリアクションは検索の結果に含まれない（Search Guild Messages は `reactions` を返さない）ので、記録の無いメンションは個別に取得して `reactions` の `me` を見る。
4. チャンネルと発言者の組ごとに最後の発言を残し、古い順に並べ、guild ごとの上限で切る。
5. 1 件ずつ、通常の経路の処理に「読み直した発言」として渡す。記録の取り合いに負けた発言は、通常の経路が先に扱ったものとして飛ばす。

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
その後に前のプロセスが送ったページは、`appendPage` が記録の確定を見て、送ったそばから消される（`messageCreate.ts` の `botMessageCreated` と `createDeleteOwnMessage`）。
これは本 change より前からの動作である。

読み直しが `failed` を `pending` へ取り直すと、前のプロセスの `appendPage` が再び通り、前のプロセスの返答と読み直しの返答が 1 つの記録に混ざる。
起動後の読み直しを前のプロセスの終了処理より後に始めるのは、これを避けるためである。
前のプロセスが SIGTERM を受けずに動き続ける重なり方では、この待ち時間では防げない（下の Open Questions）。

## Tasks

- [ ] 「要判断」の 3 行（期間の上限、件数の上限、機能の切り替え）を決め、Open Questions の検索の遅れを測ってから `status` を `planned` にする
- [ ] 受け取れていた最後の時刻の書き込みと読み出しを実装し、テストする
- [ ] 読み直しの目印の列、`failed` の取り直し、読み直しで作る記録を実装し、テストする
- [ ] 候補の収集と除外、件数の上限、順序の決定を実装し、REST をモックしてテストする
- [ ] 読み直した発言の処理（`detached` の窓、返信の最初のページ、注記、system 指示）を実装し、テストする
- [ ] bot を起動する前に試験用 bot がメンションを投稿し、起動後に注記付きの返答が届くことを確認する e2e シナリオを足す。今の e2e はシナリオより先に bot を起動する（`scripts/e2e/index.ts`）ので、`shutdown` と同じく単独で走る特別な扱いが要る。`AGENTS.md` の End-to-end 節に説明を足す
- [ ] 足したシナリオと、通常の経路を変えるので `chat` を実行する
- [ ] 手動確認: 自動応答チャンネルで、止まっていた間に人が投稿した発言（メンション無し）が、起動後に判定を通って返答されること。試験用 bot の発言は、メンションしないと答えない（`messageCreate.ts` の `isE2eTester` の確認）ので、e2e では確認できない
- [ ] `docs/changes/missed-mention-recovery/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **検索の索引の遅れ**: 停止の直前に投稿されたメンションが、起動直後の Search Guild Messages の結果に入るかは確認していない（**未確認**）。索引に入るまでの時間が長ければ、検索では取りこぼす。測って遅れが大きければ、許可チャンネルが設定された guild ではそのチャンネルの履歴を読み、検索は許可チャンネルが無い guild だけに使う。
- **返信の通知の扱い**: 検索の `mentions` に、Bot の発言への返信で相手を通知する設定のもの（返信の ping）が含まれるかは**未確認**である。通常の経路は、返信の ping も `message.mentions.has` でメンションとして扱う（**未確認**: discord.js が返信先の発言者を `mentions.users` に入れるのは、Discord が `mentions` に入れたときに限られるかどうか）。
- **SIGTERM を受けない重なり**: 前のプロセスが動き続けたまま新しいプロセスが起動すると、起動を待っても前のプロセスの生成と混ざりうる。今の通常の経路でも、新しいプロセスの `markPendingFailed` が前のプロセスの生成中の返答を消すので、この重なり方は本 change と関係なく避けるべき運用である。
- **遅れた返答への驚き**: 1 時間前のメンションに急に返答が付くと、利用者は既に別の手段で解決しているかもしれない。上限の期間と件数で範囲を抑えるが、驚きそのものは残る。

## 参照

- [Discord の Gateway の文書（Resuming）](https://docs.discord.com/developers/events/gateway#resuming) — Resume したときだけ取りこぼしたイベントが送り直される
- [Discord の Message リソース（Get Channel Messages、Search Guild Messages）](https://docs.discord.com/developers/resources/message)
- [Discord の Rate Limits の文書](https://docs.discord.com/developers/topics/rate-limits)
- [hermes-agent の Discord の取りこぼし回収（`recovery.py`）](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/plugins/platforms/discord/recovery.py) と、[その設定を読む `adapter.py`](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/plugins/platforms/discord/adapter.py) の `_run_missed_message_backfill` と `_should_backfill_discord_message` — 期間、`max_dispatches`、`max_attempts`、返信の参照で答えたかを見る判定
- [hermes-agent の Discord の利用者向けの文書（`missed_message_backfill`）](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/apps/docs/content/en/user-guide/messaging/discord.md)
