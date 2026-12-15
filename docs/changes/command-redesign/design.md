---
title: "コマンド体系の作り直し"
status: investigating
priority: medium
summary: "自分のこと（/account）、サーバーの設定（/config）、状態の閲覧（/status）に入口を分け、同じ情報や操作の入口を 1 つにする"
---

# コマンド体系の作り直し

## Why

コマンドが機能を足した順に並んでおり、同じ情報や操作に入口が複数ある。

- 今のモデルは `/model current` と `/status` の両方で見られ、モデルキャッシュの更新は `/model refresh` と `/status` のボタンの両方にある。
- 設定の値は `/status` に一覧で並ぶが、変えるのは `/config` である。モデルだけは `/config` ではなく `/model set` で変える。
- OpenRouter アカウントの接続は `/connect user|guild`、解除は別のトップレベルのコマンド `/disconnect user|guild`、状態の確認は `/connect status` で、自分の接続とサーバーの接続が同じコマンドに混ざっている。
- `/status` は、バージョンと残高に加えて全設定の一覧を 1 枚に載せている。

接続の操作の返信は、注意書きを改行でつないだ平文で、どれが状態でどれが注意かを読み分けにくい（`src/bot/events/connectHandler.ts`）。

## 依存 / 関連 change

- 連携: [設定階層化](../settings-hierarchy/design.md) — モデルの設定を `/model set <model> [scope]` としている。本 change は `/model <model>` に変えるので、同 change のスコープの指定は `/model <model> [scope]` になる。同 change の「自分の設定」のパネルは、本 change の `/account` に載せる
- 連携: [使用量の統計](../usage-stats/design.md) — `/stats` は本 change の分け方では「閲覧」にあたり、トップレベルのコマンドとして残す
- 連携: [会話の区切り](../conversation-boundary/design.md) — `/newtopic` は頻繁に使う操作なので、トップレベルのコマンドとして残す
- 連携: [Bot に自分の機能を知らせる](../bot-self-knowledge/design.md) — コマンドの一覧を `commandDefinitions` から作るので、本 change のコマンドに追従する

## Goals / Non-Goals

**Goals:**

- 同じ情報や操作の入口を 1 つにする
- 自分のことはすべて `/account`、サーバーの設定はすべて `/config`、状態の閲覧は `/status` に置く
- 接続の操作の返信を、見出し、状態、注意書きに分けて読みやすくする
- `/help` のコマンドの一覧を、手書きではなくコマンドの定義から作る

**Non-Goals:**

- 古いコマンド名を別名として残すこと。Discord のスラッシュコマンドに別名の仕組みは無く、同じ働きのコマンドを 2 つ登録すると一覧が増えて、本 change の目的に反する
- `/cron`、`/release-note`、右クリックメニュー（LLM 入力を見る）の中身の変更
- 設定の階層化（[設定階層化](../settings-hierarchy/design.md) が扱う）

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 入口の分け方 | 自分のこと（`/account`、本人だけに見える）、サーバーの設定（`/config`）、状態の閲覧（`/status`） | 利用者が「何を」したいかで入口が決まる。自分の接続とサーバーの接続は、操作できる人も影響を受ける人も違うので、同じコマンドに置かない |
| 操作の形 | パネル（ボタンと選択メニュー）を基本にし、スラッシュコマンドのオプションは入力の補完が要るものだけに使う | `/config` と `/cron` はすでにパネルである。サブコマンドは、利用者が入力欄で名前を覚えて打つ必要がある |
| モデル | `/model [model]` の 1 つにする。`model` を省くと今のモデルの詳細を表示し、指定すると変更する（管理者だけ） | モデルは数百件から選ぶので、補完のあるスラッシュコマンドのオプションが要る。選択メニューは 25 件まで、モーダルの入力欄には補完が無い。`current`、`set`、`list` を 1 つにまとめても、補完は失わない |
| モデルキャッシュの更新 | `/model refresh` と `/status` のボタンをやめる。補完と変更で見つからないモデルは、キャッシュを 1 回取り直してから判定する | キャッシュは 1 時間で取り直される（`src/services/modelService.ts` の `CACHE_TTL_MS`）。手で更新が要るのは、出たばかりのモデルを 1 時間以内に選ぶときだけで、そのときは見つからなかった時点で取り直せば足りる |
| モデル一覧への案内 | `/model` の表示に OpenRouter のモデル一覧へのリンクを置く | `/model list` はリンクを返すだけのコマンドである |
| 自分の接続 | `/account` のパネルに、自分の接続の状態、残額、「接続する」「接続を解除する」のボタンを置く | `/connect user`、`/connect status`、`/disconnect user` を 1 つにまとめる。状態を見てから操作する流れが 1 枚で済む |
| サーバーの接続 | `/config` の「管理」ページに、サーバーの接続の状態と「接続する」「接続を解除する」のボタンを置く | サーバーの接続は管理者の操作で、サーバー全体の支払いを変える。管理者の操作はすべて `/config` に置く |
| 自分の接続のコマンド名 | `/account` | 接続の状態の確認と解除も含むので、`/connect` は操作の一部しか表さない。`/me` は Discord に組み込みのコマンドがあり使えない |
| `/status` の中身 | バージョン、今のモデル、支払いに使うキー（サーバーのキーか Bot の既定のキー）と残額、このチャンネルの応答のしかた（メンションだけか自動応答か）、有効な機能の名前の一覧、定期実行の登録数。ボタンは「設定を開く」だけにする | 設定の値と変更は `/config` が持つ。`/status` は「この Bot が今どう動いているか」を 1 枚で見せる |
| `/help` | 使い方の説明と、コマンドの一覧をコマンドの定義から作って表示する | 今は一覧を手で書いており（`src/bot/commands/handlers.ts` の `help`）、コマンドを変えるたびに書き直しが要る |
| `/cron` の名前 | 変えない | `/schedule` は、Bot が作れる Discord のイベント（scheduled event）と取り違えやすい |
| 移行 | 起動時のコマンド登録が全コマンドを置き換えるので（`src/bot/commands/index.ts` の `registerCommands`）、古いコマンドはリリースの起動で消える。リリースノートに新旧の対応を書く | 別名を残さない理由は Non-Goals に書いた |
| 接続の返信の書き方 | 見出し（`###`）、状態は「**ラベル**: 値」の行、注意書きは小さい文字（`-#`）の箇条書き、OpenRouter のページへのリンクは名前付きのリンクにする | 状態、操作、注意の 3 種類が平文で並んでいるのが読みにくさの原因である |

