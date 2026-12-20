---
title: "同じ人の続けての発言をまとめて判定する"
status: investigating
priority: medium
summary: "自動応答チャンネルで、同じ人が続けて送った発言を少し待ってから最後の発言を起点にまとめて判定し、本文の無いメンションでは次の発言を待って答える"
---

# 同じ人の続けての発言をまとめて判定する

## Why

Discord では、1 つの用件を「ちょっと聞きたいんだけど」「Python で CSV を読むには？」のように数回に分けて送る人がいる。
自動応答チャンネルでは、メンションの無い発言が届くたびに、すぐに返答判定にかける（`src/bot/events/messageCreate.ts`）。
1 つ目の断片は本題が届く前に判定されるので、断片に「何でも聞いてください」と返したり、黙ると決めて本題の判定に頼ったりする。
本題も判定を通れば、同じ用件に返答が 2 つ並ぶ。

メンションでも同じ形の問題がある。
`@Bot` だけを送ってから本題を書く人に、Bot は「メッセージを入力してください。」と返し（`messageCreate.ts` の `prepareInput`）、メンションだけで答えるチャンネルでは、メンションの無い本題を無視する（`responseMode === "mention-only"` の確認）。

本 change は、同じ人の続けての発言を少し待ち、最後の発言を起点にまとめて判定し、答える。

## 依存 / 関連 change

- 連携: [reply-gate-retuning](../reply-gate-retuning/design.md) — 返答判定の問いを直す change である。本 change は判定に渡す状態の形（新しい発言の本文）を変えるので、両方を同時に入れると、どちらの変更で判定が変わったか分からなくなる。測定の順序をそろえる
- 連携: [eval-hillclimbing](../eval-hillclimbing/design.md) — 判定の評価を train と test に分け、1 回に 1 変更を測る手順である。本 change の状態の形の変更は、その手順の 1 変更として測る
- 連携: [busy-followup-handling](../busy-followup-handling/design.md) — 返答の生成が始まった後に同じ人が送った発言の扱い。本 change は生成が始まる前の待ちの間を受け持ち、待ちが終わった後の発言はそちらが受け持つ
- 連携: [missed-mention-recovery](../missed-mention-recovery/design.md) — 止まっていた間の同じ人の複数の発言に、最後の発言だけで答える規則を共有する。待ちの間に終了処理が始まった発言は、記録を作る前なので、起動後の読み直しの対象になる

## Goals / Non-Goals

**Goals:**

- 自動応答チャンネルで、同じ人が続けて送った発言を、最後の発言を起点に 1 回だけ判定し、返答するなら 1 回だけ答える
- 判定が、断片をつないだ発言の全体を読む
- 本文の無いメンションの後に同じ人が送った発言に、メンションへの返答として答える

**Non-Goals:**

