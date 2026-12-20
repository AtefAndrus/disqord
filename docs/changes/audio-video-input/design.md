---
title: "音声メッセージの文字起こしと動画の入力"
status: investigating
priority: medium
summary: "Discord の音声メッセージと音声ファイルを OpenRouter の文字起こしでテキストにしてモデルに渡し、動画の添付は動画に対応したモデルに渡す"
---

# 音声メッセージの文字起こしと動画の入力

## Why

今の bot が添付として扱えるのは画像と PDF だけで、音声メッセージ、音声ファイル、動画を添付した発言には、答えずに「サポート外の形式です」と返す（「解説する」では、それらの添付を無かったものとして扱う）。
スマートフォンで話しかけたい人や、録音や動画について聞きたい人は、内容を自分で文字にするしかない。
OpenRouter には、サーバーのモデルとは別に音声を文字にする文字起こしの API（`POST /api/v1/audio/transcriptions`）があり、動画は動画に対応したモデルへ直接渡せる。
これらを使い、音声と動画の添付にも答えられるようにする。

## 依存 / 関連 change

- 連携: [自動応答チャンネルで続けての発言をまとめて判定する](../reply-message-batching/design.md) — 音声メッセージは自動応答チャンネルで届くことが多い（Design の「音声メッセージが bot に届く経路」）。発言をまとめて判定するなら、文字起こしはまとめる前の発言ごとに行う。前の断片の文字起こしを生成にどう渡すかは、Decisions の「まとめた発言の前の断片にある音声」で決める
- 連携: [自動応答の返答判定の再調整](../reply-gate-retuning/design.md) — 本 change は返答判定に、音声メッセージの文字起こしを本文として渡す。判定の例に音声メッセージを足すかは同 design の評価の対象になる
- 連携: [生成中に実行中のツール名を出す](../tool-progress-display/design.md) — 文字起こしは生成の前に時間がかかるので、その間の表示を合わせる
- 連携: [設定階層化](../settings-hierarchy/design.md) — 本 change は guild の設定を 1 つ足す
- 連携: [推論を折りたたみで表示する](../reasoning-collapsible/design.md) — 文字起こしを返答に表示することになったら、同じ Collapsible に入れられる（将来別 change 候補）

## Goals / Non-Goals

**Goals:**

