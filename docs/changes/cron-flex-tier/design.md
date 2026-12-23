---
title: "定期実行に flex の service tier を使う"
status: investigating
priority: low
summary: "定期実行の生成リクエストに flex の service tier を指定し、同じモデルのまま優先度の低い処理枠で生成する。費用が下がるかはモデルのエンドポイントの値段による。flex が使えないときは今と同じリクエストで送り直す"
---

# 定期実行に flex の service tier を使う

## Why

定期実行の投稿は、利用者がその場で待つ返答ではない。
OpenRouter の `service_tier: "flex"` は、処理の優先度が低い flex の処理枠のエンドポイントを先に選ぶ指定である。
flex の枠の値段が、今の振り分けが選ぶエンドポイントより安いモデルでは、定期実行の生成にこれを付ければ、モデルを変えずに定期実行の費用を下げられる。
flex の枠より安い標準のエンドポイントがあるモデルでは、逆に高くなりうる（Decisions の「費用が今より下がるか」）。
その代わりに、待ち時間が延びることと、flex の枠が足りないときに失敗することがあるので、定期実行のタイムアウトと失敗回数の扱いと合わせて決める。

## 依存 / 関連 change

- 連携: [プロンプトキャッシュの指定](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/prompt-caching/design.md) — 同じ `generateScheduledResponse` のリクエストに手を入れる。定期実行はキャッシュの指定の対象外である
- 連携: [サーバーツールの費用の上限](../server-tool-cost-limit/design.md) — 定期実行の Web 検索の上限も同じリクエストに載る。費用の上限が flex で下がった推論の費用を数えるかは、同 change の未確認の点に含まれる
- 関連: [設定階層化 + LLMパラメータ + カスタムプロンプト](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/settings-hierarchy/design.md) — LLM のパラメータを guild 設定にする change である。本 change は tier を guild 設定にしない（Decisions）

## Goals / Non-Goals

**Goals:**

- 定期実行の生成リクエストに `service_tier: "flex"` を付け、flex の処理枠を持つモデルではその枠で生成する。
- flex の試行が 429 か 403 で拒否されたときは、今と同じリクエストで送り直し、その拒否だけでジョブの失敗回数が増えないようにする。flex の試行が遅く、共有の 120 秒の期限を使い切ったときは再送せず、今と同じくタイムアウトの失敗として数える（Decisions の「時間の上限」）。
- 実際に処理した tier を footer とログで確認できるようにする。

**Non-Goals:**

