---
title: "音声メッセージの文字起こしと動画の入力"
status: implemented
priority: medium
summary: "Discord の音声メッセージと音声ファイルを OpenRouter の文字起こしでテキストにしてモデルに渡し、動画の添付は動画に対応したモデルに渡す"
---

# 音声メッセージの文字起こしと動画の入力

## Why

画像と PDF しか扱えない bot は、音声メッセージ、音声ファイル、動画を添付した発言に、答えずに「サポート外の形式です」と返す（「解説する」では、それらの添付を無かったものとして扱う）。
スマートフォンで話しかけたい人や、録音や動画について聞きたい人は、内容を自分で文字にするしかない。
OpenRouter には、サーバーのモデルとは別に音声を文字にする文字起こしの API（`POST /api/v1/audio/transcriptions`）があり、動画は動画に対応したモデルへ直接渡せる。
これらを使い、音声と動画の添付にも答えられるようにする。

音声と動画は別の PR で実装し、同じ folder で進める。
音声は、サーバーのモデルによらず使え、自動応答チャンネルで音声メッセージにエラーを返す動作を直せるので、先に実装する。
動画は、動画に対応したモデルを選んだサーバーでしか使えないので、後に実装する。

## 依存 / 関連 change

- 連携: [自動応答チャンネルで続けての発言をまとめて判定する](../reply-message-batching/design.md) — まとめた発言の音声は、発言ごとに文字起こしする。判定と生成への渡し方は、そちらの「断片の音声」にある
- 連携: [自動応答の返答判定の再調整](../reply-gate-retuning/design.md) — 返答判定は、音声メッセージの文字起こしを本文として受け取る。判定の例に音声メッセージを足すかは同 design の評価の対象になる
- 連携: [生成中に実行中のツール名を出す](../tool-progress-display/design.md) — 文字起こしは生成の前に時間がかかるので、その間の表示を合わせる
- 連携: [設定階層化](../settings-hierarchy/design.md) — 本 change は guild の設定を 1 つ足す
- 連携: [推論を折りたたみで表示する](../reasoning-collapsible/design.md) — 文字起こしを返答に表示することになったら、同じ Collapsible に入れられる（将来別 change 候補）

## Goals / Non-Goals

**Goals:**

- 音声メッセージと音声ファイルを文字起こしし、その文字をモデルへの入力にする。
- 動画の添付を、動画に対応したモデルへ渡す。対応しないモデルでは、画像と同じく理由を示して断る。
- 会話の窓にある過去の音声と動画を、`view_attachment` で開ける。
- 文字起こしの費用を、返答と同じ支払い元に課金し、footer と使用量の記録に出す。

**Non-Goals:**

- 話し声でない音（音楽、効果音）を理解すること。文字起こしは話し言葉を文字にするもので、それ以外の音の内容はモデルに届かない。
- YouTube などの URL の先の動画を読むこと。対象は Discord の添付だけである。
- ボイスチャンネルの音声を聞くこと。
- bot が音声で返答すること。

**将来別 change 候補:**

- 音声に対応したモデルへの `input_audio` の直接入力 → 音楽や話し方を聞かせたい要望が出てから、別 change として扱う。
- 文字起こしを返答に表示すること → 別 change として扱う。

## Decisions