- 本文のあるメンションを待たせること。理由は Decisions の表
- 返答の生成が始まった後に届いた発言をまとめること（busy-followup-handling が扱う）
- 別の人の発言をまとめること。人どうしの会話の判定は返答判定の問いが受け持つ

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| まとめる対象 | 自動応答チャンネルのメンションの無い発言と、本文の無いメンション | 前者は判定を通すか（`replyGateEnabled`）にかかわらず対象にする。判定の無い自動応答チャンネルでは、届いた発言のすべてに答える（`messageCreate.ts` の `gated` が false の経路）ので、断片ごとに返答が並ぶ問題はこちらのほうが大きい |
| 本文のあるメンション | 待たない | 呼ばれた返答はすぐに「生成中...」のページを出して始めたい。本文のあるメンションはそれだけで用件になることが多く、待つと全員の返答が待ち時間の分だけ遅れる。メンションの後に足された発言は、生成中の追加として busy-followup-handling が扱う |
| まとまりの単位 | 同じチャンネル（スレッドはそれぞれ別のチャンネル）の、同じ発言者 | 人ごとに用件が違い、別の人の発言を混ぜると判定の対象がぼやける |
| 待ち方 | まとまりの最後の発言から一定時間（案: 2 秒）同じ人の新しい発言が無ければ確定する。同じ人がそのチャンネルで入力を始めた合図（TYPING_START）が届いたら、待ちを延ばす（上限 案: 15 秒）（**要判断**） | 人が 2 つ目の発言を打つには数秒かかり、hermes-agent の既定（0.6 秒、分割の境目に近い長さの発言の後は 2 秒）は、クライアントが長文を自動で分けたときのような機械の速さの断片に合わせた値である。入力中の合図を使えば、打っている人だけを長く待ち、打っていない人の発言は短い待ちで判定できる。合図を受け取るには Gateway の intent に `GuildMessageTyping` を足す（今は `Guilds`、`GuildMessages`、`MessageContent` だけ、`src/bot/client.ts`）。この intent は特権 intent ではない（Discord の Gateway の文書の Gateway Intents） |
| 起点の発言 | まとまりの最後の発言 | 返答の記録、停止ボタン、`reply_pages` は 1 つの発言に結び付く（`reply_records` の主キーは発言の ID）。最後の発言を起点にすれば、会話の窓は起点より前の発言を読む（`conversationWindow.ts` の `rebuild` と `extend`）ので、前の断片は窓に入る |
| 前の断片の記録 | 作らない。同じイベントがもう一度届いたときのために、断片の ID を一定時間（`REMEMBER_MS` と同じ 1 時間）メモリに覚える | 記録の無い発言は人の発言として窓に入る（`messageEligibility.ts`）ので、後の会話でも断片は用件の一部として読める。覚えておかないと、遅れて届いた同じイベントが新しいまとまりとして答えられる。リアクションだけの返答の `answeredWithReaction` と同じ理由である |
| 判定に渡す状態 | `new_message` を断片と最後の発言を改行でつないだ本文にし、断片を `recent_messages` から除く | 判定の問いは `new_message` に返答するかを問う（`replyGateService.ts` の `buildReplyGateQuestion`）。最後の発言だけを `new_message` にすると、「Python で CSV を読むには？」の前の「ちょっと聞きたいんだけど」は人の会話の一部として読まれ、問いの基準（人どうしの会話か、Bot に向けた発言か）の判断材料から外れる。つないだ本文も、1 発言あたりの 400 字の切り詰め（`formatMessage`）の対象になる |
| 返答の生成に渡す形 | 会話の窓では断片を別々の発言のまま残し、`[current]` は最後の発言にする | 窓の断片には発言番号が付き、モデルが返答で `[m<N>]` として指せる（`chatService.ts` の `buildConversationSafetyMessage`）。つないで `[current]` に入れると、窓と `[current]` に同じ文が 2 回入る |
| 会話履歴が無効の guild | 断片の本文を最後の発言の本文の前に改行でつないで、判定と生成の両方に渡す。添付は最後の発言のものだけを渡す（**要判断**） | 履歴が無効だと窓を組まない（`messageCreate.ts` の `settings.historyEnabled` の確認）ので、つながないと断片は判定にも生成にも届かない。断片の添付まで解析すると `parseAttachments` の呼び出しと上限の計算を断片の数だけ増やすことになり、第 1 版では採らない |
| 反応判定 | 判定に渡す本文と同じ、つないだ本文で判定する | 反応判定は本文の長さ（`MAX_REACTION_GATE_CHARS`）と添付の有無で対象を絞る（`messageCreate.ts`）。最後の発言だけで判定すると、本題の前の断片が長くても、短い「よろしく」だけを見てリアクションで済ませる |
| Bot の入力中の表示 | 待ちの間も判定の間も出さない | 今の Bot は入力中の表示を送らず（`src` に `sendTyping` の呼び出しが無い）、返答すると決まってから「生成中...」のページを出す。待ちの間に入力中を出すと、判定が黙ると決めたとき、Bot が答えかけてやめたように見える |
| 本文の無いメンション | 同じ人がそのチャンネルで次に送った発言を、メンションの有無にかかわらず本文として扱い、メンションへの返答として答える。一定時間（案: 60 秒）来なければ、今と同じ入力エラーを返す（**要判断**） | 本文の無いメンションは、今は入力エラーで終わる。次の発言を待てば、`@Bot` だけを送ってから本題を書く人に答えられる。メンションへの返答なので、判定を通さず、課金は今のメンションと同じく発言者の API キーを先に探す（`apiKeyService.resolveForMention`） |
| 待ちと終了処理 | 終了処理が始まったら、待っているまとまりを捨てる | 記録を作る前なので、捨てても `pending` の記録は残らない。起動後の読み直しがあれば、その対象になる |

## Design

### 変更対象ファイル

- 新規: `src/services/messageBatcher.ts` — チャンネルと発言者の組ごとのまとまり、待ちの時間、入力中の合図による延長、断片の ID の記憶
- 修正: `src/bot/events/messageCreate.ts` — 判定と生成の前にまとまりへ入れ、確定したまとまりの最後の発言だけを先へ進める。本文の無いメンションの後の発言を受ける
- 修正: `src/services/replyGateService.ts` — `buildReplyGateState` が、断片を除いた会話と、つないだ本文を受け取る
- 修正: `src/bot/client.ts` — `GuildMessageTyping` の intent（入力中の合図を使う場合）
- 修正: `src/index.ts` — `typingStart` のリスナーと、終了処理でのまとまりの破棄
- 修正: `scripts/reply-gate-cases.ts` — 断片に分けた発言の例（1 つ目の断片だけの場合と、つないだ場合）

返答の表示は変わらないので、`scripts/preview/` は変えない。

### 処理の流れ

今の `onMessageCreate` は、チャンネルの応答の種類、課金する API キー、返答判定で黙った発言かどうか（`wasSilenced`）を調べた後、判定を通す発言では記録を作り、窓を組み、判定する。
判定を通さない発言では、添付を解析してから記録を作る。

本 change では、まとめる対象の発言を、これらの確認の後、記録を作る前と添付を解析する前に、まとまりへ入れる。