- 定期実行のスケジュールの変換（`interpretCronSchedule`）と、定期実行の提案（`proposeCronJob`）に flex を使うこと。どちらも利用者がパネルや返答で結果を待っている。
- 会話の応答に flex を使うこと。
- 定期実行の 1 回あたりの時間の上限（`GENERATION_TIMEOUT_MS`）を延ばすこと（理由は Decisions）。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 指定の方法 | リクエストの `service_tier: "flex"` | モデル ID に `:floor` を付ける方法は、flex の枠が無いモデルでもエンドポイント全体を値段の順に並べ替えるので、今と違うプロバイダーで生成するようになる。`service_tier: "flex"` は、flex のエンドポイントが無いモデルでは標準の tier で振り分けられる。workspace に既定の tier が無ければ、これは今と同じ振り分けと料金である。workspace の既定の tier（たとえば `priority`）があると、今の指定なしのリクエストはその既定を継承するが、明示した `flex` は既定を上書きするので、flex のエンドポイントが無いモデルでも今と違う tier と料金になる（Service Tiers のガイドの Workspace Default Service Tier、Open Questions）。さらに `:floor` はモデル ID を変えるので、既定のモデルがすでに `:free` などの接尾辞を持つときの組み立てと、footer と使用量の記録に出るモデル名の扱いが要る |
| 対象のリクエスト | `generateScheduledResponse` が送る生成のリクエストだけ。Web 検索に失敗した後の検索なしの再送にも付ける | Non-Goals のとおり、ほかの 2 つは利用者が待っている |
| flex で送れなかったときの再送 | flex の試行が、応答を受け取る前に HTTP 429（`RateLimitError`）か 403（`ModerationError`）で失敗したら、`service_tier` を外したリクエストを 1 回だけ送る | 値段が flex のエンドポイント以下のエンドポイントが無いモデルでは、flex の枠が足りないと容量のエラーがそのまま返る（Design）。workspace が flex を許可していなければ、flex を指定したリクエストは 403 になる。どちらも flex をやめれば送れる。外したリクエストは今のリクエストと同じものである。403 は入力の検査による拒否でも返るが、その場合の再送は同じ理由で拒否されるだけで、結果は今と同じ失敗になる |
| 再送しない失敗 | 400、401、402、404、5xx、タイムアウト | flex の有無で結果が変わる理由が無い。タイムアウトの扱いは次の行で決める |
| flex の試行の 429 で、共有の制限状態を立てるか | 立てない | `handleErrorResponse` は、429 に `X-RateLimit-Reset` が付いていると `rateLimitResetAt` を立て、同じクライアントの以降のリクエストを送らずに拒否する。既定の鍵のクライアント（`ApiKeyService.clientFor` の `defaultClient`）は会話の応答と共有なので、flex の容量の都合で全サーバーの応答が止まりうる。flex の容量のエラーにこのヘッダーが付くかは未確認だが、付くとしても、立てなければ失うのは再送の 1 回が同じ 429 で失敗する可能性だけである |
| 時間の上限 | 今の 120 秒（`GENERATION_TIMEOUT_MS`）を、flex の試行と再送の合計に使う。flex の試行にだけ短い期限を置くかは**要判断**（Phase 0 で flex の待ち時間を測ってから決める） | `CronService.tick` は期限の来たジョブを 1 つずつ `await` で実行するので、上限を延ばすと、同じ tick の後ろにあるほかのサーバーのジョブがその分遅れる。期限を置かなければ、遅い flex の試行が 120 秒を使い切り、今と同じくタイムアウトの失敗として数えられる。期限を置けば再送の時間が残るが、打ち切った flex の試行が課金されるかは非ストリームのリクエストについて文書に無く、未確認である |
| 失敗回数（`fail_count`）と `last_error` | 再送で投稿できた実行は成功として扱う（`saveSuccess`）。flex の試行と再送の両方が失敗した実行は、再送の失敗の理由で 1 回の失敗として数える | ジョブは繰り返しの実行が 3 回続けて失敗すると止まる（`CronRepository.saveFailure`）。flex の容量の都合は利用者の設定の誤りではないので、それだけでジョブを止めない |
| Web 検索の再送との組み合わせ | tier の再送と、Web 検索に失敗した後の検索なしの再送は、それぞれ 1 回までとする。検索なしの再送は、失敗した試行と同じ tier で送る。tier の再送に Web 検索を残すかは、[サーバーツールの費用の上限](../server-tool-cost-limit/design.md) が実装されていればその実行ごとの予算の規則に従う（同 change の Decisions の「定期実行」の行） | 1 回の再送で変えるのを 1 つにすると、どの変更で送れたかがログで分かる。最も多い場合は 3 回のリクエストになり、合計で上の 120 秒に収める。同 change が無い間は tier の再送も Web 検索を載せるので、Web 検索を載せたリクエストは 1 回の実行で 2 回になりうる。429 か 403 で拒否された flex の試行で検索が実行され課金されるかは未確認であり、Phase 0 で確認する |
| 有効にする単位 | guild 設定にせず、すべてのジョブに常に付ける。待ち時間の延びと、次の行の費用の条件を受け入れるかは**要判断**（Phase 0 の実測を見て運営者が決める） | モデルは同じである。どのプロバイダーに flex の枠があり、いつ足りなくなるかは、サーバーの管理者に判断できない。利用者から見える違いは投稿の遅れで、その上限は今と同じ 120 秒である |
| 費用が今より下がるか | 下がるとは限らない。flex の枠を持つモデルのうち、標準のエンドポイントより安い flex の枠があるモデルだけに送るかは**要判断**（Phase 0 で費用を比べてから決める） | flex のリクエストは flex のエンドポイントを先に試し、そこで処理できれば、その値段で課金される（Design）。値段の上限は flex のエンドポイントの値段であり、今の振り分けが選ぶエンドポイントの値段ではない。flex のエンドポイントより安い標準のエンドポイントがあるモデル（2026-12-20 の `z-ai/glm-5.3-flash` など）では、今の振り分けがその安いエンドポイントを選んでいれば、flex にすると高くなる。モデルごとに送るかを決めるには、生成のたびにエンドポイント一覧の値段を読む仕組みが要る |
| 処理した tier の表示 | Responses の結果の `service_tier` を読み、LLM 詳細表示が有効なとき、`default` でも `null` でもなければ footer に `Tier: flex` のように出す。`Cron run` のログにも出す | flex で生成したかは結果にしか出ない（リクエストの指定どおりになるとは限らない）。会話の応答の結果もふつう `default` を返すので、`default` を出すと会話の footer が増えるだけになる。使用量の記録（`usage_logs`）には列を足さず、費用の比較にはログを使う |

## Design

### 今の動作

