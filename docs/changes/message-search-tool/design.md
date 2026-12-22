---
title: "サーバー内のメッセージ検索ツール"
status: implemented
priority: medium
summary: "Discord の Search Guild Messages をクライアントツールにし、全員が読めるチャンネルと依頼されたチャンネルの過去の発言を、モデルが条件を付けて探せるようにする"
---

# サーバー内のメッセージ検索ツール

## Why

検索が無いとき、モデルが Discord の発言を読む手段は、会話の窓（直近 1 時間、40 件、8,000 トークンまで）と、同じチャンネルをさかのぼる `read_earlier_messages` だけである。
「前に誰かが貼ったあのリンク」「別のチャンネルで決めたこと」のような依頼には、さかのぼって全件を読むか、答えられないかのどちらかになる。

Discord は Search Guild Messages（`GET /guilds/{guild.id}/messages/search`）を公開 API として文書に載せ、bot が使えると明記している。
これをクライアントツールにし、内容、発言者、チャンネル、期間、添付の有無で絞り込んで、必要な発言だけを読めるようにする。

## 依存 / 関連 change

- 連携: 実装済みの `read_earlier_messages` と `list_pins` — 発言番号、結果の発言の形、適格性の確認、読める範囲の再確認（`src/services/messageAuthorization.ts`）を共有する
- 連携: [URL の先のページと PDF を読む](../web-fetch-tool/design.md) — 取得先の URL に会話の内容を載せて外へ送らせる攻撃では、検索で読んだ発言も漏れうる

## Goals / Non-Goals

**Goals:**

- モデルが、内容、発言者、チャンネル、期間、添付やリンクの有無で、サーバー内の発言を検索できる
- 検索結果は、サーバーの全員が読めるチャンネルと、依頼されたチャンネルの発言だけに限る
- 範囲外の発言は、本文も、当たりがあったことも、モデルに伝えない

**Non-Goals:**