### 音声

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 音声の渡し方 | 文字起こしの API で文字にしてから渡す。`input_audio` は使わない | サーバーのモデルが音声に対応するかによらず使える。文字になれば、返答判定、会話の窓、`view_attachment` の予算の見積もりがそのまま使える。`input_audio` は音声に対応したモデルでしか使えず、音声のトークン数を bot が見積もれない |
| 文字起こしのモデル | サーバーごとに選べる。選んでいなければ、コードに書いた既定の `microsoft/mai-transcribe-2.5` を使う（[画像生成と文字起こしのモデルの選択](../media-model-selection/design.md)）。会話のモデルの設定とは関係させない | 既定のモデルは、12 モデルを日本語の録音で比べ、意味の誤りが無く、`zdr` の指定で使え、技術の用語と数の表記が読みやすかった（Design の「文字起こしのモデルの比較」） |
| 録音の保持 | 環境変数 `TRANSCRIPTION_ZDR_REQUIRED` が `true`（既定）なら、文字起こしのリクエストに `provider: { zdr: true }` を付ける | 録音には話した人の声と、周りの人の声が入る。料金が約 1/8 で精度が同等のモデルもあったが、`zdr` の指定では使えなかった。既定では、事業者に録音を残さないことを、料金の差より優先する |
| 有効化の設定 | `/config` の「機能」に「音声の文字起こし」を足し、`guild_settings.transcription_enabled`（既定 0）で切り替える | 文字起こしは 1 回ごとに課金され、録音を外部の事業者へ送る。常に有効にすると、自動応答チャンネルのあるサーバーで、更新した時点から音声メッセージごとに課金が始まる |
| 支払い元 | 返答と同じ支払い元の API キーで呼ぶ。`view_attachment` で開く過去の音声も、その返答の支払い元で呼ぶ | 支払い元は返答ごとに決まっており、文字起こしは返答を作る作業の一部なので、別の支払い元を作らない |
| 無料モデル限定のサーバー | 文字起こしをしない。音声の添付には、無料モデル限定のため文字起こしできないことを返す | 有料の判定モデルを使う返答判定とリアクションの判定も、無料モデル限定のサーバーでは動かさない |
| 今の発言を文字起こしする時点 | `createPending` で返答の記録を作った後に行う。返答判定の無い経路では、ほかの添付の取得とモデルの画像対応の確認も先に済ませる | 同じ発言のイベントが 2 度届いても、`createPending` が 2 度目を止めるので、普段は二重に課金されない（例外は Risks の「二重の課金」）。課金の後に別の理由で断る場合も減る |
| 返答判定との順序 | 返答判定のある自動応答チャンネルでは、判定の前に文字起こしし、判定には文字起こしを本文として渡す。ほかの添付のうち、形式、大きさ、長さで断ると分かるものがあれば、文字起こしをしない。PDF は合計の上限（40 MB）も見る | 音声メッセージは本文が空なので、文字にしなければ判定できない。この順序では、bot が答えない音声も事業者へ送られ、課金される。これは設定の説明で示し、有効にするかを管理者に委ねる |
| 判定の前に文字起こしが失敗したとき | 添付の表記だけで判定し、返答すると決まったときだけ失敗の理由を返す | bot に向けたものでない音声に、エラーの返信を付けない |
| 文字起こしの失敗 | 今の発言の文字起こしが 1 つでも失敗したら、残りを文字起こしせず、理由を示して答えない | 音声メッセージは文字起こしが唯一の内容なので、失敗したまま答えると、発言を読まずに答えることになる。ほかの添付の失敗も同じ扱いである |
| 複数の音声 | 1 つの返答の中では 1 本ずつ順に処理する | 12 本を同時に送ったとき、残高があっても一部が 402 になった |
| 投稿できないチャンネル | bot にチャンネルの閲覧と送信（スレッドではスレッドでの送信）の権限が無ければ、文字起こしも返答もしない。ログに記録する | 返答を投稿できないのに、録音を事業者へ送り、費用をかけることになる |
| 文字起こしの 429 | その文字起こしの失敗として扱い、会話のモデルへのリクエストの待ち時間には反映しない | client は API キーごとに 1 つなので、反映すると、同じキーを使うほかのサーバーの返答まで止まる。画像生成と同じ扱いである |
| 長さの上限 | 5 分。`duration_secs` が上限を超えたら、ダウンロードせずに断る | 上流の事業者は 1 リクエスト 60 秒で時間切れになり、文字起こしの間は返答が始まらない。この 2 点から決めた値で、測った値ではない。長い録音は測っていない |
| 大きさの上限 | 1 つの音声につき 8 MiB。長さが分かるかによらず掛ける | 192 kbit/s の 5 分の音声（約 7.2 MB）が収まる。`duration_secs` の無いファイルではこれが唯一の上限になる。API の文書にある 25 MB は、低いビットレートでは数時間の録音になり、base64 にすると約 33 MB をメモリとリクエストに置くので採らない |
| 音声の送り方 | bot が Discord の CDN からダウンロードし、JSON の `input_audio`（`data` に base64、`format` に `content_type` から決めた形式）で送る | URL での指定は、対応する事業者が限られる。bot がダウンロードすれば、ホスト、MIME、大きさの確認（`downloadDiscordAttachment`）を画像と PDF と同じコードで行える |
| 言語 | `language` を送らない | 省略すると自動で判定される（openapi.json の `STTRequest`）。bot はどの言語のサーバーでも動く |
| モデルへの渡し方 | 今の発言の本文の後に、`[音声メッセージ 13 秒の文字起こし]` の見出しを付けた文として、利用者の発言の中に入れる。音声ファイルでは `[音声 "<ファイル名>" 13 秒の文字起こし]` とする。文字が空なら `（話し声を聞き取れなかった）` と書く | 話した内容は利用者の発言である。見出しがあれば、書かれた文ではなく聞き取った文で、誤りがありうることをモデルが考慮できる。無音の録音は成功として空の文字が返るので、空であることも伝える |
| 返答への文字起こしの表示 | 表示しない | 文字起こしは利用者の発言の内容で、返答の一部ではない。表示すると、1 ページに収める計算の予算を返答と分け合うことになる |
| 過去の音声 | `view_attachment` で開くと文字起こしを返す。結果は返答の間だけメモリに置き、DB に保存しない | 会話の本文は DB に保存せず、応答のたびに Discord から読む方針に合わせる。返答をまたぐと、開くたびに課金される |
| まとめた発言の音声 | 発言ごとに文字起こしし、結果を発言 ID と添付 ID の組で 1 つの返答の間だけ持つ | 判定のために得た前の発言の文字起こしを、もう一度課金されずに生成へ渡せる。どの発言の音声かも、本文と並べて示せる |
| 使用量の記録 | 返答の `usage_logs` の行に `transcription_seconds` と `transcription_cost` の列を足し、集計の費用に `transcription_cost` を加える。返答判定が答えないと決めた発言の分は記録しない | 文字起こしだけの行を作るには `source` の CHECK 制約に値を足す必要があり、SQLite では表を作り直すことになる。列を足す方式では、モデルごとの集計で、文字起こしの費用が返答のモデルに数えられる。返答判定のモデルの費用も `usage_logs` に記録していない |
| 費用が分からない文字起こし | `transcription_cost` を NULL にし、その行を `usage_complete = 0` にする。`usage.seconds` が無いときは `duration_secs` を使い、それも無ければ `transcription_seconds` を NULL にする | `STTResponse` で必須なのは `text` だけである。OpenRouter がエラーの状態コードを返したときは、応答に費用が無いので課金なしとして扱い（実際に課金されないかは未確認）、時間切れや切断のように課金されたか分からない失敗は、費用が分からないものとして扱う。集計は `usage_complete = 0` の行の費用を合計から除き、件数を示す |
| footer の表示 | 「LLM 詳細表示」の `Cost` に文字起こしの費用を含め、`Audio: 13s`（切り上げ）を足す。返答、画像生成、文字起こしのどれかの費用が分からないときは、`Cost` を出さない | 利用者が払う額は返答と文字起こしの合計である。`Cost` だけでは、高くなった理由が音声にあると分からない。分かった分だけを出すと、合計に見える。モデルが費用を返さないときの footer も `Cost` を出さない |
| ログ | 文字起こしの機能からは、録音も文字起こしの文も出さない。失敗のログはエラーの種類と状態コードだけにする | 事業者のエラーの文には、話した内容が引用されうる。文字起こしの文は、モデルに渡した後は発言の文と同じ扱いになる。モデルが作った Web 検索の検索文や、返答のモデルの上流のエラー文に含まれて、ログに出ることはある。開発時に使う `scripts/e2e/preload.ts` は、モデルへの入力をそのまま出力する |