`CronService`（`src/services/cronService.ts`）は 60 秒ごとの `tick` で、期限の来たジョブを `dueJobs` の順に 1 つずつ実行する。
1 回の実行（`perform`）は、生成を `withTimeout` で `GENERATION_TIMEOUT_MS`（120 秒）に制限し、超えると `CronRunError("timeout")` で失敗する。
失敗すると `saveFailure` が `fail_count` を 1 増やし、`last_error` に理由を残し、繰り返しのジョブが 3 回続けて失敗すると止めて作成者に知らせる。
成功すると `saveSuccess` が `fail_count` を 0 に戻す。

生成は `ChatService.generateScheduledResponse`（`src/services/chatService.ts`）が行う。
無料モデル限定の確認（`assertScheduledModel`）の後、サーバーの鍵か既定の鍵（`ApiKeyService.resolveForGuild`）のクライアントで、ストリームでない `chat` を 1 回送る。
ジョブが Web 検索を使い、サーバーで Web 検索が有効なら `openrouter:web_search` を載せ、Web 検索の失敗（`WebSearchFailedError`）のときだけ検索なしで 1 回送り直す。
リクエストに `service_tier` は無く、結果の `service_tier` も読んでいない（`src/llm/openrouter.ts` の `readResultMetadata` が読むのは `model`、`provider`、`usage` だけである）。

エラーは `handleErrorResponse` が HTTP の状態で分ける。
429 は `RateLimitError` になり、`X-RateLimit-Reset` があればクライアントの `rateLimitResetAt` を立てる。
403 は `ModerationError` になる。
HTTP 200 で `status: "failed"` の結果は `throwForFailedResponse` がエラーの `code` で同じように分ける。

### OpenRouter の flex の振る舞い

OpenAPI 定義の `ResponsesRequest.service_tier` は `auto`、`default`、`fast`、`flex`、`priority`、`scale`、`ultrafast` を取り、既定は `auto` である。
結果は最上位の `service_tier`（`BaseResponsesResult`）で、実際に処理した tier を返す。
モデルのエンドポイント一覧（`GET /api/v1/models/{author}/{slug}/endpoints`）では、flex のエンドポイントが `service_tier: "flex"` と、その枠の値段の `pricing` を持つ。

service tiers のガイドによると、`service_tier: "flex"` のリクエストは次のように振り分けられる。

- flex のエンドポイントを値段の順に先に試す。
- 落ちる先は、入力と出力の値段の両方が flex のエンドポイント以下のエンドポイントに限られる。flex のエンドポイントがそのモデルで最も安いときは落ちる先が無く、flex の容量のエラーがそのまま返る。
- そのモデルに flex のエンドポイントが 1 つも無ければ、ふつうに振り分けて標準の値段で処理する。
- 課金は、実際に処理したエンドポイントの値段に従う。
- workspace の管理者が flex を許可していないとき、flex を明示したリクエストは 403 で拒否される。workspace の既定の tier は、リクエストが `service_tier` を持たないときにだけ使われる。

2026-12-20 にエンドポイント一覧を読むと、flex の値段とほかの枠の関係はモデルによって違った。
`google/gemini-3.5-flash-lite` では、flex のエンドポイントは標準の半額で、標準のエンドポイントはどれも flex より高いので、flex の容量が足りなければ容量のエラーになる。
`z-ai/glm-5.3-flash` では、flex のエンドポイントが 2 つあり、高いほうの flex のエンドポイントより安い標準のエンドポイントがある。
flex のリクエストは flex の枠が足りないときそこへ落ちられるが、flex のエンドポイントで処理できたときは、その flex の値段で課金される。
`:free` の無料モデルを使うサーバーでは、flex のエンドポイントが無ければ今と変わらない。

待ち時間と失敗について、OpenRouter のガイドは「処理の優先度が低い」としか書いていない。
OpenAI に直接送る場合の文書は、flex は応答が遅く、容量が足りないと HTTP 429（`code: "flex_unavailable"`、その試行は課金されない）を返すとし、タイムアウトを 15 分に延ばす例を示す。
同じ文書は、OpenAI の flex を段階的に終えるとし、GPT-6.2 Astra と GPT-6.2 Sol と今後のモデルには flex を用意しないと書いている（2026-12-20 に読んだ）。
OpenRouter が flex の容量のエラーをどの HTTP 状態とヘッダーで返すか、HTTP 200 の `status: "failed"` で返すことがあるかは未確認である。

### 変更対象ファイル