- 音声メッセージと音声ファイル（Discord の `content_type` が `audio/` で始まる添付）を文字起こしし、その文字をモデルへの入力にする。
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

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 音声の渡し方 | 文字起こしの API で文字にしてから渡す。`input_audio` は使わない | サーバーのモデルが音声に対応するかによらず使える。文字になれば、返答判定、会話の窓、`view_attachment` の予算の見積もり（`estimateToolResultTokens`）がそのまま使える。`input_audio` は音声に対応したモデルでしか使えず、モデルによって音声の扱いが変わり、音声のトークン数を bot が見積もれない |
| 文字起こしのモデル | コードに固定した 1 つのモデルを使う。サーバーのモデルの設定とは関係させない。どのモデルにするかは測定で決める（**要判断**） | サーバーのモデルは返答を書くモデルで、文字起こしのモデルとは一覧が別である（`GET /api/v1/audio/transcriptions/models`、2026-12-20 に 37 個）。測るのは、日本語の話し言葉の精度、Discord の音声メッセージの形式（Ogg の Opus）を受け付けるか、1 秒あたりの料金である |
| 支払い元 | 返答と同じ支払い元（`ChatRequestContext.payer`）の API キーで呼ぶ。`view_attachment` で開く過去の音声も、その返答の支払い元で呼ぶ | 支払い元は返答ごとに決まっている。bot 自身へのメンション（ロールを通したメンションを除く、`messageCreate.ts` の `directMention`）と「解説する」では、発言者か操作した人が接続したキーを先に探し（`src/services/apiKeyService.ts` の `resolveForMention`）、それ以外はサーバーのキーか既定のキーである（`resolveForGuild`）。文字起こしは返答を作る作業の一部なので、別の支払い元を作らない |
| 無料モデル限定のサーバー | 文字起こしをしない。音声の添付には、無料モデル限定のため文字起こしできないことを返す | 「無料モデル限定」（`/config` の `free_only`）が有効なサーバーでは、有料の判定モデルを使う返答判定とリアクションの判定も動かさない（`src/bot/events/messageCreate.ts` の `gated` とリアクションの判定の条件）。文字起こしのモデルに無料のものがあるかは確認していない |
| 有効化の設定 | `/config` の「機能」に「音声の文字起こし」を足し、`guild_settings.transcription_enabled`（既定 0）で切り替える（**要判断**） | 文字起こしは 1 回ごとに課金され、録音を文字起こしの事業者へ送る。Web 検索を既定で無効にした理由（`src/db/schema.ts` の `web_search_enabled` の注記）と同じである。設定を作らず、支払い元があれば常に文字起こしする案もある。その場合、自動応答チャンネルのあるサーバーでは、リリースした時点から音声メッセージごとに課金が始まる |
| 返答判定との順序 | 返答判定のある自動応答チャンネルでは、判定の前に文字起こしし、判定には文字起こしを本文として渡す | 判定は発言の本文で返答するかを決める（`src/services/replyGateService.ts` の `formatMessage`）。文字起こしの前の音声メッセージは本文が空で、`[ファイル <ファイル名>]` の表記しか無いので、判定できない。この順序では、bot が答えない音声メッセージの録音も文字起こしの事業者へ送られる。今の判定のモデルが受け取るのは本文と、添付の種類とファイル名だけなので、送る先も送るデータ（録音そのもの）も増える。これは設定の案内で示し、有効にするかをサーバーの管理者に委ねる（「有効化の設定」の行）。答えない音声メッセージにも課金されることは、長さの上限で抑える |
| 長さと大きさの上限 | 音声メッセージは `duration_secs` で長さを見て、上限を超えたらダウンロードせずに断る。長さの分からない音声ファイルは 25 MB で断る。長さの上限の値は測定で決める（**要判断**） | 文字起こしの料金は多くのモデルで秒単位である（STT の guide の Pricing）。上流のプロバイダーは 1 リクエスト 60 秒で時間切れになるので、長い録音は失敗する。base64 の JSON で 25 MB を超える音声を受け付けるのは OpenAI と Groq のモデルだけで、ほかは 25 MB の multipart の上限に縛られる（STT の guide） |
| 音声の送り方 | JSON の `input_audio`（`data` に base64、`format` に `content_type` から決めた形式）で送る。URL での指定（JSON では `input_audio.url`、multipart では `source_url`）と multipart は使わない | URL での指定は、プロバイダーが URL から直接ダウンロードする方式で、対応するプロバイダーが限られる。bot がダウンロードするなら、ホストと MIME の確認（`downloadDiscordAttachment`）を今の画像と PDF と同じ経路で通せる。client（`src/llm/openrouter.ts`）は JSON だけを送っているので、multipart の組み立てを足さない |
| 言語 | `language` を送らない | 送らなければ自動で判定される（openapi.json の `STTRequest`）。bot はどの言語のサーバーでも動く |
| モデルへの渡し方 | 今回の発言の音声は、`[音声メッセージ 12 秒の文字起こし]` のような見出しを付けた文字として、発言の本文の後に入れる | 本文が空の音声メッセージでは、文字起こしがその発言の内容である。見出しで、書かれた文字ではなく聞き取った文字であることをモデルに示す。聞き取りの誤りがありうることもモデルが考慮できる |
| 返答への文字起こしの表示 | 表示しない | 文字起こしは利用者の発言の内容で、返答の一部ではない。表示すると、1 ページに収める計算（`chatContainerBuilder.ts`）の予算を返答と分け合うことになる |
| 文字起こしの失敗 | 今回の発言の文字起こしが失敗したら、ほかの添付の失敗と同じく、理由を示して答えない | 今は、添付が 1 つでも処理できないと、理由を並べて答えない（`messageCreate.ts` の `prepareInput`）。音声メッセージは文字起こしが唯一の内容なので、失敗したまま答えると、発言を読まずに答えることになる |
| 過去の音声 | `view_attachment` で開くと文字起こしを返す。文字起こしは返答の間だけ覚え、DB に保存しない | 会話の本文は DB に保存せず、応答のたびに Discord から読む（[回答の再生成](../conversation-regeneration/design.md) の「依存 / 関連 change」が述べる conversation-context の方針）。同じ返答の中では、開いた添付の結果を `attachmentResults` で覚えるので、2 度目は課金されない。返答をまたぐと、開くたびに課金される |
| まとめた発言の前の断片にある音声 | 判定のために得た前の断片の文字起こしを、まとまりが確定するまで覚え、生成の入力に、その断片の発言番号を付けて渡す（**要判断**） | [発言をまとめる change](../reply-message-batching/design.md) は、前の断片を会話の窓に別々の発言として残し（同 design の「返答の生成に渡す形」）、会話履歴が無効なら断片の本文だけを最後の発言につなぎ、添付は最後の発言のものだけを渡す（同「会話履歴が無効の guild」）。窓は応答のたびに Discord から発言を読み直すので、保存していない文字起こしは窓に入らない。何もしなければ、音声メッセージを送ってから「これに答えて」と書いたとき、生成には音声の添付の表記だけが残る。モデルが `view_attachment` で開けば読めるが、それができるのは会話履歴が有効で tool に対応するモデルのときだけで、同じ録音にもう一度課金される。覚えた文字起こしを `attachmentResults` にも入れておけば、モデルが開いても 2 度目の課金は起きない。どの形で渡すかは、まとめる change の生成の入力の形と合わせて決める |
| 使用量の記録 | 返答の `usage_logs` の行に `transcription_seconds` と `transcription_cost` の列を足し、集計の費用に `transcription_cost` を加える。返答判定が答えないと決めた音声メッセージの文字起こしは記録しない（**要判断**） | 文字起こしだけの行を作るには `source` の CHECK 制約（`'chat'` と `'cron'`）に値を足す必要があり、SQLite では表を作り直すことになる。返答の行に足せば `ALTER TABLE ... ADD COLUMN` で済む。この方式では、モデルごとの集計（`UsageRepository.byModel`）で文字起こしの費用が返答のモデルに数えられる。判定が答えないと決めると、`messageCreate.ts` は生成の前に戻るので、返答の行が作られず、その発言の文字起こしの費用は残らない。返答判定のモデルの費用も、今は `usage_logs` に記録していない（`usageRepository` に書くのは `ChatService` の返答と定期実行だけである）。答えない発言の費用まで記録するなら、文字起こしだけの行を作る案を採る |
| 費用が分からない文字起こし | 応答に `usage.cost` が無いときは `transcription_cost` を NULL にし、その返答の行を `usage_complete = 0` にする。`usage.seconds` が無いときは、音声メッセージの `duration_secs` を `transcription_seconds` に入れ、それも無ければ NULL にする | `STTResponse` で必須なのは `text` だけで、`usage` も、`STTUsage` の `cost` と `seconds` も省略されうる（openapi.json）。今も、費用が全額分からない行は `usage_complete` を false にしている。返答では費用が報告されなかったターンがあるとき（`chatService.ts` の `generateChatResponse` の `turnCount` と `costReportedTurnCount`）、定期実行では Web 検索を外して答え直したとき（`generateScheduledResponse`）である。集計は `usage_complete = 0` の行の費用を合計から除き、件数を `unknownCost` に数える（`usageRepository.ts` の `TOTALS`） |
| footer の表示 | 「LLM 詳細表示」の `Cost` に文字起こしの費用を含め、`Audio: 12s` を足す | 利用者が払う額は返答と文字起こしの合計である。`Cost` だけでは、高くなった理由が音声にあると分からない |
| 動画の渡し方 | サーバーのモデルの `input_modalities` に `video` があるときだけ、`input_video` の `video_url` に base64 の data URL を入れて渡す。無いときは、画像と同じく「モデル非対応」を返す | Discord の添付の URL を渡しても、Google の AI Studio は YouTube の URL しか受け付けず、Vertex は URL を受け付けない（Video Inputs の guide の Provider-Specific Video URL Support）。画像では、対応しないモデルに「モデル非対応」を返している（`prepareInput` の `isMultimodalCapable`）。動画の音声だけを文字起こしする案は、文字起こしのモデルが MP4 を受け付けるかを確認していないので採らない（Open Questions） |
| 動画の `processing` | 送らない | `processing` は Google の Gemini だけが使い、送らなければ Gemini の既定が使われる（Video Inputs の guide の Video Processing Mode）。`agentic` は動画を見て回った手順を暗号化した推論の item で返し、続きの turn で送り返さないと動画の文脈が失われる。bot が推論の item を送り返すのは 1 つの返答の中だけで、次の返答には送らない |
| 動画の大きさの上限 | 上限を設け、超えたらダウンロードせずに断る。値は決めていない（**要判断**） | base64 にすると約 4/3 倍になり、bot のメモリとリクエストの大きさを占める。PDF でも同じ理由で 1 ファイル 20 MB、1 発言 40 MB に抑えている（`src/services/attachmentParser.ts` の `MAX_PDF_BYTES` と `MAX_TOTAL_PDF_BYTES`）。OpenRouter が受け付けるリクエストの大きさの上限は確認していない |

