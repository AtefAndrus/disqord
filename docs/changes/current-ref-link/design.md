---
title: "返答に出る [current] を発言へのリンクにする"
status: implemented
priority: low
summary: "モデルが返答に書いた [current] を、[m<N>] と同じく今回の発言へのリンクに書き換える"
---

# 返答に出る [current] を発言へのリンクにする

## Why

会話履歴を使う返答では、モデルに渡す今回の発言を `[current] <発言者>: <本文>` の形で書く（`src/services/chatService.ts` の `buildHistoryMessages`）。
2026-11-08 の本番の返答は、本文を「[current] の話は、公式発表では確認できませんでした。」と書き始め、利用者に内部の記号がそのまま見えた。
履歴の発言の番号 `[m<N>]` は返答の中で発言へのリンクに書き換えている（`src/utils/messageRefLinks.ts` の `linkMessageRefs`）が、`[current]` は書き換えの対象に入っていない。

## Goals / Non-Goals

**Goals:**

- 返答に書かれた `[current]` を、今回の発言への `[<発言者> の発言](...)` のリンクに書き換える

**Non-Goals:**

- モデルへの入力の形式を変えること。`[current]` という目印は、履歴の発言と今回の発言を区別するために残す

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 直し方 | `linkMessageRefs` の書き換えの対象に `[current]` を足し、解決先を今回の発言にする | `[m<N>]` と同じ経路に乗せれば、コードブロックの中を除く処理、既存のリンクとの重なりの扱い、発言者の名前の表記がそのまま使える |
| system 指示で書かないよう伝える案 | 採らない | 指示を足しても書くモデルは残り、書き換えは指示に従わなかった場合も効く。`[m<N>]` も指示ではなく書き換えで扱っている |

## Design

### 変更対象ファイル

- 修正: `src/utils/messageRefLinks.ts` — `[current]` を書き換えの対象に足す
- 修正: `src/bot/events/messageCreate.ts` — 解決関数に今回の発言の ID と発言者を渡す
- 修正: `tests/unit/utils/messageRefLinks.test.ts` — `[current]` の書き換え、コードブロックの中の `[current]` を残すこと
- 修正: `tests/unit/bot/events/messageCreate.test.ts` — ストリーミング中の表示で `[current]` がリンクになること
- 修正: `scripts/e2e/scenarios.ts` — `message-ref` の返答に `[current]` が残っていたら失敗にする

## Tasks

- [x] `[current]` を今回の発言へのリンクに書き換える
- [x] `bun run e2e message-ref` を通す
- [ ] `docs/changes/current-ref-link/` 削除（リリース完了時、git 履歴がアーカイブ）