### 動画

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 動画の渡し方 | サーバーのモデルの `input_modalities` に `video` があるときだけ、`input_video` の `video_url` に base64 の data URL を入れて渡す。無いときは、画像と同じく「モデル非対応」を返す | Discord の添付の URL を渡しても、Google の AI Studio は YouTube の URL しか受け付けず、Vertex は URL を受け付けない（Video Inputs の guide の Provider-Specific Video URL Support） |
| 動画の `processing` | 送らない | `processing` は Google の Gemini だけが使い、送らなければ Gemini の既定が使われる。`agentic` は動画を見て回った手順を暗号化した推論の item で返し、続きの turn で送り返さないと動画の文脈が失われる。bot が推論の item を送り返すのは 1 つの返答の中だけである |
| 動画の大きさの上限 | 1 ファイル 20 MB とし、PDF と合わせて 1 発言 40 MB とする。超えたらダウンロードせずに断る | base64 にすると約 4/3 倍になり、bot のメモリとリクエストを占める点が PDF と同じである。20 MB は base64 で約 27 MB になり、client tool の結果の上限（`MAX_TOOL_RESULT_PART_BYTES`、32 MiB）に収まる。OpenRouter が受け付けるリクエストの大きさの上限は確認していない |
| 動画の設定 | 足さない。動画に対応したモデルを選んだサーバーで使える | 画像と PDF と同じく、会話のモデルの入力として返答の費用に含まれ、別の事業者や別の料金は生じない |
| 対応を判定できないモデル | 今の発言の動画はそのまま渡し、`view_attachment` では開かない | 画像と同じ扱いである。モデルの情報を取得できないときに、動画に対応するモデルでも断ってしまうことを避け、断るかは OpenRouter に任せる |
| MOV の形式名 | `video/quicktime` の添付を `video/mov` として送る | IANA に登録された MOV の MIME は `video/quicktime` だが、Video Inputs の guide が挙げる名前は `video/mov` である |
| 「解説する」の動画 | 対象の発言に動画があり、モデルが動画に対応しなければ、本文があっても「モデル非対応」を返す | 画像と同じ扱いである。動画を読まずに本文だけを解説すると、動画も見たうえでの解説に見える |
| 動画のトークン数の見積もり | 1 本 40,000 token の固定値にする | 動画の長さは Discord から分からないことがあり、大きさからもトークン数は決まらない。60 秒の 1280x720 の実測の最大（36,242 token）が収まる値である。見積もりを超える動画は、文脈の長さの超過からの回復（ツールの結果を落として答え直す）に任せる |
| ツールの結果の動画を受け付けないモデル | 事前に除かず、返答をエラーで終える | 画像を返せないモデルと同じ扱いである。`input_modalities` では、動画をツールの結果として受け付けるかは分からない。モデルの一覧をコードに持つと、モデルの更新のたびに直すことになる |

