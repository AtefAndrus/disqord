---
title: "推論を折りたたみで表示する"
status: planned
priority: medium
summary: "返答の推論を、黒塗りの文字の代わりに Discord の折りたたみコンポーネント（Collapsible）で表示する"
---

# 推論を折りたたみで表示する

## Why

`/config` の「推論表示」が有効なサーバーでは、返答の最初のページに、モデルの推論を黒塗り（spoiler）の文字で載せている。
黒塗りは文字を隠すだけで場所は縮まないので、推論が長いと、回答が黒い領域の下へ押しやられる。
Discord が 2026-12-17 に公開した Collapsible は、見出しだけを表示し、押した人の画面でだけ中身を開く。
これを使い、推論を読まない人には回答がすぐ見え、読みたい人は推論を開ける表示にする。

## 依存 / 関連 change

Collapsible に対応した discord.js v14 のリリースが公開されていることを、実装を始める条件とする。
公開されていれば、Renovate の PR を待たず、本 change の PR で discord.js を上げてよい。
本リポジトリが使う 14.28.1 と、それが依存する `@discordjs/builders` 1.15.0 は対応していない。
v14 へ対応を入れる [discordjs/discord.js#11758](https://github.com/discordjs/discord.js/pull/11758) は 2026-12-19 に v14 の枝へマージされたが、2026-12-20 の時点で、それを含むリリースはまだ無い。
Collapsible の型は `discord-api-types` 0.38.64 に入っており、#11758 は依存をこのバージョンへ上げる。

#11758 では、`@discordjs/builders` に `CollapsibleBuilder`（`addItems`、`setId`）と `CollapsibleItemBuilder`（`setLabel`、`setDescription`、`setExpanded`、`addTextDisplayComponents`、`addFileComponents` など）が加わり、`ContainerBuilder` に `addCollapsibleComponents` が加わる。
`CollapsibleBuilder` は項目を 1〜10 個、`CollapsibleItemBuilder` は中のコンポーネントを 1〜39 個と検査し、`label` と `description` は 1〜100 字である。
受け取ったメッセージの側では、`discord.js` に `CollapsibleComponent` と `CollapsibleItem` が加わる。

対応しているかどうかは、そのリリースを入れて、型の検査で `ContainerBuilder` の `addCollapsibleComponents` が見つかるかで判断する。

- 連携: [画像生成](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/image-generation/design.md) — 1 メッセージのコンポーネントを 40 個までに収める計算で、推論の分を Text Display と File の 2 個までと数えている。本 change で Collapsible が加わり、3 個までになる。編集で残す添付の列挙も、`reasoning.md` の File が Container の直下から Collapsible の `items` の中へ移る影響を受ける

## Goals / Non-Goals

**Goals:**

- 推論を、閉じた状態の Collapsible で回答の上に表示する。
- 通常の返答と「解説する」の両方で同じ表示にする。
- 返答の推論を、後の会話でも「解説する」でもモデルに渡さない。黒塗りで送った過去の返答も同じ扱いにするが、それを転送した発言は除く（理由は Decisions）。

**Non-Goals:**

- 推論を表示するかどうかの設定と、モデルから推論を受け取る処理を変えること。
- 送信済みの返答を書き換えること。

**将来別 change 候補:**

- ほかの Bot の発言を引用するときに Collapsible の中の文章も読むこと。`normalizeExternalBotMessage`（`src/utils/discordMessageNormalizer.ts`）は `components` だけをたどるので、`items` の中の文章を読まない。「解説する」が発言の文章を集める `collectMessageText`（`src/bot/events/explainCommand.ts`）も同じである。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 対応版を待つか | 待つ | 14.28.1 でも JSON を直接組み立てれば送れるが、ページを組み立てる `ContainerBuilder` に型の無い例外を作ることになる。今の黒塗りでも推論は読めるので、急ぐ理由が無い |
| 推論の目印になる ID（`REASONING_COMPONENT_ID`）を付ける場所 | Collapsible 自体 | e2e は、この ID を持つコンポーネントを Container の直下から探して推論の表示を検査し、返答の本文を集めるときは ID を持つコンポーネントごと除く。Collapsible に付ければ、検査で推論を探す場所と、本文を集める処理は変えなくてよい |
| 「解説する」の入力から推論を除く範囲 | 投稿者が Bot 自身と分かる発言だけ | ID は送る側が自由に付けられるので、ほかの Bot が同じ ID を付けた文章まで除くと、解説する内容が欠ける。会話の引用も、ほかの Bot の文章は同じ ID でも残している。転送された発言には投稿者の情報が無いので、除かない。黒塗りの推論は転送でも読まれるが、Collapsible の推論は `items` をたどらないので読まれない |
| 見出し（`label`） | `推論` | 押すと開くことは Collapsible の見た目で分かるので、「クリックで表示」は要らない |
| 推論を途中で切ったときの案内 | 項目の `description` に書く | 閉じたままでも読め、文字数の上限に数えられない |
| `reasoning.md` の置き場所 | Collapsible の中、推論の文章の後 | 推論を読む人だけが使うファイルなので、閉じている間は見せない |
| 推論の中の `\|\|` | エスケープしない | 今のエスケープは、推論全体を囲む黒塗りが途中で閉じるのを防ぐためで、囲みが無くなれば要らない。推論の一部が黒塗りになっても押せば読めるが、エスケープを残すと、コードの中にバックスラッシュがそのまま表示される |

## Design

### 確認済みの Discord の動作

2026-12-19 に、Container の中に Collapsible を置いたメッセージを REST API で送って確認した。

- Collapsible に付けた ID は、取得したメッセージにもそのまま残る。
- 中の Text Display の文字数は、外の Text Display と合わせて 1 メッセージ 4000 字の上限に数えられる。`label` と `description` は数えられない。
- 中の文章の UTF-8 のバイト数は、外の文章と合わせて、Discord の文書に無い上限（`MAX_TOTAL_BYTES_PER_MESSAGE` のコメントにある約 10KB）に数えられる。超えると HTTP 413 で拒否される。このとき Discord が示した大きさは、文章の合計より少し大きかった。`label` と `description` のバイト数も数えられると考えられるが、個別には測っていない。
- File を項目の中に置ける。
- Collapsible の無いメッセージを、編集で Collapsible のあるメッセージに変えられる。

上限の数え方は Collapsible の中でも外でも同じなので、1 ページに収める計算（`remainingPageBudget` と `reasoningReserve`）の考え方は変わらない。
`label` と `description` は短い固定の文なので、バイト数の予算には入れず、`MAX_TOTAL_BYTES_PER_MESSAGE`（9000）と実際の上限の差に収める。

### 変更対象ファイル

- `package.json`、`bun.lock`: discord.js を対応版に上げる（Renovate の PR で先に上がっていれば変更なし）
- `src/utils/chatContainerBuilder.ts`
  - `FittedReasoning` を、推論の文章（切った結果が短すぎて載せないときは無し）と、ファイルが要るかどうかの組にする。
  - `fitReasoning` と `reasoningReserve` から、見出しと黒塗りの記号の分の計算を除く。途中で切ったときの案内も Text Display から `description` へ移るので、その分も除く。黒塗りの記号を守るための `escapeSpoiler` と、切った後にエスケープの残りを取り除く処理も除く。
  - `addBadgeAndBody` で、推論の Text Display と File を 1 項目の Collapsible にまとめる。文章を載せないときは、File だけを入れる。
  - 見出しと案内が Text Display から無くなるので、文章が空になる場合を分ける。リンクの途中で切らないように戻した結果、何も残らなければ、文章を載せずに File だけを入れる。推論が空白だけのときは、Collapsible を置かない。
  - `MAX_TOTAL_BYTES_PER_MESSAGE` のコメントは、上限を超えたときの応答を HTTP 500 と書いているので、413 に直す。`chatContainerBuilder.test.ts` と `messageCreate.test.ts` の同じ記述も直す。
- `src/bot/events/explainCommand.ts`: `collectMessageText` は今、黒塗りの推論も発言の文章として集める。投稿者が Bot 自身の発言（対象のメッセージと返信先）では、目印の ID を持つコンポーネントを除く。
- `scripts/admin.ts`: `messageText` は `content` だけを集めるので、そのままでは推論の見出しと、途中で切ったという案内が出力から消え、推論と回答を見分けられなくなる。Collapsible の項目の `label` と `description` も出す。
- `scripts/e2e/scenarios.ts`: `reasoningProblems` を、モデル名の次に目印の ID の Collapsible があり、その中に推論の文章か `reasoning.md` があることの検査に変える。
- `scripts/preview/`: Collapsible と File を描画し（`payloadToMarkup.ts` は今、File を空文字にする）、見た目の指定と、推論のある返答の例を足す。`README.md` にある、描画できるコンポーネントの一覧も合わせる。
- `docs/e2e.md`: `reasoning` シナリオの説明にある「推論の TextDisplay」を合わせる。
- [画像生成の設計](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/image-generation/design.md)に書いてある、推論の分のコンポーネントの数え方と、`reasoning.md` の File を探す場所を合わせる。
- `tests/unit/` の `utils/chatContainerBuilder.test.ts`、`utils/discordMessageNormalizer.test.ts`、`bot/events/messageCreate.test.ts`、`bot/events/explainCommand.test.ts`、`scripts/e2eScenarios.test.ts`、`scripts/previewMarkup.test.ts`、`scripts/previewFixtures.test.ts` と、`messageText` のテスト

次の 2 ファイルは変更しない。

- `src/bot/events/streamingUpdater.ts`: `updateFinalMessages` は `fitReasoning` の結果をそのまま渡し、読むのはファイルが要るかどうかだけである。通常の返答と「解説する」は、どちらもこの関数で最後の表示を書くので、両方の表示が変わる。
- `src/utils/discordMessageNormalizer.ts`: 返答の本文を取り出す `extractComponentsV2ReplyBody` は、Container の直下にある Text Display だけを読むので、Collapsible の中の推論は本文に入らない。黒塗りの返答の推論は、今と同じく ID で除く。

推論が会話の本文にも「解説する」の入力にも入らないことを、Collapsible のある返答と黒塗りの返答の両方のテストで固定する。ほかの Bot が同じ ID を付けた文章は、「解説する」の入力に残ることも固定する。

## Tasks

- [ ] 対応版の discord.js が公開されたことを確認し、`status` を `in-progress` にする
- [ ] 推論を Collapsible で組み立て、切り詰めとファイルの添付を合わせる
- [ ] 「解説する」の入力から推論を除く
- [ ] 単体テスト、e2e の検査、プレビューを更新する
- [ ] 「推論表示」を無効にして `bun run e2e chat` を、有効にして `bun run e2e reasoning` を実行する（`reasoning` の条件は `docs/e2e.md` にある）
- [ ] 手動確認: PC とスマートフォンの Discord で、推論が閉じた状態で表示され、押すと開き、長い推論では `reasoning.md` を開ける
- [ ] `docs/changes/reasoning-collapsible/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- Collapsible に対応していない古い Discord クライアントで、推論の部分がどう表示されるかは確認していない。古いクライアントを用意する確認は求めず、この点は受け入れる。推論の表示は初期状態で無効なので、影響は有効にしたサーバーに限られ、問題があれば `/config` で無効にできる。

## 参照

- [Discord の変更ログ（2026-12-17）](https://docs.discord.com/developers/change-log.md)
- [Collapsible の仕様](https://docs.discord.com/developers/components/reference.md#collapsible)