- サーバーをまたぐ検索、DM の検索
- 検索結果の本文をデータベースに保存すること
- 依頼されたチャンネル以外の発言の添付ファイルを `view_attachment` で開くこと
- 別の Bot と Webhook の発言を検索結果に含めること（会話の窓と同じ扱いにする）

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 使う API | Search Guild Messages | `READ_MESSAGE_HISTORY` 権限を持つ bot が呼べる。DisQord は返答のために Message Content intent を既に使っている |
| 検索の範囲 | 公開チャンネルと、依頼されたチャンネル。公開チャンネルは、@everyone が閲覧と履歴の閲覧をでき、その権限を拒否する上書き（ロールとメンバーの両方）が 1 つも無いチャンネルとする | 返答は依頼されたチャンネルの全員が読む。@everyone が読めても、上書きで拒否された人は読めない。返答を誰が読むかは分からないので、拒否が 1 つでもあれば含めない |
| 範囲に重ねる条件 | 依頼した人と bot の両方が閲覧と履歴の閲覧をでき、`allowed_channels` でも許されていること | @everyone の権限があっても、個人やロールの上書きで読めない人がいる。bot の利用を許していないチャンネルは、読む対象にもしない |
| スレッド | 親チャンネルで判断する。非公開スレッドは、依頼されたスレッド自身だけを含める | 公開スレッドの閲覧の権限は親から決まる。非公開スレッドは参加者だけのものなので、親が公開でも含めない |
| ボイスチャンネル | 接続の権限も条件に加える。依頼されたチャンネル自身と、会話の窓の読み取りにも同じ条件を使う | Discord は、ボイスチャンネルの発言の取得に接続の権限も求めている |
| 年齢制限付きのチャンネル | 依頼されたチャンネル（スレッドなら親）が年齢制限付きのときだけ含める | 年齢制限の無いチャンネルの返答に、年齢制限付きのチャンネルの内容を出さない |
| 範囲の守り方 | API の `channel_id` で絞り、返った発言も 1 件ずつ確認する | `channel_id` に親を渡したとき非公開スレッドの発言が混ざるかは文書に無い。種類や親が分からないスレッドの発言は捨てる |
| 確認の時点 | 権限と `allowed_channels` を、検索の最初、各ページを読んだ後、結果を返す直前に、同じ関数で取り直す | 索引の準備を待つ間や返答の確認の間に、権限が変わることがある。`allowed_channels` は Discord の応答をすべて待った後に読み、最後の確認の後は外部の応答を待たずに結果を組み立てる |
| 範囲外の当たり | 件数を含めて何も返さず、`has_more` にも影響させない | `total_results` は範囲外の当たりを含みうるので、どの判断にも使わない。続きの有無は、範囲内で見つけた発言だけから決める |
| 続きの有無 | `count` を超える適格な発言を見つけたときだけ `true` とし、それ以外は `"unknown"` とする | Discord の文書は、ページの件数も `total_results` も当てにしないよう求めている。読み終えたのか、ページの上限で止まったのかを区別して返すと、範囲外の当たりの多さが分かる |
| 存在を隠すチャンネル | 範囲外のチャンネル名と存在しない名前に、同じ `channel_not_found` を返す | 答えが違うと、名前を試すだけで非公開チャンネルの有無が分かる |
| 発言者の指定 | モデルに示した名前だけを受け付け、ID に変換する | API は ID だけを受け取る。サーバー全体のメンバーを名前で引くと、会話に出ていない人がメンバーかどうかまで分かる |
| 続きの取り方 | 最後の項目の発言番号を、同じ条件とともに `before` に渡す。複数ページの返答は、一致したページの位置から続ける | 返答の 1 ページ目の位置から続けると、間にある発言を飛ばす。`offset` では、呼び出しの間に発言が増減するとずれる。適格でない発言を除いた後の件数とも合わない |
| 結果の件数 | 既定 10 件、最大 25 件。API の 1 ページは 25 件で、1 回の呼び出しで最大 3 ページ読む | 適格でない発言がページを占めるとき、続きを読まないと結果が空になる。上限が無いと、Webhook の多いチャンネルで読み続ける |
| 呼び出しの回数 | 1 応答あたり 4 回 | 検索に固有のレート制限は文書に無いので、ツールの側で上限を決める |
| 権限の確認に使う要求 | 1 応答のツールが共有する 40 回の枠に数えない | 呼び出し回数とページ数の上限で回数が決まる。枠を使い切った後も、見つけた発言を確認してから返せるようにする |
| 索引の準備中（HTTP 202、code 110000） | 1 回の検索につき 1 回だけ、`retry_after` 秒待って同じページを再試行する。10 秒を超える待ちが要るとき、共有の枠が残っていないとき、または再び 202 のときは再試行せず、1 ページ目なら `index_not_ready`、2 ページ目以降ならそこまでに見つけた発言を返す | 文書は待ってからの再試行を求めている。ページを読む期限は 15 秒なので、それ以上待つと検索する時間が残らない |
| 機能の切り替え | `/config` の「機能」に独立した「メッセージ検索」を置き、既定は無効。会話履歴が無効の guild では、有効にしても使わせない | 会話履歴はチャンネルの中に閉じるが、検索は別のチャンネルの発言を読むので、別に選べるようにする。会話履歴を無効にした guild では、過去の発言をモデルに送らない |

## Design

### 変更対象ファイル

- 新規: `src/llm/tools/searchMessages.ts` — `search_messages` の定義と引数の検証
- 新規: `src/services/messageSearchService.ts` — 範囲の計算、検索条件への変換、呼び出し回数と 202 の扱い
- 修正: `src/services/discordMessageReader.ts` — 検索の REST 呼び出しと、配列を含む query の組み立て
- 修正: `src/services/conversationWindow.ts` — 当たりの適格性の確認、発言番号の割り当て、発言者の名前から ID への変換
- 修正: `src/services/messageEligibility.ts` — 索引から来た発言を、返答の確認で代用しない指定
- 修正: `src/services/messageAuthorization.ts` — ボイスチャンネルの接続の権限
- 修正: `src/utils/discordMessageNormalizer.ts` — 正規化した発言に発言者の ID を持たせる
- 修正: `src/llm/tools/registry.ts`、`src/services/chatService.ts`、`src/bot/events/messageCreate.ts`、`src/index.ts` — ツールの登録と受け渡し、別のチャンネルの発言番号を操作の対象にしないこと
- 修正: `src/types/index.ts`、`src/db/schema.ts`、`src/db/repositories/guildSettings.ts`、`src/services/settingsService.ts`、`src/bot/events/configPanelHandler.ts`、`src/utils/configPanel.ts`、`src/utils/botSelfDescription.ts` — 設定
- 修正: `scripts/e2e/scenarios.ts` — シナリオ `message-search`