## Design

### 現在の動作

- `parseAttachments`（`src/services/attachmentParser.ts`）は、`content_type` が PNG、JPEG、GIF、WebP の画像なら Discord の URL のまま、PDF なら 30 秒の時間切れでダウンロードして base64 にし（1 ファイル 20 MB、1 発言 40 MB まで）、それ以外を `UNSUPPORTED_MIME`、`content_type` が無いものを `MISSING_MIME` として断る。
- `messageCreate.ts` の `prepareInput` は、断った添付が 1 つでもあると、理由を並べたエラーを返して答えない。対応形式として「画像 (PNG / JPEG / GIF / WebP) と PDF (application/pdf)」を示す。
- 「解説する」（`src/bot/events/explainCommand.ts`）は、対象のメッセージの添付を集める `collectAttachments` の段階で、画像と PDF 以外の MIME の添付を黙って飛ばす。音声や動画の添付はエラーにならず、無かったものとして解説される。エラーの一覧（`rejectedAttachmentContainer`）に出るのは、集めた画像と PDF の取得の失敗や大きさの超過だけである。
- 会話の窓では、添付の種類は `image`、`pdf`、`other` の 3 つで（`src/utils/discordMessageNormalizer.ts` の `attachmentKind`）、音声と動画は `[添付 m3/1: その他 "<ファイル名>" <バイト数> bytes]` の形で示される（`formatAttachment`）。
- `view_attachment`（`src/llm/tools/viewAttachment.ts`、処理は `conversationWindow.ts` の `loadAttachment`）は画像と PDF しか開かず、それ以外は `attachment_unavailable` を返す。1 つの返答で開ける添付は 2 つまでである。
- 発言を会話の形に直す `toRawDiscordMessage`（`messageCreate.ts`）は、添付の `id`、`filename`、`url`、`content_type`、`size` だけを写し、`duration_secs` とメッセージの `flags` を写さない。
- 返答判定（`replyGateService.ts` の `formatMessage`）は、本文の先頭 400 字と、添付を `[画像 …]`、`[PDF …]`、`[ファイル …]` の表記で見る。
- 本文が空で添付だけの発言には、添付の種類から既定の依頼文（`chatService.ts` の `pickDefaultPrompt`）を入れる。

