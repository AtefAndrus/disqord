---
title: "画像生成"
status: in-progress
priority: medium
summary: "OpenRouter で画像を生成し、生成画像と生成ファイルを Discord の MediaGallery / File で表示する"
---

# 画像生成

## Why

会話の流れで「この内容の図を作って」と頼まれても、Bot はテキストしか返せない。
OpenRouter には画像生成の手段が複数あるが、どれを使っても、生成された画像を Discord のメッセージとして見せる仕組みが現在のコードに無い。
現在の返信は本文、推論の表示、footer を Components V2 の `TextDisplay` で組み立てており、添付は推論の全文を入れる `reasoning.md` の 1 件しか扱わない。

本 change は、画像の生成（producer）と、検証済みの生成物を `MediaGallery` / `File` として返信に組み込む割り付け（planner）を 1 つの release 単位として設計する。
割り付けだけを先に出しても生成物を作る側が無く、利用者から見える変化が無いためである。
planner は画像に限らない生成物を扱う形にし、[コード実行](../code-execution/design.md) が生成ファイルの表示に、[数式の画像](../math-rendering/design.md) が本文の途中の画像に再利用する。

## 依存 / 関連 change

- 連携: [コード実行](../code-execution/design.md) — 生成ファイルの表示に本 change の planner を使う
- 連携: [数式の画像](../math-rendering/design.md) — planner に「本文の位置に紐づく画像」を足す

## Goals / Non-Goals

**Goals:**

- 画像生成を有効にした guild で、モデルが必要と判断したときに画像を生成し、返信に画像として表示する
- producer の応答を、検証済みのバイト列、ファイル名、代替テキストを持つ内部の生成物（`ResponseArtifact`）へ正規化する
- 生成物ごとの失敗を警告として本文と一緒に表示し、1 件の失敗で回答全体を失敗にしない
- 本文、推論の表示、生成物、警告、footer を Discord の component 数と添付の上限に収める planner を作る
- 画像生成の費用を footer の費用と使用統計に含め、1 回の生成で作る画像の枚数に上限を置く

**Non-Goals:**

- 画像の編集（入力画像を参照する image-to-image）、動画と音声の出力
- 生成物の永続保存、再ホスト、履歴からの再取得
- 定期実行（`/cron`）と「解説」コマンドでの画像生成。どちらも client tool を使わない経路で動く
- OpenRouter の `openrouter:fusion` / `openrouter:advisor` / `openrouter:subagent`。複数モデルの比較は `/model` で切り替えて聞き直せば足り、上位や下位のモデルへの自動委譲は 1 回の返信の費用と使われるモデルを利用者から予測しにくくするため、採らない

**将来別 change 候補:**