### DBスキーマ変更

`guild_settings` に `message_search_enabled INTEGER NOT NULL DEFAULT 0` を足す。

### 引数

少なくとも `content`、`author`、`channel`、`has`、`from`、`until` のどれか 1 つを必須にする。

| 引数 | 内容 | API の条件 |
| ---- | ---- | ---------- |
| `content` | 1,024 文字までの語句 | `content` |
| `author` | 会話に出てきた人のユーザー名。bot 自身は `assistant` | `author_id` |
| `channel` | チャンネル名かスレッド名、`<#id>`、または依頼されたチャンネルを指す `current` | `channel_id` |
| `has` | `image`、`video`、`sound`、`file`、`link`、`sticker`、`poll` の配列 | `has` |
| `from` | オフセット付きの ISO 8601。その時刻を含む | `min_id` |
| `until` | オフセット付きの ISO 8601。その時刻を含まない | `max_id` |
| `before` | 発言番号。それより古い発言に絞る | `max_id` |
| `count` | 返す件数。既定 10、最大 25 | なし |

`max_id` には、`before`、`until`、今答えている発言のうち最も古いものを渡す。
チャンネル名は範囲内のチャンネルだけから探し、同じ名前が複数あればすべてを対象にする。
チャンネルを指定すると、範囲内にあるそのチャンネルのスレッドも対象になる。

### 範囲の計算

`MessageSearchService.loadScope()` が、依頼した人、bot、チャンネルの一覧を Discord から、`allowed_channels` をデータベースから取り直して範囲を作る。
`allowed_channels` は、Discord への要求がすべて終わった後に読む。
この関数を、検索の最初、各ページを読んで発言の適格性を確認した後に呼ぶ。
最後のページの後の確認が、結果を返す直前の確認になる。
確認で範囲から外れたチャンネルの発言は捨て、確認できなかったときは発言を返さない。
依頼されたチャンネルの読み取りは `checkConversationAccess` で確認し、非公開スレッドではスレッドへの参加も確認する。
依頼されたチャンネルが読めなくなったとき、または `allowed_channels` から外れたときは `no_permission` を返す。

`channel_id` には、依頼されたチャンネル、範囲内のチャンネル、範囲内の進行中の公開スレッドを、この順に最大 500 件（API の上限）渡す。
返った発言のチャンネルがスレッドのときは、応答の `threads` にある種類と親で判断する。

### 結果

新しい順に、次の形で返す。

```json
{
  "messages": [{ "ref": "m12", "channel": "general", "author": "...", "time": "...", "text": "..." }],
  "has_more": "unknown",
  "stop_reason": null
}
```

- 発言の適格性は、会話の窓と同じ `MessageEligibilityService` で確認する。bot の返答は、返答の記録、元の発言、全ページをその発言のチャンネルで確認し、推論、モデル名、footer を除いた本文だけを返す。索引には削除された発言が残りうるので、元の発言と各ページは索引の内容で代用せず、Discord から取得する
- 会話で既に示した発言は、`ref` と `channel` だけを返す。検索で示した発言は、`read_earlier_messages` の結果に重ねて出さない
- `has_more` は、返しきれない適格な発言があるときと、`stop_reason` で止まったときに `true`、それ以外は `"unknown"` にする
- `stop_reason` は `read_earlier_messages` と同じ値を使う。結果に使えるトークンの上限も同じ方法で守る
- 2 ページ目以降の読み取りが失敗や期限で止まったときは、そこまでに見つけた発言を `"unknown"` で返す

### 期限