## Design

### 音声メッセージの表し方

Discord の文書（Message Resource の Voice Messages、2026-12-20 に読んだ）による。

- 音声メッセージは `IS_VOICE_MESSAGE`（`1 << 13`）の flag を持つメッセージである。
- 添付は音声 1 つだけで、本文、スタンプなどは付かない。編集できない。
- 添付には `duration_secs`（秒、小数）と `waveform`（波形の標本を base64 にしたもの）が付く。
- 2023-04-14 の時点で、クライアントは 1 チャンネル、48 kHz、32 kbps の Opus を Ogg に入れてアップロードする。形式は予告なく変わりうる。

bot は、添付に `waveform` があることで音声メッセージを見分ける。
添付だけで見分けられるので、メッセージの flag は会話の形に写さない。
音声メッセージでない音声ファイルや動画に `duration_secs` が付くかは確認していない。

### 音声メッセージが bot に届く場面

音声メッセージには本文が無いので、bot をメンションできない。
bot が答えるのはメンションのある発言と自動応答チャンネルの発言なので、音声メッセージが今の発言として届くのは、自動応答チャンネルに送ったときと、bot の返答への返信として @ の通知をオンにして送ったときである（返信として送れることと、通知をオンにした返信に bot が答えることは、2026-12-23 にスマートフォンのクライアントで確認した）。

メンションのある発言からは、会話の窓にある過去の音声メッセージを `view_attachment` で開く。
「さっきの音声メッセージは何と言っていた」という依頼がこれに当たる。
音声ファイルは、本文でメンションした発言に添付できるので、今の発言としても届く。

### 文字起こしの API

openapi.json と Speech-to-Text の guide（どちらも 2026-12-20 に読んだ）、および 2026-12-22 の実測による。

- リクエストは `{ model, input_audio: { data, format }, provider: { zdr: true } }` である。`TRANSCRIPTION_ZDR_REQUIRED` が `false` なら `provider` を付けない。`data` は base64 で、data URL ではない。
- 応答は `text` と `usage`（`seconds`、`cost` など）である。
- guide が挙げる形式は `wav`、`mp3`、`flac`、`m4a`、`ogg`、`webm`、`aac` で、受け付ける形式は事業者ごとに違う。採用したモデルで確認したのは Ogg の Opus だけで、ほかの 6 つは未確認である。受け付けない形式では HTTP のエラーになり、文字起こしの失敗として理由を返す。
- 5 秒の無音には、HTTP 200 と空の `text` が返り、費用がかかった。音声でないデータには HTTP 400 が返った。

### 文字起こしのモデルの比較

2026-12-22 に、OpenRouter の音声合成で作った日本語の録音 3 本（くだけた話し言葉 14 秒、技術の用語 13 秒、数と日付 13 秒）に弱い雑音を足し、Ogg の Opus（モノラル、48 kHz、32 kbit/s）にして、12 モデルで文字起こしした。
合成した音声なので、人の話し言葉での精度を示す証拠としては弱い。

- `microsoft/mai-transcribe-2.5` は、3 本とも意味の誤りが無く、`TypeScript`、`Docker`、`package.json`、`3500円` のように読みやすい表記で返した。13 秒の録音で費用は 0.00036 ドル（1 分で約 0.0017 ドル）、応答は 0.7〜1.4 秒だった。`zdr` の指定でも使えた。
- `qwen/qwen-audio-3.1-asr-flash` は、約 1/8 の料金で精度が同等だったが、`zdr` の指定では 404 になった。
- `x-ai/grok-stt-2.0` と `openai/gpt-transcribe` も、`zdr` の指定では 404 になった。