- `/image <prompt>` のような、会話のモデルを介さない明示コマンド。本 change の producer と planner をそのまま使える

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| producer | 画像専用の Images API（`POST /api/v1/images`）を、client tool `generate_image` の handler から呼ぶ | 候補の比較は Design「producer の比較」。応答が base64 のバイト列を持つので外部 URL を取得せずに済み、呼び出し回数と費用を Bot 側で数えられる |
| 画像生成のモデル | サーバー、チャンネル、ユーザーの設定で決め、どこにも無ければ環境変数 `IMAGE_GENERATION_MODEL` のモデルを使う（[画像生成と文字起こしのモデルの選択](../media-model-selection/design.md)）。環境変数の既定は `meta/muse-image-2` | 費用と得意な絵柄がモデルごとに違う。環境変数の既定は、日本語の文字と 3 本の矢印の向きを指定した図を 5 つのモデルに 1 枚ずつ描かせて選んだ（Design「既定のモデル」） |
| 1 回の生成で作る枚数 | handler 1 回につき `n = 1`、1 回の生成（1 回の `runToolLoop()`）で最大 4 枚（定数）。枠は Images API を呼ぶ前に予約し、失敗しても戻さない。上限に達した後の呼び出しは生成せずに上限到達を tool の結果として返す | client loop の `MAX_TOOL_CALLS_PER_TURN` と `MAX_TURNS` だけでは 1 回の生成で 30 枚を超えうる。1 枚ずつ呼ばせると、上限の判定と失敗の切り分けが 1 枚単位になる。失敗の後にやり直させても、費用が枠を超えない |
| 有効化ゲート | `guild_settings.image_generation_enabled`（既定 0）と、環境変数 `IMAGE_GENERATION_ENABLED`（既定 `false`） | 1 枚ごとに課金されるので opt-in にする。環境変数は、料金や挙動が変わったときに guild の設定を触らずに止めるためのもの |
| 環境変数が無効なとき | 設定パネルにも `/status` にも項目を出さない。保存済みの guild の設定は変えない | 押しても効かないボタンを見せない |
| トグルの置き場所と認可 | 設定パネル（`/config`）の「機能」ページに、Web 検索と同じ 1 回の押下で切り替わる on/off の項目として置く。確認の 2 段は挟まない。認可は設定パネルのほかの項目と同じである。`/status` は「オンになっている機能」に名前を出す | 課金を伴う点は Web 検索と同じで、外部へのデータの持ち出しは会話のモデルへの送信の範囲を超えないので、有効化の前に読ませる確認文が要らない |
| tool を載せる条件 | 2 つの有効化ゲートが有効で、モデルの `supported_parameters` に `tools` があるとき。会話履歴の設定には依存しない | 既存の Discord 操作や定期実行の tool と同じ条件である |
| 支払い | 会話の返答と同じ API キー（`ctx.payer`）で Images API を呼ぶ | 自分のアカウントを接続した利用者の返答だけ、画像の費用が Bot の既定のキーに付くことを防ぐ |
| tool の結果としてモデルへ返す内容 | 成否と、成功なら「画像は返信に添付される。本文に URL やファイル名を書かない」旨。画像そのものと URL は返さない | モデルが本文に URL や base64 を書き写す経路を作らない。画像をモデルに見せると入力トークンの費用が増える |
| 生成物の境界 | producer は検証済みのバイト列だけを `ResponseArtifact` にする。planner と描画は URL、data URL、base64 文字列を受け取らない | 出所を失った共通層では、取得先の検証やサイズの強制を producer ごとに適用できない |
| 形式 | magic byte で PNG / JPEG / WebP / GIF を判定し、それ以外（SVG を含む）は失敗とする。応答の `media_type` は使わない | `media_type` は省略されうる（OpenAPI 定義の `ImageGenerationResponse`）。拡張子と中身が食い違うと Discord が画像として表示しない |
| 1 枚の上限 | decode 後 8 MiB（定数）。decode の前に、encoded の長さでも確認する。応答の本文は 32 MiB で読むのを打ち切る | 3 枚までが 1 メッセージの添付の合計に収まる。応答には画像のほかに `image_edit_details`（実測で画像より大きい場合があった）が入るので、本文の上限は画像の上限より大きく取る |
| 代替テキスト | 生成に使ったプロンプトを、省略記号を含めて UTF-16 code unit で 1024 以内に収まるよう、code point の途中で切らずに切り詰める | `MediaGallery` の item の description は最大 1024 文字で、超えると message の送信や編集全体が失敗する。`@discordjs/builders` の検証は `string.length` で数える |
| ファイル名 | `img_<requestId>_<連番>.<拡張子>` の ASCII 名にする | 同名の添付による `attachment://` 参照の衝突を防ぐ。会話の窓が読み戻すときに、数式の画像（`math_`）と見分ける |
| ストリーミング中の表示 | 本文の更新は今のまま続け、画像は回答の確定時に最後のページへ添付する | 途中のページ編集のたびに画像を再アップロードすると、通信量と rate limit の消費が増える |
| 空の本文 | 本文が空で生成物があるときは、本文の `TextDisplay` を置かない。両方が空のときは今の「（応答なし）」を出す | 画像だけを返した回答に「（応答なし）」と表示しない |
| 警告の表示 | footer の前に専用の `TextDisplay` を置く。文言は Bot が決めた固定の文だけで組み立て、種類ごとに 1 行、件数を添える（例: 「画像を 2 枚生成できませんでした」）。警告の文字数とバイト数は、footer と同じく 1 メッセージの予算から先に差し引く | API のエラー本文やモデルが作った文字列を載せないので、escape と長さの上限が要らない。`TextDisplay` を分けても 1 メッセージの予算は本文と共有なので、差し引かずに足すと上限を超える |
| 自動の再試行との関係 | `generate_image` が 1 回でも呼ばれた生成では、Web 検索の失敗時の再試行とツイート画像を外した再試行をしない | 再試行はループ全体をやり直すので、枚数の上限と費用を 2 回分使う。ほかの client tool と同じく `clientToolInvoked` に加える |
| 停止とエラー | 停止、エラー、期限切れで終わった生成では画像を表示しない。課金された費用は使用統計に残す | 利用者が止めた返信に後から画像を足さない |
| 会話の窓 | bot の返答を読み戻すとき、`img_` で始まるファイル名の `MediaGallery` の項目を、`[生成した画像: <description>]` の 1 行として本文の位置に入れる | 今は `TextDisplay` と `Separator` だけを読むので、画像だけの返答は空になり、「さっきの絵を夜にして」と頼まれたモデルが、何を描いたかを知らない |