### 音声メッセージの表し方

Discord の文書（Message Resource の Voice Messages、2026-12-20 に読んだ）による。

- 音声メッセージは `IS_VOICE_MESSAGE`（`1 << 13`）の flag を持つメッセージである。
- 添付は音声 1 つだけで、本文、スタンプなどは付かない。編集できない。
- 添付には `duration_secs`（秒、小数）と `waveform`（波形の標本を base64 にしたもの）が付く。`content_type` が `audio/` で始まるときだけこれらが有効である。
- 2023-04-14 の時点で、クライアントは 1 チャンネル、48 kHz、32 kbps の Opus を Ogg に入れてアップロードする。形式は予告なく変わりうる。

discord.js 14.28.1 では、`Attachment` に `duration` と `waveform` があり、`MessageFlags.IsVoiceMessage` で flag を見られる。
`discord-api-types` 0.38.50 の `APIAttachment` にも `duration_secs` と `waveform` がある。
音声メッセージでない音声ファイルや動画に `duration_secs` が付くかは確認していない。

### 音声メッセージが bot に届く経路

音声メッセージには本文が無いので、bot をメンションできない。
bot が答えるのは、メンションのある発言と、自動応答チャンネルの発言である（`messageCreate.ts` の `isMention` と `getChannelResponseMode`）。
音声メッセージが今の発言として届くのは、自動応答チャンネルだけである。
bot の返答への返信として音声メッセージを送れるか、送れるならメンションの通知が付いて `isMention` になるかは確認していない。

自動応答チャンネルの今の動作は次のとおりである。

- 返答判定のあるチャンネルでは、判定は本文が空で `[ファイル <ファイル名>]` の表記だけの発言を見る。判定が返答すると決めると、`prepareInput` が添付を断ってエラーを返す。
- 返答判定の無いチャンネル（判定を無効にしたか、無料モデル限定のサーバー）では、音声メッセージのたびにエラーを返す。