### 音声の変更対象ファイル

- 新規: `src/services/transcriptionSession.ts` — 1 つの返答の間の文字起こしの結果、費用、秒数を持つ `TranscriptionSession`
- 修正: `src/llm/openrouter.ts` — `OpenRouterClient.transcribe`
- 修正: `src/services/attachmentParser.ts` — 音声の形式、上限、断る理由と、その文。発言の処理と「解説する」が同じ文を使う
- 修正: `src/utils/discordMessageNormalizer.ts` — 添付の `duration_secs` と `waveform`、種類 `audio`、文字起こしの見出し
- 修正: `src/bot/events/messageCreate.ts`、`src/bot/events/explainCommand.ts` — 今の発言と、解説の対象のメッセージの文字起こし
- 修正: `src/services/conversationWindow.ts`、`src/llm/tools/viewAttachment.ts` — 過去の音声
- 修正: `src/services/chatService.ts`、`src/db/repositories/usageRepository.ts`、`src/utils/chatContainerBuilder.ts` — 費用の合算、記録、footer
- 修正: `src/services/replyGateService.ts` — 種類 `audio` の表記を `ファイル` のままにし、文字起こしが無効のサーバーで判定の入力を変えない
- 修正: `src/db/schema.ts`、`src/db/repositories/guildSettings.ts`、`src/services/settingsService.ts`、`src/utils/configPanel.ts`、`src/bot/events/configPanelHandler.ts`、`src/utils/statusMessage.ts` — 設定と、その表示
- 修正: `scripts/e2e/` — `audio` と `voice-history` のシナリオ、録音の fixture `numbers.ogg` と `dinner.ogg`

### DBスキーマ変更

- `guild_settings` に `transcription_enabled INTEGER NOT NULL DEFAULT 0` を足す。
- `usage_logs` に `transcription_seconds REAL` と `transcription_cost REAL` を足す。

どちらも、`PRAGMA table_info` で列の有無を見て `ALTER TABLE ... ADD COLUMN` する。

### 文字起こしの流れ

`TranscriptionSession` は返答ごとに 1 つ作り、支払い元の client とサーバーが選んだモデルを渡す。
今の発言の文字起こしと `view_attachment` が同じものを使うので、同じ添付は 1 度しか文字起こしされず、費用が 1 か所に集まる。
結果は発言 ID と添付 ID の組で覚える。
ダウンロードは 30 秒、リクエストは 65 秒で打ち切る。

今の発言では、文字起こしを本文の後につないだ文を、返答判定と生成の両方に渡す。
音声があり本文が無い発言は「メッセージを入力してください」とせず、文字起こしを本文として答える。

「解説する」では、対象のメッセージと、転送されたメッセージの音声を文字起こしし、対象の本文の後に加える。
返答できないと分かる確認をすべて終えてから始め、解説の制限時間に達したら打ち切る。
文字起こしが無効か、無料モデル限定のサーバーでは、音声の添付を無かったものとして扱う。

ほかの bot の録音は、利用者がその発言に返信して頼んだときか、「解説する」で選んだときだけ文字起こしし、bot が自分から文字起こしすることは無い。

終了処理が始まったら、今の発言でも「解説する」でも、処理中の文字起こしを打ち切り、次の録音を送らない。
今の発言には何も返さず、「解説する」では再起動による停止を表示する。

`ChatService` は、返答が終わった時点の `TranscriptionSession` の費用と秒数を読み、`usage_logs` の行に書く。
`usage_logs.cost` には返答のモデルの費用だけを入れ、集計と footer で文字起こしの費用を足す。

### 過去の音声を開く処理

`view_attachment` の音声は、課金の前に次を確認する。

- 文字起こしが使えるか。無効か無料モデル限定のサーバーでは、開ける添付の枠（1 つの返答で 2 つ）を使わずに `transcription_disabled` を返す。受け付けない形式の音声も枠を使わず、有効にしても開けないので `attachment_unavailable` を返す。
- 文字起こしの結果が予算に収まる見込みがあるか。文字数は文字起こしをするまで分からないので、長さ 1 秒を 10 token として見積もり、長さが分からなければ 5 分とみなす。収まらなければ `result_budget_exhausted` を返す。
- Discord から読み直した添付の長さと大きさが上限に収まるか。超えていれば `audio_too_long` か `attachment_too_large` を返す。

