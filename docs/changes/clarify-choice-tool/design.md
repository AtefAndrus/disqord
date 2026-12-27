---
title: "選択肢のボタンで利用者に聞き返すツール"
status: investigating
priority: low
summary: "依頼が曖昧なとき、モデルが選択肢のボタンの付いた質問を出し、依頼した人が押すと、その選択を受けて次の返答を始める"
---

# 選択肢のボタンで利用者に聞き返すツール

## Why

依頼に答え方が何通りもあるとき、モデルは今、どれかを推測して答えるか、本文で聞き返す。
本文で聞き返すと、利用者は答えを打ち込んでメンションし直す必要がある。
本 change は、モデルが選択肢のボタンの付いた質問を出せるクライアントツールを足し、利用者がボタンを押すだけで次の返答が始まるようにする。

## 依存 / 関連 change

- 先行（実装済み）: 会話の窓（`src/services/conversationWindow.ts`）と返答の管理記録（`reply_records`、`src/db/schema.ts`）— 選択の後の返答は、窓から質問と選択を読み、記録で同じ選択に二度答えないようにする
- 連携: [回答の再生成](https://github.com/AtefAndrus/disqord/blob/52973bd98d9e8df5d9762608432224840ff2d0fc/docs/changes/conversation-regeneration/design.md) — ボタンを入口に生成を始める点と、ボタンを押せる人を決める点が重なる。再生成は、`messageCreate.ts` の応答の処理に、書き換えるページを渡す引数を足して生成を始める。カードを trigger とする返答は再生成の対象にしない（Decisions の「再生成との関係」）
- 連携: [生成中に同じ人が送った追加の発言の扱い](../busy-followup-handling/design.md) — 質問のカードは返答の確定の後に出すので、カードを押すのは返答が終わった後である。ただし、選択の後の返答の生成中に、同じ人が発言することはある

## Goals / Non-Goals

**Goals:**

- モデルが、質問と 2〜5 個の選択肢を `ask_with_choices`（名前は実装で決める）で渡すと、Bot が返答の後に、選択肢のボタンの付いた質問のカードを送る。
- 依頼した人がボタンを押すと、カードを「誰が何を選んだか」の表示に書き換え、その選択を今回の発言とする返答を始める。
- 質問と選択の内容は Discord のカードにだけ置き、DB に保存しない。Bot が起動し直しても、カードのボタンは押せる。
- 次の返答は、窓に入ったカードから質問と選択を読む。

**Non-Goals:**

- ボタンが押されるまで生成を待つこと。ツールはカードを出す準備をしたらすぐ結果を返し、その返答はそのまま終わる（理由は Decisions）。
- 選択肢に無い答えを入力欄（modal）で受けること。選択肢に無い答えは、利用者が普通に発言すればよい。カードにもそう書く。
- 複数の選択肢を選ぶこと、1 回の呼び出しで複数の質問をすること。
- 「解説する」で使うこと。「解説する」はクライアントツールを渡さない（`src/bot/events/explainCommand.ts`）。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| ボタンが押されるまで待つか | 待たない。ツールは質問を記録して `{"ok":true,"status":"question_posted"}` を返し、モデルはそこで返答を終える | 待つ間は生成が止まったまま停止ボタンが残り、ツールの上限時間（`timeoutMs`、`toolHandler.ts` が範囲に収める）と生成全体の上限を超える。待っている間に Bot が起動し直すと選択が失われる。hermes-agent の `clarify` は答えが返るまで待つ設計だが、それは端末のように 1 人が対話している場面を前提にしている |
| 状態の置き場所 | カードのメッセージ。ボタンの `customId` に依頼した人の ID と選択肢の番号と、カードの状態（選ばれる前、選ばれた後と選ばれた番号、期限切れ）を、ボタンの label に選択肢の文を、Text Display に質問の文を置く。DB には表を足さない | カードの投稿者は Bot 自身なので、ほかの人や Bot がこの形のメッセージを作っても、投稿者で区別できる。押された時の処理はカードだけで完結し、起動し直しても失われない。OpenClaw の Discord は、ボタンごとの記録（押せる人、一度だけ押せるか）を Bot の側に保存して `customId` で引くが、本 Bot は会話の本文を DB に持たない方針（[conversation-context](https://github.com/AtefAndrus/disqord/blob/5f1bfa49759e1d5ee74e97718d61adff81f2b601/docs/changes/conversation-context/design.md)）なので、それに合わせる |
| カードを送る時 | 返答を確定した後に、元の発言への返信として送る | ツールの実行中に送ると、カードが返答の本文のページより先に届くことがあり、返答が確定する前にボタンが押されうる。確定の前に押されると、その返答の記録はまだ `pending` で、次の返答の窓から外れる（`messageEligibility.ts` の `recordStatusReason`）。返答が停止やエラーで終わったときは送らない |
| 押せる人 | 元の発言をした人だけ。ほかの人には ephemeral で断る | 質問はその人の依頼の意図を聞くものである。選択の後の返答は押した人の API キー（`apiKeyService.resolveForMention`）で払うので、ほかの人が押すと、依頼していない人の費用で答えることにもなる。皆で選ぶ用途は `create_poll` が扱う |
| 二度押しの防止 | 選択の後の返答の記録を、カードの message ID を `triggerMsgId` として `createPending` で作り、作れた操作だけが進む | `reply_records` の主キーは `triggerMsgId` なので、同時に押されても記録を作れるのは一つだけである。Discord のメッセージの編集には先勝ちの検査が無いので、カードの表示だけでは防げない。記録を作った後にカードの書き換えが失敗したときや、書き換えの前にプロセスが終わったときは、記録を消すか取り戻して、カードを押し直せるようにする（Design の「選択を確定できなかった記録」） |
| 期限切れの押下と選択の確定の順序 | **要判断** | 期限切れの書き換え（Design の手順 2）は記録の取り合い（手順 5）を通らない。期限の直前に押された操作が手順 4 の確認を待っている間に、期限の後の押下がカードを期限切れの表示へ書き換えうる。Discord に届く編集の順が逆になると、選択の後の返答が始まっているのにカードは期限切れの表示で残り、後の窓は選択が無かったと読む。期限切れの書き換えも記録の取り合いに含めるか、期限切れの押下ではカードを書き換えず ephemeral で伝えるだけにするかを決める |
| 選択の会話上の時刻と順番 | **要判断** | 窓は今回の発言の message ID より前の発言を読む（`conversationWindow.ts` の `before = input.current.id`）。カードをそのまま今回の発言にすると、カードを送ってから押されるまでの発言は選択の後の返答に入らず、後の窓でも選択はカードの位置、つまり押された時より前に現れる。カードの位置で受け入れるか、押された時刻を基準に窓を組む方法を足すかを決める。後者は窓の起点を message ID 以外で与える仕組みが要る |
| 再生成との関係 | カードを trigger とする返答は、[回答の再生成](https://github.com/AtefAndrus/disqord/blob/52973bd98d9e8df5d9762608432224840ff2d0fc/docs/changes/conversation-regeneration/design.md) の対象にしない | 再生成は、trigger の発言を Discord から取り直して今回の発言とし、その発言の投稿者で認可する設計である。カードの投稿者は Bot なので、依頼した人は、`ManageMessages` を持たない限り認可を通れない。対象にするには、認可でカードの `customId` の依頼した人を使う分岐と、カードを今回の発言として組み直す分岐の両方を再生成に足すことになる。選択の後の返答に答え直してほしいときは、利用者が発言で依頼し直せる |
| 使える条件 | 会話履歴の設定が有効な guild で、クライアントツールを渡す応答だけ（`ctx.conversation` があり、`toolsAllowed` が false でない）。新しい設定は足さない | 選択の後の返答は、窓から質問と元の依頼を読む。窓は会話履歴が有効なときだけ組まれる（`messageCreate.ts` の `conversationWindow.build` は `settings.historyEnabled` のときだけ呼ばれる）。ツールは guild の状態を変えないので、Discord 操作の設定とは別にする |
| 押せる期限 | カードの送信から一定時間。値は **要判断**（会話の窓の時間の上限 `WINDOW_RAW_AGE_MS` に揃える案） | 窓は今の時刻から一定時間より前の発言を入れない（`conversationWindow.ts` の `WINDOW_RAW_AGE_MS`、縮小後は `WINDOW_SHRUNK_AGE_MS`）。期限を窓より長くすると、選択の後の返答に元の依頼が入らない。期限はカードの作成時刻（message ID）から求めるので、DB は要らない。期限を過ぎて押されたら、カードのボタンを無効にし、ephemeral で伝える |
| 選択肢の数と長さ | 2〜5 個、各 1〜80 文字。質問は短い上限（実装で決める）を `validate` で検査する | ボタンは 1 つの Action Row に 5 個まで、label は 80 文字までである（Discord の Components の文書）。1 行に収めれば、カードの組み立てが簡単になる |
| 1 回の返答で出せる質問 | 1 つ | 質問を重ねると、どれから押すかで次の返答が変わる。`propose_cron_job` も 1 回の返答で 1 枚に限る（`src/services/cronToolContext.ts` の `CronToolSession`） |

## Design

### 現在の動作

クライアントツールは `IClientTool`（`src/llm/tools/registry.ts`）を実装し、`src/index.ts` で `toolRegistry.register()` する。
応答ごとに変わる文脈は `IToolContext` で渡し、たとえば `propose_cron_job` は `ctx.cron`（`CronToolSession`）を使う。

`CronToolSession.propose()` は、ツールの実行中に確認のカードを `trigger.reply()` で送り、`{"ok":true,"status":"awaiting_approval"}` を返す。
カードの状態（提案の内容）は DB に保存し、ボタンの `customId`（`cron:proposal:<decision>:<proposalId>`、`src/utils/cronPanel.ts`）はその ID を指す。

ボタンは `src/bot/events/interactionCreate.ts` が `customId` の接頭辞で振り分ける。
`connect:`、`cfg:`、`cron:` などを先に調べ、どれにも当たらないボタンは `handleButtonInteraction` が停止ボタン（`stop_response_<発言 ID>`）などを扱う。

返答の生成は `messageCreate` のイベントだけが始める。
`createMessageCreateHandler`（`src/bot/events/messageCreate.ts`）は、人の発言を今回の発言（trigger）として、応答の判定、記録の作成（`createPending`）、窓の組み立て、生成、描画をまとめて行う。
「解説する」は interaction から生成を始めるが、ephemeral の返信に答え、窓を背景の文として渡す別の流れである。

Bot 自身の発言のうち、窓に入るのは返答のページ（記録のあるもの）と、`create_poll` の投票だけである。
投票は、それが答えた発言が窓に入るときだけ入る（`messageEligibility.ts` の `bot-poll`）。
それ以外の Bot の発言は `record-missing` で外れるので、`propose_cron_job` のカードも今は窓に入らない。

### 質問の流れ

1. モデルが `ask_with_choices` を `question` と `choices` で呼ぶ。
2. ツールは応答ごとの文脈（`CronToolSession` に倣った `ClarifySession`）に質問を記録し、すぐ結果を返す。2 回目の呼び出しは `limit_reached` で断る。
3. モデルは返答の本文を書いて終える。ツールの説明で、選択肢を本文に繰り返さないよう求める。
4. `messageCreate` は返答を確定した後、`ClarifySession` に質問があれば、カードを元の発言への返信として送る。返答が停止、エラー、反応だけの返答で終わったときは送らない。

カードは Components V2 の Container で、次を並べる。

- 質問の Text Display
- 選択肢のボタンの Action Row。`customId` は `clarify:<依頼した人の ID>:<番号>` で、label が選択肢の文である
- 「-# ほかの答えは、発言で返してください」の Text Display

### 押された時の流れ

`interactionCreate.ts` に `clarify:` の接頭辞の振り分けを足す。

1. `customId` から依頼した人の ID を読み、押した人と違えば ephemeral で断る。
2. カードの作成時刻から期限を調べる。過ぎていれば（この書き換えと選択の確定の順序は Decisions の「期限切れの押下と選択の確定の順序」で決める）、初回の応答そのものとして `interaction.update()`（応答の種類 `UPDATE_MESSAGE`）でカードを期限切れの表示に書き換え、その後に ephemeral の followUp で伝える。書き換えを初回の応答とは別に先に行うと、編集の待ちで 3 秒の制限を過ぎ、案内を返せなくなる。期限切れの表示では、すべてのボタンを無効にし、`customId` を `clarify:expired:<ボタンの番号>` にする。
3. 期限の内なら、3 秒以内に `deferUpdate()` で応答する（Discord の interaction の文書が、期限切れの分岐も含めて初回の応答に求める時間）。1 と 2 の判断は Discord への書き込みを含まないので、この前に済む。
4. 会話履歴の設定、チャンネルの応答の設定、押した人の API キーと権限を、生成を始める時点の値で調べ直す。どれかが欠ければ、ephemeral の followUp で理由を伝える。
5. カードの message ID で記録を `createPending` する。作れなかったときは、次の「選択を確定できなかった記録」の規則で取り戻せる場合だけ進み、それ以外は既に選ばれたとして断る。
6. カードを書き換える。すべてのボタンを無効にし、各ボタンの `customId` を `clarify:chosen:<依頼した人の ID>:<選ばれた番号>:<ボタンの番号>` にし、選ばれたボタンだけ色を変え、「-# <@押した人> が「<選択肢>」を選びました」の Text Display を足す。メンションは `allowedMentions` で通知しない。書き換えに失敗したら、5 で作った記録を `deletePendingWithoutPages` で消し、もう一度押すよう ephemeral の followUp で伝える。
7. カードを今回の発言として、押した人を発言者とする返答を生成する。カードを送ってから押されるまでの発言を窓に入れるかは、Decisions の「選択の会話上の時刻と順番」で決める。返答のページはカードへの返信として送る。生成は shutdown の待ち合わせ（`src/utils/inFlight.ts` の tracker）に登録する。

7 は `messageCreate.ts` の流れを、Discord の `Message` を受ける形から、今回の発言（raw のメッセージ）と発言者を受ける形に切り出して使う。
応答の判定（自動応答の返答判定と反応判定）は通さない。
ボタンを押すことは、メンションと同じく明示の依頼だからである。

### 選択を確定できなかった記録

5 で記録を作った後、6 の書き換えが終わる前にプロセスが終わると、カードのボタンは押せるまま、記録だけが残る。
起動の時に `markPendingFailed`（`src/db/repositories/replyRecord.ts`）がこの記録を `failed` にするが、行は消さないので、次の押下の `createPending` は失敗する。
この記録で押下を断り続けると、押せるカードが残っているのに返答を始められない。

そこで、`createPending` が失敗したとき、次の 3 つがすべて成り立てば、その記録を `failed` から `pending` へ 1 つの transaction で戻して 5 から先へ進む。

- 記録の状態が `failed` である。
- 記録に返答のページが無い。
- 押されたカード（interaction の `message`）のボタンの `customId` が、選ばれる前の形（`clarify:<依頼した人の ID>:<番号>`）のままである。前の押下の選択は確定していない。

戻せるのは 1 つの操作だけなので、同時の押下が両方進むことは無い。
この CAS は `src/db/repositories/replyRecord.ts` に足す。
[回答の再生成](https://github.com/AtefAndrus/disqord/blob/52973bd98d9e8df5d9762608432224840ff2d0fc/docs/changes/conversation-regeneration/design.md) の `reopenLatest` も記録を `pending` へ戻す CAS だが、チャンネルの最後の返答であることを条件にし、ページの無い記録は対象にしないので、そのままでは使えない。

6 の書き換えが終わった後、返答のページを送る前にプロセスが終わった場合は、カードは選ばれた表示になり、記録は起動の時に `failed` になる。
この選択には答えないまま残る。
ボタンは無効なので押し直せず、利用者は発言で依頼し直す。
人の発言への生成の途中でプロセスが終わった場合と同じ扱いである。

### 窓での読み方

`messageEligibility.ts` に、Bot 自身の発言で `clarify:` のボタンを持つものを扱う分岐を足す。

- 選ばれる前のカードは、`bot-poll` と同じく、カードが答えた発言が窓に入るときだけ Bot の発言として入る。質問と選択肢を本文にする。利用者がボタンを押さずに発言で答えたとき、モデルはこれで何を聞いたかが分かる。
- 選ばれた後のカードは、押した人の発言として入る。本文は「質問「<質問>」に「<選択肢>」を選んだ」の形にする。選ばれたことと選ばれた番号は、ボタンの `customId` が `clarify:chosen:` の形であることと、そこに入れた番号で判断する。押せるのは依頼した人だけなので、押した人は `customId` の依頼した人である。ボタンの色と表示の文は読まない。カードを今回の発言とした返答の記録は、人の発言の記録と同じ規則で検査する。
- 期限切れのカード（`clarify:expired:` の形）は、選ばれる前のカードと同じ規則で、Bot の発言として入る。選択は無かったので、押した人の発言にはしない。

`src/utils/discordMessageNormalizer.ts` に、カードを窓の本文にする関数を `normalizeBotPoll` に並べて足す。

### 変更対象ファイル

- 新規: `src/llm/tools/askWithChoices.ts` — ツールの定義と引数の検査
- 新規: `src/services/clarifySession.ts` — 応答ごとの質問の記録
- 新規: `src/utils/clarifyCard.ts` — カードの組み立てと `customId` の生成と解析
- 新規: `src/bot/events/clarifyChoice.ts` — 押された時の処理
- 修正: `src/llm/tools/registry.ts` — `IToolContext` に `clarify` を足す
- 修正: `src/index.ts` — ツールの登録と、押された時の処理への依存の受け渡し
- 修正: `src/bot/events/messageCreate.ts` — 生成の流れの切り出し、確定の後のカードの送信
- 修正: `src/bot/events/interactionCreate.ts` — `clarify:` の振り分け
- 修正: `src/services/messageEligibility.ts`、`src/utils/discordMessageNormalizer.ts`、`src/services/conversationWindow.ts` — カードを窓に入れる規則と本文
- 修正: `scripts/preview/fixtures.ts` — 選ばれる前と後のカード
- 修正: `scripts/e2e/scenarios.ts` と `docs/e2e.md` — `clarify` のシナリオ
- 修正: `tests/unit/` — 上の各ファイルのテスト。二度押し、期限、ほかの人の押下、起動し直した後の押下（DB に質問が無くても処理できること）を含める

## Tasks

- [ ] 押せる期限、期限切れの押下と選択の確定の順序、選択の会話上の時刻と順番を決め、`status` を `planned` にする
- [ ] ツール、`ClarifySession`、カードの組み立てを実装し、テストする
- [ ] 返答の確定の後にカードを送る処理を実装する
- [ ] `messageCreate.ts` の生成の流れを切り出し、押された時の処理から使う（[回答の再生成](https://github.com/AtefAndrus/disqord/blob/52973bd98d9e8df5d9762608432224840ff2d0fc/docs/changes/conversation-regeneration/design.md) が `onMessageCreate` に足した引数の形も検討する）
- [ ] 選択を確定できなかった記録を取り戻す CAS を実装し、書き換えの失敗と、書き換えの前の終了の後に押し直せることをテストする
- [ ] [回答の再生成](https://github.com/AtefAndrus/disqord/blob/52973bd98d9e8df5d9762608432224840ff2d0fc/docs/changes/conversation-regeneration/design.md) の design に、カードを trigger とする返答を対象にしない（ボタンを付けない）ことを書き足し、ボタンを付けない条件をコードにも足す
- [ ] 窓の規則と本文を実装し、テストする
- [ ] プレビューを足す
- [ ] e2e の `clarify` のシナリオを足す（実行は名前を指定したときだけ。会話履歴を有効にし、曖昧な依頼に対して、元の発言への返信としてボタンの付いたカードが届くことを確認する。ボタンは Bot から押せないので、押した後は検査しない）。カードの送信を変える PR は、このシナリオと、窓の規則を変えるときは `docs/e2e.md` の履歴のシナリオを実行する
- [ ] 手動確認: カードのボタンを押し、カードが選択の表示に変わり、選択を受けた返答が届くこと、ほかの人が押すと断られること、二度押しても返答が 1 つであることを確認する
- [ ] `docs/changes/clarify-choice-tool/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **押せる期限**: 窓の時間の上限に揃えると、窓が縮小されている（`WINDOW_SHRUNK_AGE_MS`）チャンネルでは、期限の内でも元の依頼が窓から外れうる。短い方に揃えるか、選択の後の返答では元の依頼を窓の外からでも読むかを決める。
- **本文が空の返答**: ツールを呼んだ後の最後のターンが本文の無い `stop` で終わると、`runToolLoop()` は今 `ToolProtocolError`（「The model returned an empty response」、`src/llm/toolLoop.ts` の `finishReason === "stop"` の分岐）でエラーにする。エラーで終わった返答ではカードを送らないので、モデルが質問を出して本文を書かずに終えると、質問は利用者に届かない。この場合をエラーのままにしてツールの説明で一行の前置きを求めるか、質問が記録されていれば空の本文を許すかを、実際の出力を見て決める。
- **選択の確定の後の失敗と、遅れて処理された押下**: 先の押下がカードを選ばれた表示へ書き換えた後、返答の最初のページの送信に失敗すると、生成の流れは記録を `failed`、ページ数 0 で確定する（`messageCreate.ts` の失敗時の `finalize`）。書き換えの前に届いて手順 4 で待っていた別の押下は、`interaction.message` に選ばれる前のカードを持ちうるので、「選択を確定できなかった記録」の 3 つの条件を満たし、別の選択で記録を取り戻して進みうる。期限切れの書き換えが無くても起きる。条件の確認に、押下の時点のカードではなく Discord から取り直したカードを使うかなどを、実装の前に決める。
- **モデルが使いすぎること**: 答えられる依頼でも聞き返すモデルがあると、往復が増える。ツールの説明で、答え方が本当に分かれるときだけ使うよう求めるが、どの程度守られるかは測っていない。ツール選択の評価は [eval-hillclimbing](../eval-hillclimbing/design.md) が扱う。
- **カードを今回の発言とする返答の記録**: 返答の記録の検査（`messageEligibility.ts` の `checkReplyWithCache` など）は、記録の trigger が人の発言であることを前提にしている箇所がありうる。Bot が投稿したカードを trigger とする記録で、窓の規則がどう働くかは、実装で確認する。

## 参照

- [Discord の Components の文書（Action Row、Button）](https://docs.discord.com/developers/components/reference.md)
- [Discord の Interactions の文書（初回の応答の時間、`DEFERRED_UPDATE_MESSAGE`）](https://docs.discord.com/developers/interactions/receiving-and-responding.md)
- [hermes-agent の `tools/clarify_tool.py`](https://github.com/NousResearch/hermes-agent/blob/main/tools/clarify_tool.py)
- [OpenClaw の `extensions/discord/src/monitor/agent-components.ts`](https://github.com/openclaw/openclaw/blob/main/extensions/discord/src/monitor/agent-components.ts)