メンションのある発言からは、会話の窓にある過去の音声メッセージを `view_attachment` で開く。
「さっきの音声メッセージは何と言っていた」という依頼がこれに当たる。
音声ファイルと動画は、本文でメンションした発言に添付できるので、今の発言としても届く。

### 文字起こしの API

openapi.json と Speech-to-Text の guide（どちらも 2026-12-20 に読んだ）による。

- `POST /api/v1/audio/transcriptions` に、JSON の `STTRequest`（`model`、`input_audio`）か、OpenAI と同じ multipart（`file`、`model`）を送る。
- `input_audio` は `data`（base64、data URL ではない）と `format`（`wav`、`mp3`、`flac`、`m4a`、`ogg`、`webm`、`aac` など）を持つか、`url` を持つ。受け付ける形式はプロバイダーごとに違う。
- multipart は 25 MB までである。base64 の JSON で 25 MB を超えるものは、OpenAI と Groq のモデルだけが受け付ける。上流のプロバイダーは 60 秒で時間切れになる。
- `language`（ISO-639-1）は省略すると自動で判定される。
- 応答は `text` と `usage`（`cost`、`seconds`、`input_tokens`、`output_tokens`、`total_tokens`）で、`X-Generation-Id` のヘッダーが付く。
- 料金は、秒単位のモデルとトークン単位のモデルがある。

### 動画の入力

openapi.json の `InputVideo` と Video Inputs の guide による。

- Responses API の `input_video` は `video_url`（data URL か URL）を持ち、Gemini だけが使う `processing`（`agentic`、`static`）、`fps`、`start_offset`、`end_offset` を持てる。
- 形式は `video/mp4`、`video/mpeg`、`video/mov`、`video/webm` である。
- 動画に対応するモデルは `architecture.input_modalities` に `video` を持つ。`ModelService.isMultimodalCapable`（`src/services/modelService.ts`）はモデルの入力の種類の一覧（`inputModalities`）に指定の種類があるかを返すが、受け取る `Modality` は今 `image` と `file` だけである。

### 変更対象ファイル

- 新規: `src/services/transcriptionService.ts` — 長さと大きさの上限の確認、ダウンロード、支払い元の client による文字起こし、費用と秒数の返却。文字起こしのモデルの定数を持つ
- 修正: `src/llm/openrouter.ts` — `OpenRouterClient` に文字起こしのメソッドを足す。`toResponsesContentPart` に動画の部分を足す
- 修正: `src/types/index.ts` — 動画の content part の型、文字起こしの結果の型
- 修正: `src/services/attachmentParser.ts` — 音声と動画の種類、上限、断る理由（長すぎる、文字起こしの設定が無効、無料モデル限定、文字起こしの失敗）。`downloadDiscordAttachment` の `kind` に音声と動画を足す
- 修正: `src/utils/discordMessageNormalizer.ts` — `RawDiscordAttachment` に `duration_secs`、`RawDiscordMessage` に `flags`、`NormalizedAttachmentKind` に `audio` と `video`。`formatAttachment` で `音声メッセージ`、`音声`、`動画` と長さを示す
- 修正: `src/bot/events/messageCreate.ts` — `toRawDiscordMessage` で `duration_secs` と `flags` を写す。返答判定の前の文字起こし、`prepareInput` のエラーの文と対応形式の一覧、動画の対応の確認
- 修正: `src/bot/events/explainCommand.ts` — `collectAttachments` の MIME の確認に音声と動画を足し、「解説する」でも文字起こしと動画の入力を使う
- 修正: `src/services/replyGateService.ts` — 添付の表記に音声と動画を足し、文字起こしを本文として渡す
- 修正: `src/services/conversationWindow.ts` と `src/llm/tools/viewAttachment.ts` — 音声を開くと文字起こしを返し、動画を開くと `input_video` を返す。ツールの説明に音声と動画を足す
- 修正: `src/llm/tools/toolHandler.ts` — `ToolDispatcher` は、client tool が返した部分の列を `isResponsesInputContentPart` で検査し、`input_text`、`input_image`、`input_file` 以外を含む結果をエラーにしてモデルへ渡さない。`input_video` を通すようにし、`ResponsesInputContentPart`（`src/types/index.ts`）に動画の部分を足す。部分の列の大きさの上限（`MAX_TOOL_RESULT_PART_BYTES`、32 MiB）は動画にも掛かるので、動画の大きさの上限は base64 にした後でこれに収まる値にする
- 修正: `src/services/chatService.ts` — `view_attachment` に支払い元の文字起こしを渡す。`pickDefaultPrompt` に音声と動画。返答の使用量に文字起こしの費用を足す
- 修正: `src/services/modelService.ts` — `Modality` に `video`
- 修正: `src/db/schema.ts`、`src/db/repositories/usageRepository.ts` — `usage_logs` の列と集計
- 修正: `src/db/schema.ts`、`src/db/repositories/guildSettings.ts`、`src/services/settingsService.ts`、`src/utils/configPanel.ts`、`src/bot/events/configPanelHandler.ts` — `transcription_enabled` の列と「機能」のスイッチ。有効にしたときの案内に、録音を文字起こしの事業者へ送ることと課金を書く
- 修正: `src/utils/chatContainerBuilder.ts` — footer の `Audio: Ns`
- 修正: `README.md`（対応する添付の形式）、`AGENTS.md`（End-to-end 節）
- 新規: `scripts/e2e/scenarios.ts` に `audio`、`voice-history`、`video` のシナリオと、合言葉を話した短い録音の fixture
- 修正: `tests/unit/` の該当するテスト