文字起こしの失敗は `transcription_failed` を返し、同じ返答の中では再び試さない。
結果が見積もりより長く、予算を超えたときは、`result_budget_exhausted` を返す。

`view_attachment` の時間切れは、文字起こしの時間を見込んで 120 秒とする。
長い時間切れを使うのは文字起こしだけで、権限の確認、モデルの画像対応の確認、メッセージの読み直し、画像と PDF の取得は、合わせて 30 秒で打ち切る。
discord.js はレート制限の解除を待つ間、中断の合図を見ないので、メッセージの読み直しは合図と競わせ、30 秒が過ぎたら結果を待たずに戻る。

### 文字起こしが無効のサーバーで変わる点

音声の添付に答えないことと、答えないときに費用がかからないことは変わらない。
次の 5 点は変わる。

- 音声の添付を断る文に、管理者が「音声の文字起こし」を有効にできることが加わる。無料モデル限定のサーバーでは、有効にしても使えないので、代わりに無料モデル限定のため文字起こしできないことを伝える。
- 会話の窓での音声の表記が、`その他` から `音声` か `音声メッセージ` になり、分かれば長さも付く。
- `view_attachment` が、受け付ける形式の音声に返すエラーが、`attachment_unavailable` から `transcription_disabled` になる。音声は、どの形式でも開ける添付の枠を使わなくなる。
- `view_attachment` の説明に、文字起こしが有効なサーバーでだけ音声を開けることが加わる。
- モデルに渡す bot の自己紹介で、無効な機能の一覧に「音声の文字起こし」が加わる。無料モデル限定のサーバーでは、設定が有効でも「無料モデル限定のため停止中」として同じ一覧に入る。

### 動画の入力

openapi.json の `InputVideo` と Video Inputs の guide による。

- Responses API の `input_video` は `video_url`（data URL か URL）を持ち、Gemini だけが使う `processing`、`fps`、`start_offset`、`end_offset` を持てる。
- 形式は `video/mp4`、`video/mpeg`、`video/mov`、`video/webm` である。
- 動画に対応するモデルは `architecture.input_modalities` に `video` を持つ。

動画のトークン数は、モデル、長さ、解像度で大きく変わる。
次の表は、短い依頼文と動画 1 本を送ったときの入力トークン数である（2026-12-22 実測）。

| モデル | 60 秒、1280x720 | 10 秒、1280x720、音声あり |
| ------ | --------------- | ------------------------- |
| `qwen/qwen3.8-flash` | 36,242 | 6,092 |
| `meta/muse-ember-1.1` | 15,622 | 2,750 |
| `xiaomi/mimo-v2.6-flash` | 14,214 | 14,280 |
| `moonshotai/kimi-k3.1-pro` | 9,752 | 9,752 |
| `z-ai/glm-5.3-flash` | 8,485 | 8,065 |
| `google/gemini-3.8-flash` | 3,971 | 921 |

変更対象のファイルは次のとおりである。

- `src/types/index.ts` — 動画の content part の型。`ResponsesInputContentPart` にも足す
- `src/llm/openrouter.ts` — `toResponsesContentPart` に動画の部分を足す
- `src/services/modelService.ts` — `Modality` に `video` を足す
- `src/services/attachmentParser.ts` — 動画の形式と上限。`downloadDiscordAttachment` の種類に動画を足す
- `src/utils/discordMessageNormalizer.ts` — 種類 `video` と、`動画` の表記
- `src/bot/events/messageCreate.ts`、`src/bot/events/explainCommand.ts` — モデルが動画に対応するかの確認
- `src/services/chatService.ts` — 本文が無いときの既定の依頼文（`pickDefaultPrompt`）
- `src/services/conversationWindow.ts`、`src/llm/tools/viewAttachment.ts` — 過去の動画を開くと `input_video` を返す
- `src/llm/tools/toolHandler.ts` — `ToolDispatcher` は、client tool が返した部分が知っている種類でなければエラーにするので、`input_video` を通す
- `src/llm/contextBudget.ts` — 動画 1 本の見積もり
- `src/services/replyGateService.ts` — 種類 `video` の表記を `ファイル` のままにし、返答判定の入力を変えない
- `src/utils/botSelfDescription.ts` — 添付のうち何を読めるかを、モデルに渡す自己紹介に足す
- `scripts/e2e/` — `video` のシナリオと、動画の fixture `digits.mp4`

### 過去の動画を開く処理

`view_attachment` は、動画をダウンロードする前に次を確認する。