検索全体の期限は 20 秒で、ページの読み取りはその 4 分の 3 までとし、残りを最後の確認に使う。
期限が来たら進行中の要求の完了を待たずに返し、新しい要求を始めない。
最初の権限の確認が長引き、検索を送る前にページの期限が過ぎたときは、`stop_reason` を `fetch_deadline` にして返す。
discord.js のメンバーとチャンネルの取得には中断の手段が無いので、送信済みの要求は、discord.js による再試行も含めて裏で続くことがある。

検索できないときは `{"error": "..."}` を返す。
値は `limit_reached`、`channel_not_found`、`author_not_shown`、`message_ref_not_shown`、`index_not_ready`、`no_permission`、`rest_budget_exhausted`、`search_failed`、`history_unavailable` である。

依頼されたチャンネル以外の発言の添付を `view_attachment` で開こうとすると、`attachment_in_other_channel` を返す。
添付を開く前の権限の確認は、依頼されたチャンネルだけを対象にしているためである。
リアクション、ピン留め、スレッドの作成で別のチャンネルの発言番号を指定したときは、Discord に要求を送らずに `not_found` を返す。

### 設計メモ

- 検索語を含むツールの引数は、ほかのツールと同じく `Tool call` のログに先頭 200 文字まで残る
- 応答のうちに検索を呼んだ後は、Web 検索の失敗などで応答を最初からやり直さない。`read_earlier_messages` と同じ扱いである

## Tasks

- [x] 検索の REST 呼び出しと、範囲の計算を実装する
- [x] `search_messages` と発言番号の割り当てを実装する
- [x] `/config` の設定と、bot の自己紹介への反映を実装する
- [x] 単体テストを書き、範囲を守るコードを壊すと失敗することを確認する
- [x] e2e シナリオ `message-search` を書く
- [x] `bun run e2e message-search` と、AGENTS.md が会話履歴の変更に求めるシナリオを実行する
- [x] 手動確認: 会話履歴とメッセージ検索を有効にしたサーバーで、別の公開チャンネルの発言を bot に探させ、返答のリンクがその発言を開くことを見る。アーカイブ済みのスレッドの発言と、日本語の語の一部だけを指定した検索も試し、結果を「Open Questions / Risks」に反映する
- [ ] `docs/changes/message-search-tool/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

次の 2 つは公開の文書に書かれておらず、開発用のサーバーで確認した（2026-12-22 実測）。

- 親チャンネルの ID を `channel_id` に渡すと、アーカイブ済みのスレッドの発言も返る
- 漢字は、語の一部だけを指定しても一致した（「答品」で「回答品質」を含む発言が返る）。カタカナは、語の全体でだけ一致した（「テレメトリ」では返り、「テレメト」と「レメト」では返らない）。カタカナの語を途中で切って検索すると、発言があっても見つからない

次の項目も公開の文書に書かれておらず、実際の API では未確認である。

- 投稿や削除が索引に反映されるまでの時間。人の発言と投票は、削除の後も索引に残っている間は返りうる。e2e の 1 回の実行では、投稿した発言が 60 秒たっても検索に出ず、別の実行では 3 分以内に出た。遅れの原因は分かっていない
- 202 が返る頻度と、検索に固有のレート制限

文書には、`total_results` が不正確なことがあり、上限より少ない件数しか返らないこともあると書かれている。
このため、見つからなくても存在しないとは言い切れないことを、ツールの説明でモデルに伝える。

アーカイブ済みのスレッドは名前や ID で指定できず、`channel_not_found` になる。
チャンネルとスレッドの合計が 500 件を超えるサーバーでは、超えた分を検索しない。

範囲外の発言が最大 3 ページの読み取りを占めると、その分だけ範囲内の結果が減ることがある。
`channel_id` で先に絞っているので、起きるのは API が範囲外のスレッドの発言を混ぜて返すときに限られる。
そのときは読むページも増えるので、1 応答のツールが共有する 40 回の枠が、範囲内の発言だけのときより 1 回の検索につき最大 2 回多く減る。

## 参照

- Discord Developer Documentation, Message resource, Search Guild Messages: <https://docs.discord.com/developers/resources/message>
- Discord Developer Documentation, Change Log, March 19, 2026: <https://docs.discord.com/developers/change-log>