## Design

### producer の比較

OpenRouter から画像を得る方法は 3 つあり、どれも OpenAPI 定義（`https://openrouter.ai/openapi.json`）と docs に記載がある。

| 方法 | 画像の受け取り方 | Bot 側の制御 | 採否 |
| ---- | ---------------- | ------------ | ---- |
| (a) server tool `openrouter:image_generation` を `tools` に載せる | output item `OutputImageGenerationServerToolItem`（`imageUrl` / `imageB64` / `result` などは任意）。docs ではモデルへの tool の結果は `{ status: "ok", imageUrl }` | 回数を縛る `parameters` が無い。実行はリクエスト直下の `max_tool_calls` の 1 ステップを消費する | 採らない |
| (b) Images API `POST /api/v1/images` を client tool から呼ぶ | `response_format` を省くと、応答の `data[0].b64_json` に base64 が入る。`usage.cost` に費用が入る | handler の呼び出しごとに Bot が枚数と費用を数えられる | 採る |
| (c) Responses API の `modalities: ["text", "image"]` | output item `image_generation_call` の `result` に base64 | 会話のモデル自身が画像を出力できる場合に限られる | 採らない |

(a) を採らない理由は 3 つある。
1 つ目は、画像が URL で返りうることである。
Bot がその URL を取得するには、取得先の origin の allowlist、redirect ごとの宛先の再検証、private や loopback への接続の拒否（SSRF 対策）が要るが、許可すべき origin は docs に書かれていない。
2 つ目は、モデルに URL が渡ることである。
モデルがその URL を本文に書き写すと、期限付きの URL が返信に残る。
3 つ目は、回数の制御である。
`max_tool_calls` は Web 検索などのほかの server tool と共有され、画像の枚数だけを縛る手段は無い。

(c) を採らない理由は、会話のモデルが画像出力に対応している場合にしか使えないことである。

(b) の短所は、会話のモデルが function calling に対応していないと使えないことと、tool の往復で 1 ターン増えることである。
既存の client tool が同じ条件で動いているので受け入れる。

### 既定のモデル

2026-12-22 に、`GET /api/v1/images/models` にあるモデルから、1 枚の費用が低い 5 つを選び、同じ日本語のプロンプト（TCP の 3 ウェイハンドシェイクの図、16:9）で 1 枚ずつ生成した。
どの応答も HTTP 200 で、`data[0].b64_json`、`data[0].media_type`、`usage.cost` を持っていた。

| モデル | 費用（ドル） | 時間（秒） | 形式 | 日本語の文字 | 矢印の向き |
| ------ | ------------ | ---------- | ---- | ------------ | ---------- |
| `meta/muse-image-2` | 0.010 | 6.2 | WebP | 正しい | 正しい |
| `black-forest-labs/flux-3-image-klein` | 0.009 | 6.2 | JPEG | 正しい | SYN-ACK が逆 |
| `bytedance-seed/seedream-5-0-flash` | 0.018 | 17.4 | JPEG | 正しい | ACK が逆 |
| `qwen/qwen-image-2.1-turbo` | 0.0184 | 11.8 | PNG | 正しい | 正しい |
| `google/gemini-3.1-flash-lite-image` | 0.034 | 3.9 | JPEG | 正しい（見出しの一部が重複） | 正しい |

各モデル 1 枚だけの比較なので、品質の順位としては弱い。
既定は、図が正しく描けたもののうち最も安い `meta/muse-image-2` にする。
このモデルの料金は、解像度によらず 1 枚 0.01 ドルの定額である。
`quality` と `resolution` は送らない。
対応する値がモデルごとに違い、別のモデルを選んだときに 400 になりうるためである。

### 変更の全体像

```text
messageCreate
  → chatService.generateChatResponse()
      2 つのゲートとモデルの tools 対応を確認 → その生成だけの ImageGenerationSession を tool の context に入れる
  → runToolLoop()
      モデルが generate_image を呼ぶ
        → session: 枠を予約 → POST /api/v1/images（n = 1）→ サイズと magic byte を検証 → ResponseArtifact を積む
        → モデルへは成否だけを返す
  → generateChatResponse() が返る（artifacts、warnings、画像の費用を足した usage）
  → messageCreate の最終描画
      planner が、本文のページ、推論の表示、生成物、警告、footer を割り付ける → 各ページを送信または編集
```

### producer（`generate_image`）