- 受け付ける形式か。違えば、開ける添付の枠（1 つの返答で 2 つ）を使わずに `attachment_unavailable` を返す。
- 見積もりの 40,000 token が予算に収まるか。収まらなければ `result_budget_exhausted` を返す。予算はコンテキスト長から決まり、コンテキスト長が分からないモデルでは常に収まらず、65,536 token 以下のモデルでも、出力の上限を小さく設定していない限り収まらないので、過去の動画を開けない。
- モデルが動画に対応するか。対応しないか、判定できなければ、画像と同じく枠を使わずに `model_does_not_support_videos` を返す。
- Discord から読み直した添付の大きさが上限に収まるか。超えていれば `attachment_too_large` を返す。

開いた動画は、`function_call_output` の中の `input_video` としてモデルに返す。
2026-12-22 の実測では、上の表の 6 モデルのうち `meta/muse-ember-1.1` だけが、これを HTTP 400（`did not match any supported type`）で断った。
このモデルは、利用者の発言の中の `input_video` は受け付ける。
断られた turn を、動画を除いて送り直すことはせず、返答は「リクエストに問題があります。入力内容を確認してください。」のエラーで終わる。
ツールの結果は次の返答に持ち越さないので、次の発言への返答には影響しない。
利用者は、動画を付け直して尋ねれば、このモデルでも答えを得られる。

### e2e

- `audio`（名前を指定したときだけ）: tester bot が録音を添付し、本文で bot をメンションして内容を尋ねる。
- `voice-history`（名前を指定したときだけ、会話履歴が必要）: tester bot が `audio` とは別の録音を音声メッセージとして送り、続けてメンションで内容を尋ね、`view_attachment` が呼ばれることも確認する。Discord の文書は、メッセージの作成で `IS_VOICE_MESSAGE` を指定できるとしている（Message Resource の Create Message）。bot のアカウントで音声メッセージを送れるかは試していない。
- `video`（名前を指定したときだけ、動画に対応したモデルが必要）: 6 桁の数字を映した 5 秒の動画を、メンションのある発言に添付して尋ねる。数字は依頼の本文に書かない。過去の動画を `view_attachment` で開く経路は通らず、単体テストで確認する。

録音は、どちらも音声合成で作った日本語である。
`audio` の録音（12.66 秒）は、3500 円の品物を 2 割引きで買い、消費税 10% がかかるといくらかと、12 月 24 日に営業しているかを尋ねる。
返答に金額 3500 円、日付、計算の答え 3080 円があることを確認する。
`voice-history` の録音（14.3 秒）は、飲み会が 7 時半から駅前の店で始まるかと、傘を持っていくほうがよいかを尋ねる。
返答に時刻、場所、傘があることを確認する。
録音を分けるのは、同じチャンネルに残る `audio` の添付を開いた返答を合格にしないためである。
前の実行の音声メッセージも同じチャンネルに残るので、`voice-history` は、今回投稿した添付の ID を bot がダウンロードしたことも確認する。
ID は、`scripts/e2e/preload.ts` が Discord の CDN へのリクエストの URL から取り出してログに出す。
どちらも、footer に `Audio:` があることを確認する。
これらの値は依頼の本文に書かないので、録音を読まなければ答えられない。

e2e の tester bot の発言に bot が答えるのは、本文で bot をメンションしたときだけである。
本文の無い音声メッセージを今の発言として答えさせる場面は e2e で確認できないので、手動確認にする。

## Tasks

音声の PR:

- [x] 文字起こしの client、`TranscriptionSession`、設定のスイッチを実装する
- [x] 今の発言の音声、返答判定の前の文字起こし、「解説する」、断る文を実装する
- [x] `view_attachment` で過去の音声を開けるようにする
- [x] 使用量の記録と footer を実装する
- [x] `audio` と `voice-history` のシナリオと録音の fixture を足し、`AGENTS.md` の End-to-end 節に実行の条件を書く
- [x] PR の前に、`bun run e2e chat image pdf audio voice-history view-attachment view-image` を実行する（`image` と `pdf` は `parseAttachments` を、`view-attachment` と `view-image` は `loadAttachment` を変えた影響を見る。要る設定は `AGENTS.md` の End-to-end 節にある）
- [x] PR の前に、`view_attachment` の説明を変えた影響を `bun scripts/tool-choice-eval.ts` で測る（有料。手順と合格の条件は [evals.md](../../evals.md) にある）。`z-ai/glm-5.3-flash` で前後を 2 回ずつ測り、train と test の合格数の差は回ごとのゆらぎと区別できなかった（2026-12-22 実測）。説明の変更は新しい入力を扱うためのもので、改善を狙ったものではない
- [x] 手動確認: スマートフォンの Discord で、自動応答チャンネルに音声メッセージを送ると、返答判定が有効でも無効でも、その内容に答える
- [x] 手動確認: bot の返答に音声メッセージで返信できるか、できるならメンションの通知を付けたときに答えるかを確認し、結果に合わせて README の説明を直す