1. 発言をまとまりに入れ、待ちを始め直す。
2. 待ちが終わったとき、その発言がまとまりの最後でなければ、断片として ID を覚えて終える。
3. 最後の発言なら、まとまりの断片の本文を集めて、今と同じ流れに進む。判定では、つないだ本文を `new_message` にし、断片を `recent_messages` から除く。

本文の無いメンションは、まとまりを「メンションを待っている」状態で作る。
同じ人の次の発言が届くと、その発言をメンションとして扱う。
メンションだけで答えるチャンネルでは、今はメンションの無い発言を最初に捨てる（`responseMode === "mention-only"` の確認）ので、その前に、待っているまとまりがあるかを調べる。

### 入力中の合図

TYPING_START は、利用者がチャンネルで入力を始めたときに届く（Discord の Gateway Events の文書の Typing Start）。
入力を続けている間に何秒ごとに届くかは文書に書かれておらず、**未確認**である。
Bot が送る入力中の表示は 10 秒で消える（Channel リソースの Trigger Typing Indicator）が、これは送る側の規則で、利用者のクライアントが送り直す間隔は別に測る。

intent を足すと、参加中のすべての guild のすべてのチャンネルの入力中の合図が届く。
リスナーはまとまりの表を 1 回引くだけにし、待っているまとまりが無ければ何もしない。

## Tasks

- [ ] 「要判断」の 3 行（待ち方と入力中の合図、会話履歴が無効の guild、本文の無いメンションの待ち時間）を決め、`status` を `planned` にする
- [ ] 入力中の合図が、入力を続ける間にどの間隔で届くかを、開発用の guild で測る
- [ ] 断片に分けた発言の例を `scripts/reply-gate-cases.ts` に足し、eval-hillclimbing の手順で、つないだ本文を `new_message` にする変更を測る。reply-gate-retuning の問いの変更とは別の回に測る
- [ ] まとまりと待ちを実装し、時刻を差し替えてテストする（断片の記憶、同じイベントの再到着、終了処理での破棄、入力中の合図による延長と上限）
- [ ] `messageCreate.ts` の流れと判定の状態を変え、テストする
- [ ] e2e は実行しない。試験用 bot の発言はメンションして本文があるときだけ答える（`messageCreate.ts` の `isE2eTester` の確認）ので、どのシナリオもまとめる対象の発言を送れない。PR 本文にその理由を書く
- [ ] 手動確認: 自動応答チャンネルで、人が 2 つか 3 つに分けて送った用件に、返答が 1 つだけ付き、その返答が全体に答えていること
- [ ] 手動確認: `@Bot` だけを送ってから本題を送ると、本題への返答が 1 つだけ付き、入力エラーが出ないこと
- [ ] `docs/changes/reply-message-batching/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **待つ時間の妥当性**: 2 秒、15 秒、60 秒はどれも案であり、測った値ではない。短すぎれば断片を別々に判定し、長すぎれば単独の発言への返答が遅れる。入力中の合図の間隔を測ってから決める。
- **断片と別の話題**: 同じ人が 2 秒以内に、前の発言と関係の無い発言を送ることもある。つないだ本文で判定すると、片方だけなら黙るはずの発言にも返答しうる。評価の例に、無関係な 2 つの発言の組も入れて測る。
- **入力中の合図の取りこぼし**: 合図は「入力を始めた」ときに届くので、2 つ目の発言を打ち始めてから届くまでの遅れが、短い待ちより長いと延長が効かない。
- **イベントの量**: `GuildMessageTyping` を足すと、Bot が受け取るイベントが増える。処理は表を引くだけだが、イベントの量そのものは参加している guild の活発さで決まる。

## 参照

- [hermes-agent の受信した文章のまとめ処理（`gateway/platforms/base.py` の `_enqueue_text_event` と `_flush_text_batch`）](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/gateway/platforms/base.py) と、[Discord の待ち時間（`adapter.py` の `HERMES_DISCORD_TEXT_BATCH_DELAY_SECONDS` と `HERMES_DISCORD_TEXT_BATCH_SPLIT_DELAY_SECONDS`）](https://github.com/NousResearch/hermes-agent/blob/e619b11810ea45f66d568fa4b14230d73586a5dc/plugins/platforms/discord/adapter.py) — 同じ相手の続けての文章を、静かな時間が続くまで待ってから 1 つにまとめる
- [llmcord（`llmcord.py`）](https://github.com/jakobdylanc/llmcord/blob/706d217ebc7e670889705ec648990989ed1516b7/llmcord.py) — 返信もメンションも無い同じ人の直前の発言を、会話の鎖に足す。DisQord では会話の窓が起点より前の発言を読むので、同じ効果は既にある。本 change が扱うのは、判定の時期である
- [Discord の Gateway Events の文書（Typing Start）](https://docs.discord.com/developers/events/gateway-events#typing-start)
- [Discord の Gateway の文書（Gateway Intents）](https://docs.discord.com/developers/events/gateway#gateway-intents)
- [Discord の Channel リソース（Trigger Typing Indicator）](https://docs.discord.com/developers/resources/channel#trigger-typing-indicator)