- 引数は `prompt`（1〜4000 文字）と、任意の `aspect_ratio`（`1:1`、`16:9`、`9:16`、`4:3`、`3:4`、`3:2`、`2:3`）とする
- 生成ごとの状態（枠、生成物、失敗の数、費用）は `ImageGenerationSession` が持つ。`CronToolSession` と同じく、`IToolContext` のフィールドとして handler に渡す。registry の `IToolHandlerResult` は変えない
- `POST /api/v1/images` は、会話と同じ `OpenRouterClient` のメソッドとして足し、接続先、認証、タイムアウト、HTTP エラーの分類を共有する。`{ model, prompt, n: 1, aspect_ratio? }` だけを送る
- tool の timeout は上限の `MAX_TOOL_TIMEOUT_MS`（120 秒）にする。`signal` は停止ボタンと tool の timeout に従う
- 失敗（HTTP エラー、上限超過、検証の失敗、`b64_json` が無い応答）は、モデルへは固定の失敗のコードを返し、利用者には警告として件数を表示する。詳細はログに出し、プロンプトは出さない
- 応答の `usage.cost` は、生成物の検証に失敗した場合も費用に足す。応答に費用が無い場合は、その返信の費用を「不明」として扱う（使用統計の `usage_complete` を 0 にする）

### 内部の型

```ts
export interface ResponseArtifact {
  kind: "image" | "file";
  bytes: Uint8Array;
  /** その返信の中で一意な ASCII 名 */
  filename: string;
  /** MediaGallery の description。UTF-16 で 1024 以内 */
  description?: string;
}
```

`generateChatResponse()` の結果に `artifacts: ResponseArtifact[]` と `warnings: string[]` を足す。
`runToolLoop()` の結果の型は変えない。

### planner（`src/utils/responseLayoutPlanner.ts`）

planner は純粋な関数で、本文のページ（分割済み）、推論、生成物、警告、footer の metadata を受け取り、メッセージごとの計画の列を返す。
1 つの計画は、`ContainerBuilder` と、そのメッセージで送るファイルの列を持つ。

守る制約は次のとおりである。
component の数と添付の件数は 2026-12-22 に Discord の API で実測した。

- 1 メッセージの component は、Container 自身と入れ子を含めて合計 40 個まで（Container の子が `TextDisplay` だけなら 39 個まで通り、40 個で `COMPONENT_MAX_TOTAL_COMPONENTS_EXCEEDED` になった）。Container の子の数だけに掛かる別の上限は無かった
- `MediaGallery` の item は 1〜10 個
- 添付は 1 メッセージ 10 件まで（11 件で 400 になった）
- 1 リクエストの合計は 25 MiB まで（Discord の API リファレンス）。multipart の境界と JSON の分を残し、ファイルの合計を 24 MiB までにする

1 ページの Container が使う component の数は、`---` の区切り、推論の表示、footer の有無で変わるので、planner はページごとに実際の数を数える。
生成物は最後のページの本文の後、警告と footer の前に置く。
画像は 1 つの `MediaGallery` にまとめ、`file` の生成物は 1 件ずつ `File` で置く。
最後のページの残りの枠（component、添付の件数、合計バイト数）に収まらない分は、続くメッセージへ送る。
その場合、footer と警告は列の最後のメッセージに置き、ページ番号の総数にも続くメッセージを数える。
続くメッセージを作る関数は、[コード実行](../code-execution/design.md) が結果の添付に単独で使えるように分けておく。

### 送信と編集

2026-12-22 に、`MediaGallery` と `File` を付けた V2 メッセージを REST で編集して、次のことを確認した。

- 同じファイル名のファイルを付けて編集すると、古いファイルが新しいファイルに置き換わり、重複しない
- `attachments` を省き、新しいファイルも付けずに `attachment://<前と同じ名前>` を参照すると、前のファイルがそのまま残る
- component が参照するファイルは、メッセージの `attachments` に入らない（空の配列になる）
- `attachments` に component の `attachment_id` を列挙して残そうとすると、`attachment://` の参照が見つからず 400 になる
- `attachments: []` を渡し、参照を外すと、ファイルは消える

このため、ページを書くときは毎回、そのページのすべてのファイルを付けて送る。
残す添付の列挙と、編集の後にファイルの反映を確認する手順は持たない。
`toComponentsV2EditPayload` の今の契約（files があれば付け、無ければ `attachments: []` で消す）はそのまま使える。

生成物を含むページの送信か編集を Discord が 4xx で拒否したときは、そのページを、`reasoning.md` を含む添付なしで 1 度だけ作り直し、「画像を表示できませんでした」の警告を足して書く。
4xx 以外の失敗（接続の切断など）は、届いたかどうかが分からず、新しいメッセージの再送は重複を作りうるので、今と同じく致命的エラーの後始末に進む。