動画の PR:

- [x] 過去の動画を開くときの、トークン数の見積もり方を決める（Decisions の「動画のトークン数の見積もり」）
- [x] 動画の入力と、`view_attachment` で過去の動画を開くことを実装する
- [x] `video` のシナリオと fixture を足し、`AGENTS.md` の End-to-end 節に実行の条件を書く
- [x] PR の前に、`bun run e2e chat image pdf video view-attachment view-image` を実行する
- [x] PR の前に、`view_attachment` の説明を変えた影響を `bun scripts/tool-choice-eval.ts` で測る（有料。手順と合格の条件は [evals.md](../../evals.md) にある）。`z-ai/glm-5.3-flash` で 2 回測り、train はどちらも全部合格、test は 16 回中 15 回と 14 回の合格だった。変更の前は、train が 32 回中 31 回と 32 回、test が 16 回中 13 回と 11 回の合格だった（2026-12-22 実測）

リリース:

- [ ] `docs/changes/audio-video-input/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **記録に残らない費用**: 文字起こしの費用は返答の `usage_logs` の行に書くので、行が作られなければ残らない。該当するのは、返答判定が答えないと決めたとき、判定の後に PDF や動画の取得の失敗か、画像や動画に対応しないモデルが分かって断ったとき、2 本目以降の音声の文字起こしに失敗して断ったとき、モデルへのリクエストを作る前に返答や解説が終わったときである。
- **二重の課金**: 同じ発言のイベントが 2 度届いても、普段は返答の記録が 2 度目を止める。1 度目が文字起こしの失敗で記録を消した後に 2 度目が届いたときと、記録の書き込みに失敗したときは止められず、同じ音声に 2 度課金されうる。
- **文字起こしの間の表示**: 文字起こしが終わるまで「生成中...」は出ない。長い録音や複数の音声では、返答が始まるまで待たせる。上限は音声 1 つごとに掛かるので、1 つの発言の合計の長さには上限が無い。
- **Ogg 以外の形式**: 採用したモデルが MP3、WAV、FLAC、M4A、WebM、AAC を受け付けるかは確認していない。
- **CDN の応答の MIME**: ダウンロードでは、添付の `content_type` と CDN の応答の `Content-Type` が、どちらも受け付ける音声の形式であることを確認する。CDN が音声ファイルを `application/octet-stream` などで返すと、取得の失敗として断ることになる。そのような応答があるかは確認していない。
- **話し声でない音声**: 音楽や効果音だけのファイルでは、文字起こしは空か、意味の無い文になる。モデルはその文をもとに答えるので、誤った内容を答えることもある。
- **見積もりを超える動画**: 60 秒より長い動画のトークン数は測っていない。過去の動画が文脈の長さを超えたときは、1 つの返答で 1 回だけ、直前のターンのツールの結果を落として答え直す。それより前のターンで開いた動画は残るので、答え直しても超えることがある。今の発言の動画が超えたときは、落とせるツールの結果が無いので、文脈の長さを超えたことを示すエラーになる。
- **MP4 以外の動画**: 実測に使った形式は MP4 だけで、MPEG、MOV、WebM をモデルが読めるかは確認していない。Discord が MOV の添付に `video/quicktime` を付けるかも確認していない。
- **動画の音声だけを文字起こしすること**: 動画に対応しないモデルでも、動画の音声を文字起こしすれば一部は答えられる。文字起こしのモデルが MP4 などの動画の形式を受け付けるかは確認していない。bot の実行環境は distroless なので、ffmpeg で音声を取り出すことはできない。

## 参照

- [Speech-to-Text（OpenRouter）](https://openrouter.ai/docs/guides/overview/multimodal/stt.md)
- [Video Inputs（OpenRouter）](https://openrouter.ai/docs/guides/overview/multimodal/videos.md)
- [OpenRouter の OpenAPI 定義](https://openrouter.ai/openapi.json) — `/audio/transcriptions`、`STTRequest`、`STTInputAudio`、`STTResponse`、`STTUsage`、`InputVideo`
- [Message Resource（Discord）](https://docs.discord.com/developers/resources/message.md) — Voice Messages、Attachment Object、Message Flags