### DBスキーマ変更

- `guild_settings` に `transcription_enabled INTEGER NOT NULL DEFAULT 0` を足す。
- `usage_logs` に `transcription_seconds REAL` と `transcription_cost REAL` を足す（使用量の記録の **要判断** が今の案で決まった場合）。

どちらも、`PRAGMA table_info` で列の有無を見て `ALTER TABLE ... ADD COLUMN` する。

### e2e

e2e の tester bot の発言に bot が答えるのは、本文で bot をメンションしたときだけである（`AGENTS.md` の End-to-end 節）。
本文の無い音声メッセージを今の発言として答えさせる経路は e2e で通らないので、手動確認にする。

- `audio`（名前を指定したときだけ）: tester bot が、合言葉を話した Ogg の録音を添付し、本文で bot をメンションして内容を尋ねる。返答に合言葉と footer の `Audio:` があることを確認する。
- `voice-history`（名前を指定したときだけ、会話履歴が必要）: tester bot が同じ録音を音声メッセージ（`IS_VOICE_MESSAGE` の flag と `duration_secs`、`waveform`）として送り、続けてメンションで内容を尋ねる。`view_attachment` が呼ばれ、返答に合言葉があることを確認する。bot が音声メッセージを送れることは、文書ではメッセージの作成で `IS_VOICE_MESSAGE` を指定できるとされている（Message Resource の Create Message）が、試していない。
- `video`（名前を指定したときだけ、動画に対応したモデルが必要）: 合言葉を映した短い動画を添付して尋ねる。

録音と動画の fixture は、実装のときに一度だけ作ってリポジトリに置く。

## Tasks

音声と動画は分けて出せる（Open Questions）。
分けた場合も、この folder の Tasks で進め、動画の分が終わるまで `status` を `implemented` にしない。