### footer と使用統計

画像の費用は、会話の `usage.cost` に足して `Cost:` に出し（費用の一部が分からないときは `Cost:` を出さない）、生成した枚数と画像のモデルを `Images: N (<モデル>)` として足す。
足し算は `generateChatResponse()` が結果を組み立てるときに行い、使用統計の `cost` にも同じ合計を記録する。

### DB と設定

```sql
ALTER TABLE guild_settings ADD COLUMN image_generation_enabled INTEGER NOT NULL DEFAULT 0;
```

| 変数 | 既定 | 用途 |
| ---- | ---- | ---- |
| `IMAGE_GENERATION_ENABLED` | `false` | 機能全体の有効化 |
| `IMAGE_GENERATION_MODEL` | `meta/muse-image-2` | サーバー、チャンネル、ユーザーのどこにも選ばれていないときに、画像生成に使うモデル |

### 変更対象ファイル

- 新規: `src/llm/tools/generateImage.ts` — client tool `generate_image`
- 新規: `src/services/imageGenerationSession.ts` — 枠、検証、生成物と費用の収集
- 新規: `src/utils/responseLayoutPlanner.ts` — component 数、添付、警告の割り付け
- 修正: `src/llm/openrouter.ts` — Images API の呼び出し
- 修正: `src/types/index.ts` — `ResponseArtifact`、guild の設定、footer の `usage`
- 修正: `src/llm/tools/registry.ts` — `IToolContext` のフィールド
- 修正: `src/services/chatService.ts` — tool の有効化条件、再試行の抑止、費用の合算、結果への追加
- 修正: `src/utils/chatContainerBuilder.ts`、`src/bot/events/streamingUpdater.ts`、`src/bot/events/messageCreate.ts` — planner に従った最終描画
- 修正: `src/utils/discordMessageNormalizer.ts` — 生成した画像の読み戻し
- 修正: `src/utils/configPanel.ts`、`src/bot/events/configPanelHandler.ts`、`src/utils/statusMessage.ts`、`src/services/settingsService.ts`、`src/db/` — 設定
- 修正: `src/config/envVars.ts`、`src/config/index.ts`、`src/index.ts` — 環境変数と登録
- 修正: `scripts/preview/`、`scripts/e2e/`

## Tasks

- [x] Images API の応答の形を実 API で確認する
- [x] `IMAGE_GENERATION_MODEL` の既定を決める
- [x] 編集のときの添付の扱いと、component の数の上限を Discord で確認する
- [x] `generate_image` と `ImageGenerationSession`（枠、サイズ、magic byte、失敗の警告、費用）とテスト
- [x] planner（component の数、`MediaGallery` の 10 件、添付 10 件、合計サイズ、`reasoning.md` との同居、区切り線の数、警告の予算、続くメッセージ）とテスト
- [x] 最終描画の送信と編集、4xx で拒否されたときの作り直しとテスト
- [x] `guild_settings` の列、設定パネル、`/status`、環境変数
- [x] footer と使用統計の費用の合算、`Images:`
- [x] 会話の窓での生成した画像の読み戻し
- [x] `bun run preview` の fixture（画像 1 枚、続くメッセージ、警告あり、推論の添付と同居、画像だけの返答）
- [x] e2e シナリオ `image-generate`。名前を指定したときだけ実行する（1 回ごとに画像の費用がかかる）
- [x] README に費用とトグルを追記
- [ ] 手動確認: 実クライアントで、生成した画像が返信に表示されること
- [ ] `docs/changes/image-generation/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **function calling に対応しないモデル**: そのモデルを選んだ guild では、画像生成を有効にしていても効かない。Discord 操作など既存の client tool と同じ扱いで、設定パネルでは示さない
- **無料モデル限定の guild**: 画像生成のトグルは Web 検索と同じく独立に効く。無料モデル限定でも、有効にすれば 1 枚ごとに費用がかかる
- **生成物の寿命**: 永続保存しないので、Discord のメッセージが消えれば画像も消え、再表示できない

## 参照

- [OpenRouter Image Generation（Images API）](https://openrouter.ai/docs/guides/overview/multimodal/image-generation.md) — `POST /api/v1/images`、モデルの一覧、費用
- [OpenRouter Image Generation Server Tool](https://openrouter.ai/docs/guides/features/server-tools/image-generation.md) — `openrouter:image_generation`
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `ImageGenerationRequest` / `ImageGenerationResponse`
- [Discord Components Reference](https://docs.discord.com/developers/components/reference) — `MediaGallery`、`File`
- [Discord Edit Message](https://docs.discord.com/developers/resources/message#edit-message)