- 修正: `src/types/index.ts` — `ChatCompletionRequest` に `service_tier` を、`ChatCompletionResponse` に処理した tier を足す
- 修正: `src/llm/openrouter.ts` — `readResultMetadata` で結果の `service_tier` を読む。429 で `rateLimitResetAt` を立てない指定を `chat` に足す
- 修正: `src/services/chatService.ts` — `generateScheduledResponse` の `request` に `service_tier: "flex"` を付け、Decisions の条件で `service_tier` を外して送り直す。使用量の記録は今と同じく実行ごとに 1 行で、最後に受け取った結果の `usage` を使う
- 修正: `src/services/cronService.ts` — `Cron run` のログに処理した tier と、tier の再送をしたかを足す
- 修正: `src/utils/chatContainerBuilder.ts` — `buildUsageDetailsText` に `Tier:` を足す（`default` と `null` では出さない）
- 修正: `README.md` — 定期実行の費用の説明に、flex の枠を持つモデルでは flex の枠で生成すること、費用はモデルによって下がることも上がることもあること、投稿が遅れることがあることを書く。Decisions の「費用が今より下がるか」で flex を送るモデルを絞ると決めた場合は、その条件に合わせて書く

## Tasks

### Phase 0: 実測

- [ ] 本番で定期実行に使われているモデル（`usage_logs` の `source = 'cron'` の `model`）について、エンドポイント一覧で flex の枠の有無と値段の関係を調べる（費用はかからない。値はリポジトリに書かない）
- [ ] flex の枠を持つモデルの 2 つ以上（値段で落ちる先があるものと無いもの）に、定期実行と同じ形のリクエストを `service_tier: "flex"` の有無で数回ずつ送り、待ち時間、処理したエンドポイントと tier、`cost`、失敗したときの HTTP 状態とヘッダーと本文を記録する（有料）。flex の有無で `cost` を比べ、flex が高くなるモデルがあるかを見る。Web 検索を載せた flex の試行が 429 か 403 で拒否されたとき、その試行に検索の課金があったかを、生成の記録（`GET /api/v1/generation`）か OpenRouter の利用履歴で確認する
- [ ] 実測の結果で Decisions の**要判断**の行を決め、`status` を `planned` にする

### Phase 1: 実装

- [ ] `service_tier: "flex"` を付け、429 と 403 のときだけ外して 1 回送り直すこと、ほかの失敗では送り直さないこと、Web 検索の再送と合わせても各 1 回までであることをテストで固定する
- [ ] flex の試行の 429 で `rateLimitResetAt` が立たず、外した再送の 429 では今と同じく立つことをテストで固定する
- [ ] 再送で投稿できた実行で `fail_count` が増えないことをテストで固定する
- [ ] footer の `Tier:` とログの tier を足し、`bun run preview` に定期実行の flex の例を足す
- [ ] 定期実行を有効にして `bun run e2e cron` を、Web 検索も有効にして `bun run e2e cron-search` を実行する
- [ ] `docs/changes/cron-flex-tier/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- OpenRouter が flex の容量のエラーを返す形は未確認である。429 でも 403 でもない形（HTTP 200 の `status: "failed"` や 503）で返るなら、再送の条件にその形を足す必要がある。Phase 0 で確認する。
- Web 検索を載せたリクエストで、OpenRouter が server tool のために内部で行うモデルの呼び出しも flex で処理されるかは未確認である。
- 鍵の workspace（既定の鍵の workspace と、サーバーが接続した鍵の workspace のどちらも）が既定の tier を `priority` などにしているとき、本 change は定期実行でその既定を flex で上書きする。flex のエンドポイントがあるモデルでは flex で、無いモデルでは標準の tier で処理され、workspace の既定が使われるのは tier を外した再送のときだけになる。Bot がリクエストの前に workspace の既定の tier を知る手段は確認していない（未確認）。既定の tier を持つ workspace の鍵には flex を送らないかは**要判断**である。
- OpenAI は flex を段階的に終えるとしているので、本 change で安くなりうるのは、flex の枠を持つ OpenAI 以外のプロバイダーのモデルが中心になる。どのモデルで効果があるかは、定期実行に使われるモデルと、その flex の値段が今の振り分けの選ぶエンドポイントより安いかで決まる。

## 参照

- [OpenRouter Service Tiers](https://openrouter.ai/docs/guides/features/service-tiers.md) — `service_tier` の値、flex の振り分けと値段による落ちる先の制限、`:floor`、workspace の既定と許可、結果の `service_tier`
- [OpenRouter Provider operational fields](https://openrouter.ai/docs/guides/providers/operational-fields.md) — tier のエンドポイントの作られ方と、低い tier で処理したときの課金
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `ResponsesRequest.service_tier`、`BaseResponsesResult.service_tier`（`ServiceTier`）、`PublicEndpoint.service_tier`（`PublicServiceTier`）と `pricing`
- [OpenAI Flex processing](https://developers.openai.com/api/docs/guides/flex-processing) — OpenAI での待ち時間、`flex_unavailable` の 429、段階的な終了
