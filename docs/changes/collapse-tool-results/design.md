---
title: "コード実行の結果と検索結果のリンクを折りたたみで表示する"
status: in-progress
priority: medium
summary: "コード実行のコマンドと出力、Web 検索の結果のリンクを、見出しだけを見せる Discord の折りたたみコンポーネント（Collapsible）で表示する"
---

# コード実行の結果と検索結果のリンクを折りたたみで表示する

## Why

コード実行を使った返答では、回答の後に、実行ごとのメッセージがコマンドと出力の全体を載せて並ぶ。
Web 検索を使った返答では、回答の下に最大 5 件のリンクが並ぶ。
どちらも、回答だけを読みたい人には長く、会話の流れを押し流す。
見出しだけを表示し、押した人の画面でだけ中身を開く Collapsible に入れて、必要な人だけが開ける表示にする。

## 依存 / 関連 change

- 先行: [推論を折りたたみで表示する](../reasoning-collapsible/design.md) — Collapsible に対応した discord.js、Collapsible の上限の数え方の実測、再生成ボタンを外す編集で Collapsible を書き戻す処理を使う

## Goals / Non-Goals

**Goals:**

- コード実行の結果を、番号と成否を見出しにした Collapsible で表示する。成功した実行は閉じて、それ以外は開いて表示する。
- Web 検索の結果のリンクを、件数を見出しにした閉じた Collapsible で表示する。通常の返答、「解説する」、定期実行の 3 つで同じ表示にする。
- 続けて「2 番目のリンクを読んで」と頼めるように、リンクを会話の履歴に残す。

**Non-Goals:**

- リンクの選び方、件数の上限、コード実行の結果の切り詰め方を変えること。
- コード実行が作ったファイルや画像のメッセージを折りたたむこと。画像やファイルは、利用者が受け取りたい成果物である。
- 送信済みの返答を書き換えること。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| コード実行の見出し | `コード実行 1: 成功` のように、番号と成否を `label` に書く | 閉じたままでも、何回目の実行がどう終わったかが分かる |
| 最初から開くコード実行 | 成功以外のすべて（失敗、タイムアウト、途中終了、サンドボックスの失敗） | うまくいかなかった原因は、押さなくても読めるほうがよい |
| 出力を省いたときの案内 | 項目の `description` に書く | 閉じたままでも、後に続く `shell-output.txt` が何かが分かる。推論の折りたたみと同じ置き方である |
| 検索結果の見出し | `検索結果 5 件` のように、載せたリンクの件数を `label` に書く | 開く前に、中身の量が分かる |
| リンクが最後のページに入りきらないとき | 通常の返答と「解説する」では、リンクだけのページを後ろに足す | どのページが最後になるかは分割した後に決まるので、場所を先に取ると、すべてのページが短くなる。リンクを 2 ページに分けると、件数の見出しと中身が合わなくなる。長いリンクが 5 件そろい、フッターも長いときは、リンクだけのページにも入りきらないことがあるので、入る件数だけを先頭から載せる。定期実行には 5 ページの上限があるので、従来どおり、入りきらないときだけ本文を分割し直して最後のページに載せる |
| 目印の ID | リンクとコード実行に、推論とは別の ID を 1 つずつ付ける | 返答を読む側が、文章ではなく ID で、リンクは残し、推論は除くと決められる。文章はモデルが本文でまねできる |
| 「解説する」が読む折りたたみ | リンクとコード実行の ID が付いたものだけ | 転送された発言には投稿者の情報が無く、Bot 自身の返答かどうかを判断できない。すべての折りたたみを読むと、転送された返答の推論までモデルに渡る |

## Design

### 変更対象ファイル

- `src/llm/tools/webSearch.ts`: `formatSearchResultLinks` は、見出しを付けずに、リンク 1 件を 1 要素とする配列を返す。
- `src/utils/chatContainerBuilder.ts`: 目印の ID `SEARCH_LINKS_COMPONENT_ID` と `SHELL_RUN_COMPONENT_ID` を定義する。`buildFinalContainer` は `searchLinks` を受け取り、本文の直後、画像やファイルの前に Collapsible を置く。
- `src/utils/responseLayoutPlanner.ts`
  - `splitFinalPages` は、回答をページに分け、最後のページにリンクが入りきらなければ空のページを足す。1 ページだけの返答では、推論のために取っておく分も差し引いて判断する。
  - `planFinalMessages` は、回答の最後のページにリンクを置き、Collapsible と中の Text Display の 2 個をコンポーネントの数に入れる。画像が次のメッセージに続くときも、リンクは回答のページに残る。
- `src/bot/events/streamingUpdater.ts`、`messageCreate.ts`、`explainCommand.ts`: リンクを本文に足さず、`searchLinks` として渡す。
- `src/services/cronService.ts`: `buildScheduledPages` は、リンクを最後のページの `searchLinks` に渡す。
- `src/bot/shellResultPublisher.ts`: `buildShellRunContainer` は、実行 1 回分を 1 項目の Collapsible にする。コマンドの記録が無い実行では、項目を空にできないので、記録が無いことを伝える文を入れる。
- `src/utils/discordMessageNormalizer.ts`: `extractComponentsV2ReplyBody` は、リンクの Collapsible を、見出しとリンクの一覧として本文に読み戻す。ほかの Collapsible は読まない。
- `src/bot/events/explainCommand.ts`: `collectMessageText` は、リンクとコード実行の Collapsible の見出し、案内、中身を読む。
- `scripts/e2e/`: `search` と `cron-search` は、ID で見つけた閉じた Collapsible のリンクを検査する。`search-recall` は、直前の返答の 2 番目のリンクが、モデルへの入力と回答にあることを検査する。
- `scripts/preview/fixtures.ts`、`docs/e2e.md`、`tests/unit/`: 上の変更に合わせる。

### 上限の数え方

Discord は、Collapsible の中の文章を外の文章と合わせて 1 メッセージの文字数とバイト数に数え、`label` と `description` は文字数に数えない。
コンポーネントの数には、Collapsible と中のコンポーネントを数え、項目は数えない。
実測の内容は [推論を折りたたみで表示する](../reasoning-collapsible/design.md) の「確認済みの Discord の動作」にある。

### 会話の履歴

コード実行のメッセージは、回答のページとは別の表（`reply_results`）に記録される。
会話の履歴は回答のページの記録から読むので、コード実行の結果は、折りたたむ前も後も履歴に入らない。

## Tasks

- [x] 検索結果のリンクを Collapsible にし、ページの分割とコンポーネントの数え方を合わせる
- [x] コード実行の結果を Collapsible にする
- [x] 会話の履歴と「解説する」でリンクを読み、「解説する」でコード実行の結果も読む
- [x] 単体テスト、e2e の検査、プレビューを更新する
- [ ] `bun run e2e` で `search search-recall`、`code-execution`、`cron-search` を実行する
- [ ] 手動確認: PC とスマートフォンの Discord で、検索結果のリンクと成功したコード実行が閉じた状態で表示され、押すと開く。失敗したコード実行は最初から開いている
- [ ] `docs/changes/collapse-tool-results/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- Collapsible に対応していない古い Discord クライアントでは、リンクやコード実行の結果がどう表示されるかを確認していない。推論の表示と違い、Web 検索とコード実行を有効にしたサーバーでは必ずこの表示になる。回答の本文は Collapsible の外にあるので、読めなくなるのは補助の情報に限られる。