- [ ] 文字起こしのモデルの候補で、日本語の音声メッセージ（Ogg の Opus）の精度、受け付けるか、1 秒あたりの料金を測り、モデルを決める（有料の API を呼ぶので、実行する人が決める）
- [ ] Decisions の **要判断** の行（文字起こしのモデル、有効化の設定、長さの上限、まとめた発言の前の断片にある音声、使用量の記録、動画の大きさの上限）を決め、`status` を `planned` にする
- [ ] 文字起こしのサービス、client のメソッド、設定のスイッチを実装する
- [ ] 今の発言の音声、返答判定の前の文字起こし、「解説する」、エラーの文を実装する
- [ ] `view_attachment` で過去の音声を開けるようにする
- [ ] 使用量の記録と footer を実装する
- [ ] 動画の入力と、`view_attachment` で過去の動画を開くことを実装する
- [ ] `audio`、`voice-history`、`video` のシナリオと fixture を足し、`AGENTS.md` の End-to-end 節に実行の条件を書く
- [ ] PR の前に、`bun run e2e chat image pdf audio voice-history view-attachment view-image` を実行する（`image` と `pdf` は `parseAttachments` を、`view-attachment` と `view-image` は `loadAttachment` を変えた影響を見る。会話履歴に要る設定は `AGENTS.md` の End-to-end 節にある）。動画の PR では `video` も実行する
- [ ] 手動確認: スマートフォンの Discord で、自動応答チャンネルに音声メッセージを送ると、返答判定が有効でも無効でも、その内容に答える
- [ ] 手動確認: bot の返答に音声メッセージで返信できるか、できるならメンションの通知を付けたときに答えるかを確認し、結果に合わせて README の説明を直す
- [ ] `docs/changes/audio-video-input/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **音声と動画を分けて出すか**: 音声の文字起こしは、サーバーのモデルによらず使え、自動応答チャンネルの音声メッセージという、今エラーを返している経路を直す。動画は動画に対応したモデルを選んだサーバーでしか使えず、大きさの上限、`view_attachment` の予算の見積もり、fixture の準備が別にある。音声を先に出し、動画を後の PR にするのがよいと考えられる。どちらも添付の種類と `loadAttachment` の同じ場所を変えるので、folder は 1 つのままにする。
- **動画のトークン数の見積もり**: `view_attachment` は、結果を開く前に `estimateToolResultTokens` で予算に収まるかを確認する。動画のトークン数は長さ、解像度、`fps` で変わり、bot は今それを見積もれない（`src/llm/contextBudget.ts` の `estimateToolResultTokens` に動画の分岐が無い）。過去の動画を開けるようにする前に、見積もり方を決める。見積もりが決まっても、`ToolDispatcher` の部分の検査に `input_video` を足さなければ動画は次のリクエストに届かない（変更対象ファイルの `toolHandler.ts`）。
- **動画の音声だけを文字起こしすること**: 動画に対応しないモデルでも、動画の音声を文字起こしすれば一部は答えられる。文字起こしのモデルが MP4 などの動画の入れ物を受け付けるかは確認していない。bot の実行環境は distroless で（`AGENTS.md` の Gotchas）、ffmpeg で音声を取り出すことはできない。
- **`input_audio` の形式についての文書の食い違い**: Audio の guide は、Responses API の `input_audio` の形式を WAV と MP3 だけと書いている。openapi.json の `InputAudio` は `ogg` を含む 7 つを定義している。本 change は `input_audio` を使わないので影響しないが、将来別 change で使うときは、実際に Ogg を受け付けるかを確認する。
- **話し声でない音声**: 音楽や効果音だけの音声ファイルでは、文字起こしは空か、意味の無い文字になる。モデルはその文字をもとに答えるので、「何も聞き取れなかった」と答えることも、誤った内容を答えることもある。
- **文字起こしの後に別の添付で答えないときの費用**: 1 つの発言に複数の添付があり、音声の文字起こしが済んだ後に、別の添付の取得の失敗や大きさの超過で答えないと決まると、`prepareInput`（`messageCreate.ts`）は生成の前に戻る。使用量の行は生成の後に `ChatService` が作るので（`generateChatResponse` の `recordUsage`）、課金された文字起こしの費用はどこにも残らない。返答判定が答えないと決めた場合（Decisions の「使用量の記録」）とは別の経路である。添付の確認を文字起こしより先に済ませるか、記録しないことを受け入れるかを、使用量の記録の行と合わせて決める。
- **録音を事業者へ送ること**: 文字起こしの事業者のデータの扱いは事業者ごとに違う。`STTRequest` の `provider` で `data_collection: "deny"` や `zdr` を指定できるが、bot は今、返答のリクエストにもこれらを指定していない。文字起こしだけに指定するかは、モデルを決めるときに、その指定で使えるプロバイダーが残るかと合わせて決める。

## 参照

- [Speech-to-Text（OpenRouter）](https://openrouter.ai/docs/guides/overview/multimodal/stt.md)
- [Audio（OpenRouter）](https://openrouter.ai/docs/guides/overview/multimodal/audio.md)
- [Video Inputs（OpenRouter）](https://openrouter.ai/docs/guides/overview/multimodal/videos.md)
- [OpenRouter の OpenAPI 定義](https://openrouter.ai/openapi.json) — `/audio/transcriptions`、`STTRequest`、`STTInputAudio`、`STTResponse`、`STTUsage`、`InputAudio`、`InputVideo`
- [Message Resource（Discord）](https://docs.discord.com/developers/resources/message.md) — Voice Messages、Attachment Object、Message Flags
