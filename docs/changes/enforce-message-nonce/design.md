---
title: "送信のやり直しで返信が重複しないようにする"
status: in-progress
priority: high
summary: "全投稿に nonce を付け、時間切れやサーバーエラーの後の送り直しで同じ返信が 2 件にならないようにする"
---

# 送信のやり直しで返信が重複しないようにする

## Why

discord.js は、時間切れやサーバーエラーの後に同じ要求を送り直す。
Discord が先の要求で投稿を保存していると、利用者には同じ返信が 2 件見える。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| nonce を付ける範囲 | クライアントの `enforceNonce` で全体に付ける | 投稿ごとに指定すると、投稿する処理を足すときに指定を忘れる |

## Design

`src/bot/client.ts` の `enforceNonce: true` により、discord.js は本文を持つ要求のすべてに nonce を付ける。
Discord の文書が nonce を定めているのはメッセージの投稿だけである。
編集とボタンやコマンドへの応答にも同じ項目が付くので、実際の Discord が受け付けることを確認する。
編集は `bun run e2e` の返答の表示で通る。
ボタンやコマンドは人が操作しないと通らない。

## Tasks

- [x] `enforceNonce` を有効にし、送り直しが同じ nonce を持つことを単体テストで確認する
- [ ] 手動確認: 開発用の Bot で `/config` を開き、パネルのボタンを 1 つ押して、どちらの操作にもエラーが出ないこと
- [ ] `docs/changes/enforce-message-nonce/` 削除（リリース完了時、git 履歴がアーカイブ）