## Design

### 新旧の対応

| 今 | 作り直した後 |
| --- | --- |
| `/help` | `/help`（一覧を定義から作る） |
| `/status` | `/status`（中身を絞る） |
| `/model current` | `/model` |
| `/model set <model>` | `/model <model>` |
| `/model list` | `/model` の表示にあるリンク |
| `/model refresh` | 廃止（見つからないときに自動で取り直す） |
| `/connect user`、`/connect status`、`/disconnect user` | `/account` のパネル |
| `/connect guild`、`/disconnect guild` | `/config` の「管理」ページ |
| `/config` | `/config`（「管理」ページにサーバーの接続を足す） |
| `/cron`、`/release-note`、右クリックメニュー | 変えない |

### `/account` のパネルの例

```text
### 自分の OpenRouter アカウント
**状態**: 接続済み
**残額**: $4.20（上限 $5.00）
[キー設定](…) ・ [利用ログ](…)
-# メンションへの返答は、そのサーバーの管理者が選んだモデルで自分のクレジットから支払われます。自動応答と定期実行には使われません。
[接続を解除する]
```

未接続のときは、注意書き（認可ページのリンクを他人に渡さない、キーの保存先、入出力ログ）と「接続する」ボタンを出す。
「接続する」を押した後の流れ（認可ページ、コードの貼り付け、コールバック）は今と同じで、表示だけを上の書き方にそろえる。

### 変更対象ファイル

- 修正: `src/bot/commands/model.ts` — サブコマンドをやめ、補完付きの省略できるオプション 1 つにする
- 新規: `src/bot/commands/account.ts`、削除: `src/bot/commands/connect.ts`
- 修正: `src/bot/commands/handlers.ts` — `help` の一覧を定義から作る。`modelCurrent`、`modelSet`、`modelList`、`modelRefresh` を `model` にまとめる
- 修正: `src/bot/events/connectHandler.ts` — 起点を `/account` のパネルと `/config` の「管理」ページのボタンにし、返信の書き方を変える
- 修正: `src/bot/events/interactionCreate.ts` — コマンド名の振り分け
- 修正: `src/utils/configPanel.ts` — 「管理」ページにサーバーの接続を足す
- 修正: `src/utils/statusMessage.ts` — 中身を絞る
- 修正: `src/services/modelService.ts` — 見つからないモデルでキャッシュを 1 回取り直す
- 修正: `scripts/preview/fixtures.ts` — `/account` のパネル、`/config` の「管理」ページ、`/status`、`/model` の表示を足す

## Tasks

- [ ] 設計の合意（Open Questions の各項目）
- [ ] `/model` をまとめ、見つからないモデルでキャッシュを取り直す
- [ ] `/account` のパネルと、`/config` の「管理」ページのサーバーの接続
- [ ] `/status` を絞り、`/help` の一覧を定義から作る
- [ ] `bun run preview` の画像で表示を確認する
- [ ] 手動確認: 開発 bot で `/account` から接続と解除ができること、`/config` の「管理」ページからサーバーの接続と解除ができること、`/model` の補完と変更、`/status` と `/help` の表示
- [ ] リリースノートに新旧の対応を書く
- [ ] `docs/changes/command-redesign/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- コマンドの名前が変わると、利用者が覚えていた呼び方は使えなくなる。Discord のクライアントは、コマンドの一覧の更新を受け取るまで古い一覧を出すことがあると推測しているが、確認していない
- `/status` を誰でも見られる発言として返すか、本人だけに見える返信にするか。今は誰でも見られる発言で、サーバーのキーの残額も載る
