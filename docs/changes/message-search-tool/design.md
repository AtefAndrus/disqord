---
title: "サーバー内のメッセージ検索ツール"
status: investigating
priority: medium
summary: "Discord の Search Guild Messages をクライアントツールにし、会話の窓より前やほかのチャンネルの発言を、依頼した人が読める範囲で探せるようにする"
---

# サーバー内のメッセージ検索ツール

## Why

今のモデルが Discord の発言を読む手段は、会話の窓（直近 1 時間、40 件、8,000 トークンまで）と、同じチャンネルを遡る `read_earlier_messages` だけである。
「前に誰かが貼ったあのリンク」「別のチャンネルで決めたこと」のような依頼には、遡って全件を読むか、答えられないかのどちらかになる。
2026-12-13 の本番では、ある言い回しの例を探すために `read_earlier_messages` を 3 回呼んで 250 件を読み、ツールを使える最後のターンまで進んだ（その後の失敗は、最終ターンを拒否するモデルへの対応漏れという別の原因による）。

Discord は 2026-03-19 に Search Guild Messages（`GET /guilds/{guild.id}/messages/search`）を公開 API の文書に加え、changelog で bot が使えると明記した。
これをクライアントツールにすれば、内容、発言者、チャンネル、添付の有無などで絞り込んで、必要な発言だけを読める。

## 依存 / 関連 change

- 連携: 実装済みの `read_earlier_messages` と `list_pins` — 結果の発言の形と、読める範囲の再確認（`src/services/messageAuthorization.ts`）を共有する

## Goals / Non-Goals

**Goals:**

- モデルが、内容、発言者、チャンネル、期間、添付やリンクの有無で、サーバー内の発言を検索できる
- 検索結果は、依頼した人がそのチャンネルで読める発言だけに限る

**Non-Goals:**

- サーバーをまたぐ検索、DM の検索
- 検索結果の本文をデータベースに保存すること

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 使う API | Search Guild Messages | `READ_MESSAGE_HISTORY` 権限と Message Content intent で bot が呼べる（Discord の文書の Message リソースの「Search Guild Messages」と、2026-03-19 の changelog）。DisQord は返答のために Message Content intent を既に使っている |
| 検索できるチャンネル | 要判断。候補は (a) 依頼したチャンネルだけ、(b) 依頼した人が閲覧と履歴の閲覧の権限を持つ、bot の利用が許されたチャンネル | bot は依頼した人が読めないチャンネルも読めることがあるので、どちらでも結果をチャンネルごとの権限で絞る。(b) は便利だが、別のチャンネルの話題を今の会話に持ち込む |
| 結果の件数 | 1 回の呼び出しで最大 25 件（API の上限）。モデルは `offset` で続きを取れる | 文書には、`messages` の件数で続きの有無を決めないよう書かれているので、`total_results` と `offset` で判断する |
| 索引の準備中（HTTP 202、code 110000） | `retry_after` 秒待って 1 回だけ再試行し、それでも 202 ならその旨をツールの結果として返す | 文書は `retry_after` の後に再試行するよう求めている。応答ループの時間を使い切らないよう、再試行は 1 回にする |
| 機能の切り替え | 要判断。「会話履歴」と同じ設定に含めるか、独立した設定にするか | 検索は会話の窓の外の発言を読むので、会話履歴を無効にしている guild では使わせない |

## Design

### 変更対象ファイル（候補）

- 新規: `src/llm/tools/searchMessages.ts` — 検索ツールの定義と結果の整形
- 修正: `src/llm/tools/registry.ts` — ツールの登録
- 修正: `src/services/messageAuthorization.ts` — 結果の各発言について、依頼した人が読めるかを確認する
- 修正: `scripts/e2e/scenarios.ts` — 窓の外にある固定の合言葉を検索で見つけるシナリオ

### 設計メモ

API の主な絞り込みは、`content`（1,024 文字まで）、`author_id`、`channel_id`、`mentions`、`has`（画像、ファイル、リンク、埋め込みなど）、`min_id` と `max_id`、`pinned` である。
発言者を名前で絞る引数は無いので、モデルが名前で発言者を指定したときは、会話の窓に出てくる発言者の ID に変換して渡す。
結果の発言は、会話の窓と同じ `[m<N>] <発言者>: <本文>` の形にして、返答で `[m<N>]` と同じように発言へのリンクにできるようにする。

## Tasks

- [ ] 要判断の項目を決める
- [ ] 開発 bot で API を呼び、検索結果の形、202 の頻度、Message Content intent の有無で本文がどう返るかを確認する
- [ ] 決めた範囲で設計を詰め、`status` を `planned` にする
- [ ] `docs/changes/message-search-tool/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- 検索に固有のレート制限は文書に書かれていない。応答 1 回あたりの呼び出し回数の上限をツールの側で決める
- 長い間読まれていない発言は、上限より少ない件数しか返らないことがあると文書にある

## 参照

- Discord Developer Documentation, Message resource, Search Guild Messages: <https://docs.discord.com/developers/resources/message>
- Discord Developer Documentation, Change Log, March 19, 2026: <https://docs.discord.com/developers/change-log>
