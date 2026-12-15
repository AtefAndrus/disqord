---
title: "定期実行の [SILENT] 判定と実行ログ"
status: planned
priority: high
summary: "前置きの後に [SILENT] を書いた定期実行の結果を投稿せず、定期実行の成功と失敗をジョブ ID 付きでログに残す"
---

# 定期実行の [SILENT] 判定と実行ログ

## Why

「伝えることが無ければ黙る」設定の定期実行が、黙るべき回でも投稿している。
2026-12-10 から 2026-12-15 の本番では、6 時間ごとのブログ新着確認のジョブが、`meta/muse-ember-1.1:free` で生成した 16 回すべてを投稿した。
16 回とも本文は「フィードを確認し、直近6時間以内の新着記事があるか調べます。[SILENT]」のように、検索の前置きの文の後に `[SILENT]` を書いていた。
投稿を止めるのは本文全体が `[SILENT]` と一致するときだけなので（`src/services/cronService.ts` の `perform`）、前置きが付くと止まらない。

同じ期間に、このジョブは 2 回続けて OpenRouter の 429 で失敗した。
ログに残ったのは `OpenRouter API error` の 1 行だけで、どのジョブの失敗かは書かれていない。
成功した回はログに何も残らないので、投稿の無い回が黙った回なのか、失敗した回なのか、走らなかった回なのかは、チャンネルを読んでもログを読んでも区別できない。
3 回続けて失敗するとジョブは一時停止するので、2 回目の失敗の時点で気付けることには意味がある。

## Goals / Non-Goals

**Goals:**

- 黙る設定のジョブで、本文の最後が `[SILENT]` なら投稿しない
- 投稿する本文に `[SILENT]` が残らないようにする
- 定期実行の 1 回ごとに、ジョブ ID と結果をログに 1 行残す
- 定期実行の Web 検索を、返答の Web 検索と同じ形でログに残す

**Non-Goals:**

- 検索の前置きの文そのものを本文から除くこと。モデルの書き方であり、黙る回では投稿しないことで利用者からは見えなくなる
- 失敗を利用者へ通知する仕組みの変更。3 回続けて失敗したときの一時停止の通知は今のまま残す
- 429 の自動再試行。次の回が走るので、再試行で上流の混雑をさらに押すより、失敗として数えるほうを選ぶ

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 黙る回の判定 | 本文から末尾の空白を除いた最後が `[SILENT]` なら黙る | 指示は「伝えることが無ければ `[SILENT]` だけ」なので、`[SILENT]` を書いた時点でモデルは伝えることが無いと判断している。本番の 16 回はすべて最後が `[SILENT]` だった。本文のどこかに含まれていれば黙る案は採らない。報告の途中で指示を説明するような文（「該当が無ければ [SILENT] と書く」）を引用した本文まで黙らせるからである |
| 最後以外にある `[SILENT]` | 投稿する本文から取り除く | 内容を伝えながら途中に `[SILENT]` を書く本文は、伝える内容があるので投稿する。そのまま投稿すると利用者に内部の記号が見える |
| 実行ログの形 | `Cron run` を info で 1 行、`jobId`、`guildId`、`channelId`、`scheduled`、`outcome`（`posted`、`silent`、`failed`、`interrupted`）、`model`、`elapsed`、失敗時は `error` と `failCount` を持つ | 投稿の無い回を、黙った回、失敗した回、中断した回に分けられる。返答の失敗は `Failed to generate response` が error で残るので、定期実行の失敗も `failed` を warn で残し、`logs --level warn` で拾えるようにする |
| 定期実行の Web 検索のログ | 返答の `Web search` と同じ形で、`messageId` の代わりに `jobId` を持つ行を残す | 本番のジョブは 1 回に 5〜9 回検索しているが、今はどの検索語で何を見たかが残らない |
| 本文や検索結果の文章をログに残すか | 残さない | ログには返答の本文を残さない方針と揃える。結果の本文はチャンネルに投稿されたものを読めばよい |

## Design

### 変更対象ファイル

- 修正: `src/services/cronService.ts` — 黙る回の判定を末尾一致にし、投稿する本文から `[SILENT]` を取り除く。`perform` の結果ごとに `Cron run` を残す
- 修正: `src/services/chatService.ts` — `generateScheduledResponse` が返す Web 検索の記録を、`Web search` の行としてジョブ ID 付きで残す（ログを残す場所は、返答の側が `messageCreate.ts` で残しているのに合わせて `cronService.ts` に置いてもよい）
- 修正: `tests/unit/services/cronService.test.ts` — 前置きの後の `[SILENT]`、途中の `[SILENT]`、`[SILENT]` の後に文が続く本文、各結果のログ

### 実装内容

黙る判定は、`text.trimEnd().endsWith("[SILENT]")` とする。
黙らない本文は、`[SILENT]` をすべて取り除き、取り除いた後に本文が空なら黙る回として扱う。

`Cron run` は、`perform` の戻り値が決まる箇所ごとに残す。
`interrupted` は終了処理や中断で返る場合で、`failed` だけを warn にする。
`failCount` は `saveFailure` が返した値を書く。

## Tasks

- [ ] 黙る回の判定を末尾一致にし、途中の `[SILENT]` を取り除く
- [ ] `Cron run` と定期実行の `Web search` をログに残す
- [ ] `bun run e2e cron` と `bun run e2e cron-search` を通す
- [ ] `docs/changes/cron-silent-and-logs/` 削除（リリース完了時、git 履歴がアーカイブ）
