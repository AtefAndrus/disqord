---
title: "Web 検索の前後の文章の区切り"
status: implemented  # investigating | planned | in-progress | implemented
priority: low       # high | medium | low
summary: "モデルが Web 検索の前に書いた文と検索の後の本文が改行なしでつながり、本文の先頭の Markdown が崩れるのを防ぐ"
---

# Web 検索の前後の文章の区切り

## Why

モデルが「〜を検索して確認します。」のように検索の前に一文を書き、検索の後に「### 概要」から本文を書くと、返信では二つが改行なしで「確認します。### 概要」とつながる。
つながった見出しは Markdown の見出しとして扱われず、記号が文字のまま表示される。
2026-12-16 に、開発用 Bot の「解説する」（`meta/muse-ember-1.1:free`、Web 検索 3 回）で起きた。

## Goals / Non-Goals

**Goals:**

- 検索の前に書かれた文と検索の後の本文の間に段落の区切りを入れ、本文の先頭の見出しや箇条書きが崩れないようにする。
- 通常のチャットの返信と「解説する」の両方に効かせる。

**Non-Goals:**

- 検索の前に書く文（モデルの独り言）を表示しないようにすること。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 区切りを入れる場所 | ストリームの受信（`src/llm/openrouter.ts`）で、前と違う出力項目の最初の文字列の前に入れる | 検索の前と後の文章は別々の `message` の出力項目として届く（下の「調べた結果」）。モデルの出力の中で改行が抜けているのではないので、system 指示で頼む必要は無い |
| クライアントツールを挟んだ場合 | 表示の組み立て（`src/bot/events/streamingUpdater.ts`）で、確定したターンの本文と次のターンの本文の間に入れる | ツールを呼ぶ前の本文と次のターンの本文は別々の要求の応答なので、受信の側では前の文字列を知らない。両方を持つのは表示の組み立てだけである |
| 区切りの量 | 空行 1 つ（改行 2 つ）。前の末尾と次の先頭にすでにある改行はその数に含め、前が空白だけなら入れない | 見出しと箇条書きは行の先頭にあれば崩れないが、別の段落として読める方が自然である。改行を重ねすぎない |
| `output_index` が無い文字列 | 区切りを判断しない | 区切りが入らないだけで、本文は失われない。function call と違い、プロトコルの誤りとして止める理由が無い |

## Design

### 調べた結果

2026-12-22 に、Web 検索を有効にした Responses API の要求（engine `perplexity`）を 2 つのモデルに送り、ストリームの出来事を記録した。

- `meta/muse-ember-1.1`: 出力項目は `reasoning`、`message`（「〜を検索して確認し、見出し付きMarkdownで解説します。」）、`openrouter:web_search`、`reasoning` が 3 つ、`message`（「# 映画…」から始まる本文）の順に届いた。2 つの `message` の文字列をそのままつなぐと「解説します。# 映画…」になり、報告された崩れが再現した。
- `z-ai/glm-5.3-flash`: 検索の前に文を書かず、`message` は 1 つだった。

`response.output_text.delta` は、属する出力項目の番号を `output_index` に持つ。
`src/llm/openrouter.ts` はこれまで `delta` の文字列だけを呼び出し側に渡していたので、項目の境目は呼び出し側から見えなかった。

本番の通常のチャットの返信でも、2026-12-20 に `meta/muse-ember-1.1` が「〜を検索して、主観と事実を切り分けます。## 結論」と同じ形で崩れていた。
通常のチャットの返信（`src/bot/events/messageCreate.ts`）と「解説する」（`src/bot/events/explainCommand.ts`）は、どちらも `OpenRouterClient.chatStream` と `DiscordStreamingUpdater` を通るので、同じ修正が両方に効く。

### 実装内容

- `src/utils/message.ts` の `paragraphBreakBetween(before, after)` が、2 つの文字列の間に入れる改行を返す。
- `src/llm/openrouter.ts` は、直前の文字列と違う `output_index` の文字列が届いたら、その前に `paragraphBreakBetween` の改行を足して呼び出し側に渡す。最終結果の `fullText` も同じ文字列になる。
- `src/bot/events/streamingUpdater.ts` の `text` は、確定したターンの本文と進行中のターンの本文を `paragraphBreakBetween` でつなぐ。

## Tasks

- [x] 検索を挟んだ応答のストリームを記録し、検索の前と後の文章が届く形を確認する
- [x] 区切りを入れる場所を決めて実装する
- [ ] `docs/changes/search-text-break/` 削除（リリース完了時、git 履歴がアーカイブ）
