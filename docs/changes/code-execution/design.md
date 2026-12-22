---
title: "コード実行（OpenRouter shell server tool）"
status: implemented
priority: medium
summary: "OpenRouter の shell server tool による hosted サンドボックスでのコード実行と、その結果の Discord 表示"
---

# コード実行（OpenRouter shell server tool）

## Why

LLM はコードを書けるが実行できないため、計算結果の検証、データの可視化、ライブラリ挙動の確認といった「書いて動かして観察する」流れを Bot の中で完結できない。
ユーザは別環境にコピーして実行する手間を強いられ、対話の流れが切れる。

OpenRouter の `openrouter:shell` server tool を使い、モデルが必要と判断したときに hosted サンドボックスでコマンドを実行できるようにする。
実行環境は OpenRouter が管理する隔離コンテナなので、Bot のホストに仮想化基盤を持つ必要が無い。

自前の microVM サンドボックス（microsandbox）は採らない。
Bot はコンテナで動くので、microVM にはホストの `/dev/kvm` を、仮想化とコンテナの層をすべて通して Bot のコンテナまで渡す必要がある。
加えて、イメージの事前取得、同時実行の制限、クラッシュ時の孤児サンドボックスの回収、ディスク上限の強制を Bot 側で実装し保守することになる。
shell server tool はこれらをすべて OpenRouter 側に持つ。
引き換えに、実行したコードと出力が OpenRouter のサンドボックスを通ること、実行時間が課金されること、beta であることを受け入れる（後述）。

## 依存 / 関連 change

- 前提（実装済み）: [Responses API への移行](https://github.com/AtefAndrus/disqord/blob/2b2a78350778992e14d014a42b09825df05718c1/docs/changes/responses-api-migration/design.md) — shell server tool は Responses API と Messages API でしか使えず、Chat Completions では 400 になる。client は `POST /responses` を使い、`usage.cost_details.server_tool_cost` と `usage.server_tool_use_details` を読み込んでいる
- 前提（実装済み）: [tool-calling-foundation](https://github.com/AtefAndrus/disqord/blob/2b2a78350778992e14d014a42b09825df05718c1/docs/changes/tool-calling-foundation/design.md) — `runToolLoop()` の `serverTools` 引数が server tool を毎ターンの `tools` へ載せ、`requestFields` が全ターン共通のリクエストフィールドを渡す
- 前提（実装済み）: [Web 検索 + ツイート展開](https://github.com/AtefAndrus/disqord/blob/5f1bfa49759e1d5ee74e97718d61adff81f2b601/docs/changes/web-search/design.md) — server tool を載せたリクエストの失敗時の再試行（後述）と、1 発言あたりの server tool 実行回数の予算を共有する相手である
- 連携: [URL の先のページと PDF を読む](../web-fetch-tool/design.md) — `openrouter:web_fetch` も server tool であり、shell を渡す返答では同じ予算を使う
- 連携: [プロンプトキャッシュの指定](../prompt-caching/design.md) — Anthropic のモデルでは、server tool を載せたリクエストでキャッシュの区切りが効かない（「shell の ServerTool の組み立て」）
- 連携: [停止中に届いた発言に起動後に答える](../missed-mention-recovery/design.md) — 停止中に届いた発言への返答でも、実行結果を同じ手順で公開する
- 連携: [chat-response-v2](https://github.com/AtefAndrus/disqord/blob/2b2a78350778992e14d014a42b09825df05718c1/docs/changes/chat-response-v2/design.md) — 実行の進捗と結果は V2 updater の tool block hook に描画する
- 連携: [画像生成](../image-generation/design.md) — 添付、component 数、合計バイト数の予算をまとめて配分する planner（`ResponseLayoutPlanner`）と、検証済みのバイト列を渡す生成物の型を同 change が定義し、本 change はそれを再利用する
- 先行: [ギルド設定変更の共通認可](https://github.com/AtefAndrus/disqord/blob/72517eb35f9d3e8928a954f83e12da2f445d9424/docs/changes/permissions/design.md) — 2 つのトグルの変更は、同 change の共通認可関数で判定する
- 先行: [設定パネル（/config の再構成）](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) — 2 つのトグルは同 change の「機能」ページの項目として足す。有効化には確認の 1 段を足す（Decisions「トグルの置き場所と確認」）
- 連携: [回答の再生成](../conversation-regeneration/design.md) — 実行結果のメッセージは回答と同じ生成に属する。再生成で置き換えられる結果メッセージは削除する（後述）
- 連携: [使用統計](https://github.com/AtefAndrus/disqord/blob/ba6200fbfa5516c3a40fbaabdc03ea185a3c60ac/docs/changes/usage-stats/design.md) — サンドボックス課金（`server_tool_cost`）を保存対象に含める
- 関連: [OAuth BYOK](https://github.com/AtefAndrus/disqord/blob/294ebc5e0ebcddc1b038e92fbee6c14c7569fb6b/docs/changes/oauth-byok/design.md) — コンテナは API キーの workspace に scope されるので、利用者の鍵で生成した場合のファイル取得は、生成に使ったのと同じ鍵で行う必要がある

## Goals / Non-Goals

**Goals:**

- コード実行を有効にした guild で、モデルが自律的に shell コマンドを実行し、結果を観察して回答できる
- 既定ではサンドボックスから外部へ通信できない。パッケージ取得に必要な最小限の通信は、guild 設定の別トグルで明示的に許可した場合だけ allowlist で開ける（二段階ゲート）
- 実行したコマンド、各コマンドの stdout / stderr / 終了状態、生成ファイル、生成画像を Discord Components V2 で表示する
- 実行中であることを、コマンドの完了を待たずに表示する
- 停止ボタンで実行中のリクエストを打ち切れる
- server tool の課金を footer に表示し、1 発言あたりの実行回数と待ち時間に上限を持つ

**Non-Goals:**

- 自前のサンドボックス基盤（microsandbox、Piston、Judge0 など）
- 会話をまたいだファイルや状態の持続。コンテナは 1 回の生成（1 回の `runToolLoop()`）の間だけ共有する
- `/run` のような、モデルを介さずコードを直接実行するコマンド。shell server tool にはモデルの tool call 以外の実行経路が無い
- 実行前のユーザ承認ボタン。承認者は実行前にコードの安全性を確実には判定できず、承認は封じ込めの代替にならない。境界は OpenRouter のサンドボックス隔離、既定のネットワーク遮断、guild 単位の二段階トグルが担う
- Anthropic Messages API 向けの `openrouter:bash`
- ユーザの添付ファイルをコンテナへ持ち込むこと（Files API と `file_ids`）

**将来別 change 候補:**

- 会話単位の持続コンテナ → `container_reference` の ID を会話の `session_id` から導けば実現できる。network policy がコンテナ起動時に固定される制約（後述）とファイル保持期間の扱いを決める必要があるため、別 change とする
- 添付ファイルのコンテナ持ち込み → Files API へのアップロードと `environment.file_ids`
- 生成ファイルの永続化 → `POST /api/v1/containers/{container_id}/files/{file_id}/promote` は、コンテナのファイルを workspace の永続的な文書ストレージへ複製し、コンテナより長く残る file ID を返す（2026-09-23 に OpenAPI 定義で確認、未実測）。複製は workspace のストレージ容量を消費し、workspace は Bot の API キー全体で共有されるので、採るかどうかは保持期間と guild どうしの分離とあわせて決める候補である

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 実行基盤 | `openrouter:shell` server tool | ホストに KVM や常駐プロセスを要さず、隔離、リソース上限、タイムアウト、出力上限を OpenRouter が強制する。tool に対応するモデルなら、提供元を問わず使える |
| engine | `"openrouter"` に固定する | 既定の `"auto"` は OpenAI のモデルで OpenAI 自身の hosted shell を使い、出力 item が `shell_call` になる。engine を固定すれば、どのモデルでも item の形（`openrouter:shell`）、コンテナとファイルの API、課金が同じになる |
| tool の渡し方 | `runToolLoop()` の `serverTools` に載せる。`IClientTool` は作らない | 実行は OpenRouter 側で完結し、Bot が受け取るのは結果の item だけである。client tool として包むと、実行の往復が 1 ターン増え、引数検証や timeout の実装が二重になる |
| コンテナの単位 | `environment: { type: "container_reference", container_id: "run_<messageId>_<乱数 8 桁の 16 進>" }`。ID は `runToolLoop()` の開始時に一度だけ採番し、その生成の全ターンで使う | `runToolLoop()` は client tool を挟むと同じ生成の中で複数回リクエストする。`container_auto` は、`session_id` が無く、再送した会話に過去の `container_id` も含まれない場合、リクエストごとに別コンテナになり、ターンをまたぐとファイルが消える。message ID だけを ID にしない理由は、同じ発言に対する再生成（[conversation-regeneration](../conversation-regeneration/design.md)）やリトライが同じコンテナに当たり、前回の生成のファイルや実行中のコマンドを引き継いでしまうこと、その間に guild がネットワークのトグルを変えていると 409 になることである。ID は 1〜40 文字の英数字と `_` `-` という制約を満たす（`run_` + 最大 20 桁 + `_` + 8 桁 = 最大 33 文字） |
| `container_auto` を使わない理由 | 同上 | `container_auto` は `session_id` があると `sess_<session_id>` をコンテナ ID にする。Bot は会話履歴を読む設定の guild で、チャンネルごとの会話ウィンドウに対応する UUID を `session_id` として送っている（`chatService.ts` の `runChatLoop` が `requestFields` に載せる）。`container_auto` にすると、コンテナが暗黙にこの会話単位になり、途中でネットワークのトグルを変えた guild のリクエストが 409 になる。コンテナの寿命を別の目的のフィールドに左右させない |
| ネットワーク既定 | `network_policy` を送らない（= `disabled`） | 最小権限。実測でも既定のコンテナから `pypi.org` へは接続できなかった |
| ネットワーク許可時 | `{ type: "allowlist", allowed_domains: [...] }`。既定の一覧は `pypi.org` / `files.pythonhosted.org` / `registry.npmjs.org`。一覧に書けるのは完全一致のホスト名だけで、`*` を含む項目は起動時に拒否する | OpenRouter の allowlist は glob を受け付け、docs は `["*"]` を無制限の egress の指定として案内している。`*.*` のような項目も事実上すべての公開ホストを許す。`*` 単体だけを弾いても無制限の egress は防げないので、glob 自体を受け付けない。このトグルが許すのは「一覧のホストへの通信」であり、用途をパッケージ取得に限定する手段は無い。パッケージのインストールは任意コードの実行を伴うため、コード実行とは別のトグルで意識して許可する |
| policy とコンテナの整合 | 1 回の生成の間は最初のターンで決めた policy を使い続ける | policy はコンテナ起動時に固定され、稼働中のコンテナへ別の policy を送ると 409 になる。guild 設定は、ほかの設定と同じく発言を受け取ったときに一度だけ読むので、返答が始まる前に無効にしても、受け取り済みの発言には効かない。`runToolLoop()` は開始時に `serverTools` を凍結して全ターンへ同じものを送る（foundation の既存の契約）。コンテナ ID も生成ごとに新しいので、別の生成の policy と衝突しない |
| 有効化ゲート | `guild_settings.code_execution_enabled`（既定 0）と `code_execution_network_enabled`（既定 0）。前者が 1 のときだけ shell tool を載せ、両方が 1 のときだけ allowlist を付ける。どちらも新しい生成を始めるときの入口の制御であり、実行中の生成は止めない | 課金と第三者サンドボックスの利用を伴うので opt-in にする。`serverTools` は生成の開始時に凍結するので、トグルを off にしても進行中の生成の残りのターンには効かない。止めたい場合は停止ボタンを使う |
| トグルの認可 | 2 つのトグルの変更は [ギルド設定変更の共通認可](https://github.com/AtefAndrus/disqord/blob/72517eb35f9d3e8928a954f83e12da2f445d9424/docs/changes/permissions/design.md) の共通認可関数 `canManageGuildSettings` で判定する。確認の 2 段では、最初の押下と確認の押下の両方で判定する | 課金を伴う実行と外部通信を一般メンバーが有効化できないようにする。確認文を表示した後に権限を外された人が、確認の押下だけで有効化できないようにする |
| トグルの置き場所と確認 | 2 つのトグルは [設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) の「機能」ページに置く。on にする操作は、ボタン → 押した本人にだけ見える確認文と「有効にする」ボタン → 反映の 2 段にする。off にする操作は 1 回の押下で反映する。`/status` は状態を表示するだけで、切り替えのコンポーネントを持たない | 有効化の前に、実行内容が OpenRouter のサンドボックスに渡り 30 日保持されるという確認文（セキュリティとプライバシー）を読ませる必要がある。1 回の押下で切り替わるボタンでは確認文を挟めない。ネットワークの許可は外部通信を広げるので、同じく確認を挟む。off は課金と外部通信を減らす方向なので確認は要らない |
| shell を載せない呼び出し | 「解説する」と定期実行には shell を載せない | 「解説する」は選んだメッセージの説明だけを求める固有の指示で動き、計算を要さない。定期実行は `runToolLoop()` を通らない単発のリクエストで、進捗も結果も表示する場所が無く、利用者が見ていない間に課金される |
| グローバルな無効化 | 環境変数 `CODE_EXECUTION_ENABLED`（既定 `false`）。`false` なら guild 設定に関係なく tool を載せない。環境変数は起動時に読むので、切り替えには Bot の再起動が要る | beta の tool であり、挙動や課金が変わったときに、再ビルドや guild ごとの設定変更なしで止められるようにする |
| 1 発言あたりの実行回数 | shell を渡す返答にだけ、server tool の実行回数の予算（約 8 回）を 1 つ持たせる。`chatService` が予算を `runToolLoop()` に渡し、loop は使い残しを返し、`chatService` の再試行はその残りから始まる。各ターンのリクエストに残り予算を `max_tool_calls` として載せ、ターンの usage の `server_tool_use_details` の回数を予算から引く。引く数は `tool_calls_requested` とし、Web 検索のエンジンが `native` か `auto` のときは `web_search_requests` を足す。このエンジンで検索の item か引用が届いたのに `web_search_requests` が無いターンは、回数が分からないターンとする。完了したターンで、usage に `server_tool_use_details` のキーごと無く、server tool の item も引用も届いていない場合は、0 回と数える。ストリームが始まる前に HTTP 400 か 403 で断られた場合は、予算を減らさない。それ以外で回数が分からないターン（ほかの失敗をしたターン、usage の無いターン、`server_tool_use_details` に回数だけが無いターン）は、そのターンに送った `max_tool_calls` の全量を消費したものとして扱う。予算が尽きたターン以降は、`openrouter:datetime` を除く server tool を `tools` から外し、`max_tool_calls` を載せない。shell を渡さない返答には予算が無く、`max_tool_calls` も載せず、server tool を最後のターンまで載せ続ける。`max_tool_calls` と `stop_server_tools_when` は loop が所有するフィールドに加え、`requestFields` から取り除く | `max_tool_calls` は 1 HTTP リクエストの上限であり、`runToolLoop()` は 1 発言で、`tool_choice: "auto"` のリクエストを最大 4 回送る（5 回目は `tool_choice: "none"` の最終ターンで、`tools` は載る。このターンで server tool が動くかは OpenRouter の文書に書かれておらず、未確認である）。固定値をそのまま全ターンへ送ると 1 発言の上限は少なくともその 4 倍になる。上限を「約」とするのは、`max_tool_calls` の値より 1 回多く動くためである（「実測で確認した事実」）。残りが 1 回でも 2 回動きうるが、予算からは usage の実績を引き、0 より小さくしないので、超えた後のターンには server tool を載せない。`max_tool_calls` は shell だけでなく全 server tool の合計に効くので、予算は shell ではなく loop が持ち、[Web 検索](https://github.com/AtefAndrus/disqord/blob/5f1bfa49759e1d5ee74e97718d61adff81f2b601/docs/changes/web-search/design.md) やページの読み取り（`openrouter:web_fetch`）と共有する。ページの読み取りは、エンジンを Exa に固定していて OpenRouter が実行するので、`tool_calls_requested` に数えられる（OpenAPI 定義の `ServerToolUseDetails`）。読み取りの item が届いたのに `tool_calls_requested` が無いターンは、回数が分からないターンとする。`openrouter:datetime` は、会話の窓があり、モデルが tool に対応し、モデルの ID が `anthropic/` で始まらない返答に載る（`chatService.ts` の `runChatLoop`）。予算の無い返答では、Web 検索が無効なときに限る。予算のある返答では、Web 検索が有効でも並べて載せる。予算が尽きて Web 検索が外れると、server tool の無いリクエストになるためである。予算が残っている間は、モデルがこれを呼んだ回数も `tool_calls_requested` に含まれて予算を減らす。`max_tool_calls` は全 server tool の合計に効き、usage からは tool ごとの回数が分からないので、これだけを除いて数えることはできない。予算が尽きた後も残すのは、トークンの分のほかに費用が掛からず、外すと、画像を開いた後のターンが Gemini で HTTP 400 になりうるためである（`chatService.ts` の `DATETIME_SERVER_TOOL` のコメント）。残した後に呼ばれた回数は、予算では数えない。OpenAPI 定義では、OpenRouter が実行した検索は `tool_calls_requested` と `web_search_requests` の両方に数えられ、プロバイダー自身の検索は `web_search_requests` にだけ数えられる。`auto` はどちらにもなりうるので、二重に数えることになっても足す。server tool が一度も動かなかったリクエストの usage には `server_tool_use_details` のキー自体が無い（「実測で確認した事実」）ので、これを全量の消費と数えると、client tool だけを使ったターンの後に shell も Web 検索も使えなくなる。ストリームが始まる前の 400 で予算を減らさないのは、tool を呼ぶにはモデルの出力が要り、その出力はストリームで届くので、始まる前に断られたなら server tool は何も動いていない、という推論による。400 は 200 が確定した後にストリームの中で届くこともある（OpenRouter の Streaming のガイド）が、そのときは全量を消費したものとして扱う。それ以外の未報告を 0 回と見なすと、実行したのに予算が減らないので、安全側に倒す。`stop_server_tools_when` は指定すると `max_tool_calls` が無視されるので、呼び出し側から指定できないようにする。shell の無い返答に予算を持たせないのは、コード実行を使わない環境のリクエストと回復の動作を変えないためである |
| 自動リトライとの関係 | shell を載せたまま再送するのは、ストリームが始まる前に HTTP 400 か、本文が会話の長さの超過（`context_length_exceeded`）を示すエラーで断られたときだけである。ストリームからイベントかコメントが 1 つでも届いた後の失敗は、内容にかかわらず、server tool が動いたかもしれないものとして扱う。`chatService.ts` の `generateChatResponse` は、何も表示しておらず client tool も実行していない失敗に限って、ツイートの画像を外した再試行、Web 検索を外した再試行、HTTP 403 で断られたときにページの読み取りと shell を外した再試行を、それぞれ 1 回まで行う。403 の再試行は、Web 検索が無効でも shell を載せていれば行う。shell の進捗を表示した後は「何も表示していない」に当たらないので、再試行せずにエラーで終える。ページの読み取りは進捗に出さないので、読み取りだけが動いた失敗は再試行できる。shell を載せて失敗した場合は、どの再試行でも shell と shell の system メッセージを外す。画像がストリームの始まる前に断られた場合は、画像だけを外す再試行に残りの予算を引き継ぎ、Web 検索も載せる。そうでない場合は予算が尽きているので、再試行に Web 検索は載らない。このときは Web 検索の system メッセージも外し、検索なしで回答したことを回答に示す。403 も、ストリームの始まる前に断られたなら何も動いていないので予算を残し、Web 検索が有効なら再試行にも載せる。Web 検索を外す再試行には、Web 検索が無効な返答と同じ条件で `openrouter:datetime` を載せるので、`anthropic/` のモデルには載せない。`runToolLoop()` の中の再送のうち、会話の長さの超過と `tool_choice: "none"` の拒否は 400 なので、ストリームが始まる前に断られたなら shell を載せたまま再送し、そうでなければ shell と Web 検索を外す。推論の item を外す再送は 404 なので、常に shell と Web 検索を外す | 失敗したリクエストが、検索の前に shell のコマンドを実行し終えていることがある。ストリームの内容から動いたかどうかを判断すると、知らない形で知らせる失敗を見落とすので、内容は見ない。実 API では、会話の長さの超過は 4 つのモデルのすべてで、ストリームが始まる前の HTTP 400 で届いた。読めない画像の拒否は、HTTP 400 で届くモデルと、ストリームの中の `response.failed` で届くモデルがあった（2026-12-22 実測）。後のモデルで画像が断られると、再試行の返答ではコード実行も Web 検索も使えない。shell を残して再送すると、同じコンテナに対する変更が二重に行われ、課金も二重になる。失敗した試行の usage は得られないので、回数は安全側に倒して数える。予算を再試行のたびに 8 へ戻すと、1 発言の実行回数がその倍まで増えうる |
| 待ち時間の上限 | `runToolLoop()` の `STREAM_WALL_TIMEOUT_MS`（1 ターン 600 秒）に任せる。これは Bot が待つ時間の上限であり、課金の上限ではない | HTTP リクエストを中断しても、サンドボックスのコマンドは最後まで動き続ける（「実測で確認した事実」）。1 call は最大 100 コマンドを順に実行でき、timeout はコマンドごとに掛かるので、中断後の実行時間も費用も Bot 側からは制限できない |
| コマンドの timeout と出力上限 | モデルが指定する `timeout_ms` / `max_output_length` と、OpenRouter 側の上限（300 秒、65,536 文字）に任せる | Bot からは個々のコマンドに介入できない。Bot 側の上限は wall-clock と `max_tool_calls` で掛ける |
| 結果の受け取り | `response.output_item.added` / `done` のうち `item.type` が `openrouter:shell` か `openrouter:web_fetch` のものを、正規化チャンク `StreamServerToolChunk` として yield する。`added` と `done` の対応は shell だけで検証する。ほかの server tool の item は、届いたことだけを同じチャンクの `seen` で知らせ、`added` と `done` の対応を検証しない。完了した `openrouter:web_search` からは、検索語と結果の URL も読む。検証は 3 層に分ける: client は item の外形、tool ごとの normalizer は tool 固有の中身、publisher は正規化済みのデータの表示だけを担う | 進捗表示と結果表示の両方に shell の item が要る。`openrouter:datetime` で `added` が必ず届くかは未確認であり、検証の対象に含めると、コード実行を使わない環境の応答まで失敗しうる。Web 検索は `done` だけで必要な情報を読める。中身の形は server tool ごとに違い、client に全種類の形を持たせると、server tool を足すたびに client を触ることになる |
| 進捗表示と結果の公開 | 生成中は進捗だけを表示する。updater に `beginServerToolBlock(key, type)` と `endServerToolBlock(key, type, outcome)` を足し、停止ボタンの横の「生成中...」の下に、実行ごとの 1 行（`コード実行 1: 実行中`）を直近 3 件まで出す。`added` で行を足し、`done` で「完了（n コマンド、うち失敗 m）」に変える。本文には混ぜず、最終表示には残さない。進捗の更新では新しいページを送らず、進捗の行が最後のページに収まらないときは行を出さない。`key` は `<ターン番号>:<output_index>`。コマンド、出力、ファイルを含む実行結果は、`runToolLoop()` が返ったあとにまとめて公開する | 実行結果を生成と並行して公開すると、ファイルの取得と Discord への送信が、本文の確定（finalization）やキャンセルと競合する。短い回答では取得が終わる前に生成が終わり、結果が出るかどうかが取得の速さで決まってしまう。生成のあとに順に公開すれば、この競合は起きない。結果が出るのが回答の完了後になる点は受け入れる。既存の `beginToolBlock(name)` / `endToolBlock(name, render)` は tool 名しか受け取らず、同じ生成の中の複数の実行を区別できないので、client tool 用にそのまま残し、server tool 用の hook を別に足す。進捗を本文に混ぜると、確定する本文から取り除く処理が要る。待っている間に見る場所は停止ボタンの横なので、そこに出す。進捗のためにページを増やすと、送信中に本文が確定した場合、停止ボタンの付いたページが最終表示の下に一時的に現れる |
| idle timeout | 変更しない | 実測で、コマンド実行中は約 0.4 秒間隔で SSE コメント行が流れ、最大の空白は約 4 秒だった。client はコメント行を heartbeat として yield するので、100 秒のコマンドでも `STREAM_IDLE_TIMEOUT_MS`（90 秒）は発火しない |
| 生成ファイルの扱い | ファイルは個々の shell call の成果物ではなく、公開の時点でコンテナから取得できた内容として扱う。全 call の `files[]` をパスで重複排除し、すべての shell の実行が検証済みの結果で終わった生成（`finishReason` が `stop` で、`aborted` で閉じた block も、検証に失敗した実行も無い）でだけ、`GET /api/v1/containers/{container_id}/files/{file_id}/content` で一度ずつ取得する。それ以外の生成では、コマンドと出力は公開するがファイルは公開しない | `file_id` はパスを符号化したもので、内容のバージョンを指さない。ある call が作ったファイルを後の call が上書きすると、前の call の参照からも新しい内容が返る。call ごとの表示にファイルを付けると、表示と中身が食い違いうる。`error` で終わった生成（timeout や中断）と、`response.incomplete` で打ち切られた生成では、コンテナ側でコマンドがまだ動いている可能性があり、書き込み中のファイルを取得しうるので、ファイルの公開を省く。loop の `status: "final"` は `finishReason` が `length` や `content_filter` の場合も含むので、`final` であることだけを実行完了の根拠にしない。検証に失敗した実行は、何をどう終えたかが分からない。1 つの返答の実行はすべて同じコンテナを使うので、検証に失敗した実行が 1 件でもあれば、成功した実行のファイルもその実行に書き換えられている可能性があり、ファイルを実行ごとに選び分けることはできない。バージョンを指定する取得手段は API に無い |
| 公開するファイルの候補 | 各 call の `files[]` だけを候補にし、コンテナのファイル一覧（`GET /api/v1/containers/{container_id}/files`）は使わない。`.` で始まる名前と、`__pycache__`、`node_modules` を途中に含むパスは候補から外す。画像を先に、その中では後の実行のファイルを先に選ぶ | 一覧はコンテナ内の全ファイルを辞書順に返し、生成物とインストールしたパッケージなどを区別できない。`files[]` は OpenAPI 定義上、その call が作成または変更したファイルを新しい順に最大 10 件までしか挙げないので、1 call で多数のファイルに触れると先に書いたファイルが候補から漏れる（Open Questions）。home の下の `.cache` や `.config` には、`matplotlib` のフォントの一覧のような、道具が置くキャッシュが入る |
| 表示の割り付け | 候補を 1 件ずつ、`GET /api/v1/containers/{container_id}/files/{file_id}` のメタデータで大きさを調べ、残りの枠に収まるときだけ取得する。添付が 10 件になったら、残りの候補は調べない。取得したバイト列は [画像生成](../image-generation/design.md) の planner の、続くメッセージを作る関数（`groupArtifacts`）に渡し、メッセージの列を確定する。中身が名前の拡張子と一致する PNG / JPEG は `MediaGallery`、それ以外は `File`。枠から漏れた分は件数だけを示す。空のファイルは添付せず、最後のメッセージの一覧に「空のファイルです」と書く | 同 change の planner は取得と検証が済んだバイト列を入力にする契約で、`files[]` の参照には大きさが含まれない。取得の前に調べないと、表示しないファイルまで取得することになる。先に全件を選ぶと、取得に失敗した 1 件の枠が空いたまま残る。Discord は、名前と中身が一致しない画像を壊れた画像として表示する。SVG は client の inline 描画が安定しないので `File` にする |
| コマンドと出力の表示 | コマンド、stdout、stderr をそれぞれコードブロックで表示する。実行 1 回を 1 通に収め、それぞれ 20 行まで、かつ 1,500 文字まで（収まらなければ 500 文字、150 文字）の先頭と末尾を表示する。文字数で縮めるときも、先頭と末尾をそれぞれ 10 行までにする。それでも収まらないコマンドは件数だけを示す。省いた実行の全文は、まとめて 1 つの `shell-output.txt` に入れて添付する。フェンスを壊さないための加工は publisher が行う: 表示用の文字列では、3 個以上連続するバッククォートの間にゼロ幅スペース（U+200B）を挟む。`shell-output.txt` の内容は加工しない | 既存の splitter は 3 連バッククォートのフェンスをチャンク境界で閉じて開き直すだけで、任意の出力に含まれるバッククォートからフェンスを守る機能は無い。1 call は最大 100 コマンドを含むので、上限が無いと結果だけで何十通にもなる。短い行の多い出力は、文字数の上限に届く前にチャンネルを縦に埋める。全文をストリームごとに分けて添付すると、10 件の枠を出力だけで使い切る |
| mention の抑止 | 実行結果を含むメッセージも、既存の payload builder（`chatContainerBuilder.ts` の `toComponentsV2Payload` などで、`allowedMentions: { parse: [] }` を常に含む）を通して送る | サンドボックスの出力に `@everyone` やロール mention を書かせて ping を発火させる経路を塞ぐ。`TextDisplay` は embed の description と違い mention を発火する。結果メッセージだけを別経路で組み立てると、この抑止が漏れうる |
| キャンセル | 停止ボタンは既存どおり `AbortSignal` で HTTP リクエストを中断する。キャンセルされた生成では実行結果を公開しない | Bot から実行中のコマンドを直接止める API は無く、中断してもコマンドは最後まで動き続ける（「実測で確認した事実」）。止まるのは、Bot が待つことと、続きの生成だけである。結果の公開は生成が返ったあとに行うので、停止ボタンの対象にはならない。公開には全体の期限を置く（後述） |
| 生成の途中の文脈 | 同じ生成の後続ターンへは、shell の item を正規化したものを `input` に再送する。`runToolLoop()` は、loop の中の履歴（`ChatMessage[]`、`ToolLoopResult.history` として返る）とは別に、その生成の間だけ保持する item の列を持つ | shell の実行のあとにモデルが client tool を呼ぶと、loop は assistant の tool call と tool の結果だけを履歴に足して再リクエストする。shell のコマンド、出力、終了状態は次のリクエストに含まれず、コンテナにファイルは残っているのに、モデルは自分が何を実行したかを知らない状態になる。Containers のドキュメントは「再送された会話の中の直近の `container_id`」に言及しており、OpenAPI 定義の入力の union（`Inputs`）も `OutputShellServerToolItem` を含むので、shell の item を `input` に再送することはスキーマ上正しく、実 API でも受け付けられた（「実測で確認した事実」） |
| 会話履歴への載せ方 | 生成が終わったあとの会話履歴には、assistant の本文だけを入れる | 内部 DTO（`ChatMessage`）に server tool の item を表す型が無く、コンテナも生成ごとに新しくなる。次の発言でモデルが参照できるのは前回の本文だけである（Open Questions） |
| 課金の表示 | `usage.cost_details.server_tool_cost` を footer に `Server tools: $…` として出す。値が報告されなかった場合は 0 と表示せず、項目ごと出さない | この値は shell に限らず、計量課金される server tool 全体の合計である。shell 以外の server tool と併用したときに内訳は分からないので、shell の費用として表示しない。実測では 126 秒の実行で推論コストの約 3 倍だった |

## Design

### 実測で確認した事実

以下は 2026-09-19 と 2026-09-20 に、`google/gemini-3.8-flash` と `engine: "openrouter"` で実際にリクエストを送って確認した。

- OpenAI 以外のモデルでも shell が動く。ストリームには `response.output_item.added`（`{type:"openrouter:shell", status:"in_progress"}`）が流れ、完了時に `response.output_item.done` が届く
- `done` の item は次の形である

```json
{
  "id": "st_tmp_a1s4siv5k9l",
  "type": "openrouter:shell",
  "status": "completed",
  "action": {
    "commands": ["mkdir -p out && python3 -c \"print(sum(range(101)))\" | tee out/result.txt", "uname -a"],
    "max_output_length": null,
    "timeout_ms": null
  },
  "output": [
    { "stdout": "5050", "stderr": "", "outcome": { "type": "exit", "exit_code": 0 } },
    { "stdout": "Linux cloudchamber …", "stderr": "", "outcome": { "type": "exit", "exit_code": 0 } }
  ],
  "files": [
    {
      "type": "container_file_citation",
      "container_id": "gen_4b33020edfc9",
      "file_id": "cfile_b3V0L3Jlc3VsdC50eHQ",
      "filename": "out/result.txt",
      "start_index": 0,
      "end_index": 0
    }
  ],
  "container_id": "gen_4b33020edfc9",
  "call_id": "call_89022",
  "arguments": "{\"commands\":[…]}"
}
```

- 同じリクエストの中の 2 回の shell call は同じコンテナ（同じ `container_id`）で実行された
- 環境は Ubuntu 22.04、Python 3.11.14、Node v22.23.2、1 vCPU、メモリ約 1.2 GB、ディスク 3.7 GB（空き約 2.5 GB）。`numpy` / `matplotlib` / `pandas` は入っている。`pip` は PATH に無く `python3 -m pip`（25.3）で使える。`npm` / `npx` / `git` / `curl` / `wget` / `jq` がある。`gcc` と `uv` は無い
- 既定のコンテナから `https://pypi.org` へは接続できず、allowlist に `pypi.org` と `files.pythonhosted.org` を入れたコンテナからは 200 が返った
- コマンドの実行中は約 0.4 秒間隔で SSE コメント行（`:`）が流れる。`sleep 100` の間も途切れず、最大の空白は約 4 秒だった
- 課金は `usage.cost_details.server_tool_cost` に出る。数秒で終わる実行で $0.003（30 秒の最低課金）、`sleep 100` を含む 126 秒のリクエストで $0.0127 だった。同じリクエストの推論コストは $0.0040 である
- `usage.server_tool_use_details` に `tool_calls_requested` / `tool_calls_executed` が出る。server tool が動かなかったリクエストの usage には、このキー自体が無い（2026-12-22 に両モデルで確認）

以下は 2026-12-22 に確認した。コンテナと再送の項目は、`google/gemini-helium` と `deepseek/deepseek-v4.1-flash-1214` で、`container_reference` の環境を指定して確認した。モデルの対応、`max_tool_calls`、中断、`pip install` の項目は、`google/gemini-3.8-flash` ほかで確認した。

- 返る `container_id` は、採番した `run_<message ID>_<8 桁の 16 進>` と同じ文字列だった（両モデル）
- 同じ ID を指定した別のリクエストが、前のリクエストが home の下に書いたファイルを読めた（Gemini）。DeepSeek はファイルを `/root` の下に書いたので、この確認にならなかった。home は `/workspace/home` である
- home の外（`/root`）に書いたファイルは `files[]` に出なかった
- shell の item から `arguments` を除いたものを、`reasoning` の item の後、function call の item の前に置いて再送すると、受け付けられ、モデルはその出力の内容を答えた（両モデル）。item を除いて送ると、DeepSeek は内容を答えられなかった。Gemini は推論の item だけでも答えたので、Gemini では対照にならない
- server tool の実行の回ごとに、`encrypted_content` が `openrouter-server-tool.` で始まる `reasoning` の item が届く。ほかの推論の item と同じく再送して問題は無かった
- tool に対応しないモデルに shell を渡すと、返答自体が HTTP 404（`No endpoints found that support tool use`）で失敗した
- `max_tool_calls` は全 server tool の合計に効いたが、渡した値より 1 回多く動いた（2 を渡すと 3 回、1 を渡すと 2 回）
- 接続を中断しても、サンドボックスのコマンドは最後まで動き続けた
- 許可したホストを `pypi.org` と `files.pythonhosted.org` だけにした設定で、`pip install` が成功した
- `GET /containers/{container_id}/files/{file_id}` は `id` / `container_id` / `bytes` / `created_at` / `path` / `source` を返し、`/content` は `application/octet-stream` で中身を返した

実測で遭遇した注意点が一つある。
`pip install` を含む 7 コマンドを 1 call にまとめたリクエストが 16 分たっても完了しなかった（client 側で打ち切った。原因は未特定で、再現は試していない）。
`timeout_ms` を各 20 秒に指定した同種のリクエスト（`pip install` は含まない）は 34 秒で完了した。
Bot 側の wall-clock 上限（600 秒）が効くことが前提になる。

### アーキテクチャ

```text
messageCreate
  → chatService.generateChatResponse()
      guild 設定を読む → コンテナ ID を採番 → shell の ServerTool を組み立てる（無効なら載せない）
  → runToolLoop({ serverTools, serverToolBudget })
      → OpenRouterClient.chatStream()            POST /api/v1/responses（max_tool_calls = 残り予算）
          response.output_item.added (openrouter:shell, in_progress)
              → StreamServerToolChunk(started)  → updater.beginServerToolBlock(key, type)
          … SSE コメント行（heartbeat）…
          response.output_item.done  (openrouter:shell, completed)
              → StreamServerToolChunk(finished) → normalizeShellItem → updater.endServerToolBlock(key, type, outcome)
          response.output_text.delta → 既存の本文ストリーム
      ターン終了: usage から予算を引き、正規化済みの item をその生成の文脈に足す
  → runToolLoop() が返る（正規化済みの item の列を結果に含める）
  → messageCreate の finalization: 本文のメッセージを確定する
  → shellResultPublisher: 実行結果を送る → ファイルを選んで取得 → layout planner → 添付を送る
```

### `StreamServerToolChunk`

`chatStream()` が yield する正規化チャンクに次を加える。

```ts
export type StreamServerToolChunk = {
  serverTool:
    | { phase: "seen"; type: string }
    | { phase: "started"; index: number; type: string }
    | { phase: "finished"; index: number; type: string; item: Record<string, unknown> };
  done: false;
};
```

`index` は `response.output_item` の `output_index`、`type` は item の `type` そのままである。
`finished` は必ず item を持つ。

client は `item.type` が `openrouter:shell` か `openrouter:web_fetch` の `output_item.added` / `done` を `started` / `finished` へ写像する。
`message`、`reasoning`、`function_call` のどれでもないほかの item は、`added` も `done` も `seen` にする。
プロバイダー自身の検索は `openrouter:` で始まらない `web_search_call` として届くので、接頭辞では選ばない。
`seen` は、失敗したターンで server tool が動いた可能性があるかと、回数の報告が欠けたターンをどう数えるかの判断にだけ使い、進捗には出さない。
loop は item の `type` の文字列を保持せず、item が届いたか、shell かページの読み取りの item が届いたか、検索の item が届いたかの真偽だけを覚える。
`type` は応答の値であり、長さも種類の数も限られないためである。
`message` の item は heartbeat にする。
完了した `reasoning` の item は推論の表示へ渡し、`added` と推論の差分は heartbeat にする。
`response.failed` と `error` イベントは、heartbeat を渡してからエラーにする。
loop が、chunk を 1 つも受け取らずに失敗したリクエストを、ストリームが始まる前に断られたものとして扱うためである。
client は shell の item の外形だけを検証する: `output_index` が function call と同じ範囲の非負整数であること、`done` が同じ `output_index` の `added` に対応すること、shell が使った `output_index` に、完了の前にも後にも別の `type` の item が届かないこと、ほかの item が使った `output_index` で shell が始まらないこと、同じ `output_index` に `done` が二度届かないこと。
違反は function call と同じく protocol error にする。
中身（shell なら `action` / `output` / `files` / `container_id`）は server tool ごとに形が違うので、tool ごとの normalizer が検証する（次節）。
normalizer の検証に失敗しても本文のストリームは続け、その実行の結果だけを「実行結果を表示できませんでした」とする。

client が `added` を受け入れた時点で保持する状態にも上限を置く。
1 ターンで追跡する shell の item は 32 件までとする。
同じ `output_index` への二度目の `added` と、`done` のあとの同じ `output_index` の再利用は拒否する。
これらの違反も protocol error にする。
完了した item の上限（次節）だけでは、`added` のまま完了しない item を大量に送られたときの保持量を縛れないためである。

`runToolLoop()` はこのチャンクを idle timer のリセットとして扱い、`<ターン番号>:<index>` を key にして updater の `beginServerToolBlock` / `endServerToolBlock` へ渡す。
`output_index` はリクエストごとに 0 から振り直されるので、key にターン番号を含める。
`openrouter:web_fetch` は updater へ渡さず、取得の記録（[URL の先のページと PDF を読む](../web-fetch-tool/design.md)）にだけ使う。
渡すと、進捗を何も表示していないのに `chatService` が「表示した」と見なし、読み取りを外した再試行をしなくなるためである。
tool call の蓄積、`finishReason` の導出、byte 予算には関与させない。
server tool の実行は OpenRouter 側で完結し、loop が dispatch する対象ではないためである。

`started` のまま `finished` が届かずにターンが終わった block（キャンセル、timeout、エラー、`response.incomplete`）は、loop がターンの終了時に `endServerToolBlock(key, type, { kind: "aborted" })` を呼んで閉じる。
updater は「実行中」の表示を「中断されました」に変える。

### item の正規化と保持の上限

`finished` の item は、表示にも再送にも、そのままは使わない。
tool ごとの normalizer（shell では `normalizeShellItem`）が中身を検証し、既知のフィールドだけを持つ正規化済みの item を作る。
shell の場合は `type` / `id` / `status` / `call_id` / `container_id` / `action.commands` / `output[]`（`stdout` / `stderr` / `outcome`）/ `files[]` / `error` を残し、`action` と重複する `arguments` と未知のフィールドは落とす。
`id` を残すのは、同じターンの server tool の推論の item（`encrypted_content` が `openrouter-server-tool.` で始まるもの）が、この `id` を参照しているためである。

`status` は `completed` / `incomplete` / `failed` だけを受け付け、ほかの値の item は検証失敗とする。
ログには受け付ける値だけをそのまま書き、ほかの値は `unrecognized` と書く。
検証していない item の文字列をログに書くと、利用者のコマンドや出力がログに残りうるためである。

正規化の結果は 2 種類に分ける。
コマンドが実行された item（`output[]` を持つ）と、実行の前にサンドボックス側で失敗した item（`status: "failed"` と `error` を持ち、`output` を持たない。コンテナ数の上限に達した場合など）である。
後者は検証エラーではなく正常な失敗応答なので、`error` を 1,000 文字までに切り詰めて保持し、表示と再送の両方に使う。
表示では、コマンドの非ゼロ終了、コマンドの timeout、サンドボックス自体の失敗を別の文言にする。
item の `container_id` と、`files[]` の各参照の `container_id` は、Bot がこの生成のために採番した ID と一致しなければならない。
ただし OpenAPI 定義では item の `container_id` は省略可能で、実行の前に失敗した item には無いことがある。
実行の前の失敗で `container_id` が無い item は失敗応答として受け入れ、その item からはファイルを取得しない。
一致しない item は検証失敗として扱い、一致しない参照は `files[]` から落とす。
コンテナは Bot の API キーの workspace 全体で共有される名前空間にあり、OpenRouter 側の隔離は guild どうしを分けない。
応答に含まれる ID をそのまま取得先に使うと、別の guild の生成のコンテナが取得の対象になりうる。
`file_id` は英数字と `_` `-` だけ、200 文字までを受け付け、URL のパス要素として percent-encode して使う。
採番した ID と、API が返す `container_id` は同じ文字列だった（「実測で確認した事実」）。

検証に失敗した item は、表示では「実行結果を表示できませんでした」になり、再送の対象から外す。
表示と再送が同じ正規化結果を使うので、「表示できないが再送はされて次のリクエストを壊す」状態にならない。

loop が 1 回の生成で保持する正規化済みの item は、16 件かつ直列化後の UTF-8 で合計 1 MiB までとする。
上限を超える item は保持せず、件数だけを数えて「n 件の実行結果は大きすぎるため表示できません」と示す。
SSE のフレーム上限は 1 イベントの大きさしか縛らないので、複数の item が積み上がる量はここで縛る。

`ToolLoopResult` は、shell を実行しようとした生成についてだけ、次の記録を `shellRuns` として持つ。
`final` / `cancelled` / `error` のどれで終わっても付き、公開する側はこの記録だけから何を出せるかを決める。

```ts
export interface ShellRunRecord {
  containerId: string;
  /** 正規化済みの item。完了した順 */
  items: ShellItem[];
  /** 検証に失敗した実行の数 */
  unreadableCount: number;
  /** 保持の上限を超えたため残さなかった実行の数 */
  omittedCount: number;
  /** 完了しないままターンが終わった実行がある。または、実行の後に、shell を渡したターンがストリームの途中で失敗した */
  aborted: boolean;
}
```

shell の実行を始めた試行は進捗を表示しているので、`chatService` は再試行しない。
再試行の記録に、失敗した試行の実行が混ざることは無い。

### 大きな item と SSE のフレーム上限

client は 1 行の SSE フレームを `MAX_SSE_FRAME_BYTES`（1 MiB）で打ち切っている。
shell の `done` の item は全コマンドの stdout と stderr を 1 フレームに載せるので、この上限を超えうる。
出力上限の既定値（1 ストリーム 16,384 文字）でも、32 コマンド分の stdout と stderr が埋まれば 1 MiB に達し、モデルが上限の 65,536 文字を指定すれば 9 コマンドで達する。

上限は 4 MiB に引き上げる。
有限の上限は残す。
上限が無いと、壊れたストリームや悪意のあるストリームでメモリを使い切るためである。
4 MiB を超えるフレームは現行どおり protocol error になり、そのターンはエラーで終わる。
この場合、normalizer の検証失敗のように「その実行の結果表示だけを諦めて本文は続ける」扱いにはできない。
フレームを捨てて読み進めるには行の終端まで読み飛ばす必要があり、その間に届くはずの `response.output_item.done` を失ったまま function call の整合を判定することになるためである。
4 MiB を超える item のフィクスチャをテストに加え、protocol error になることを固定する。

### 生成の途中の文脈

ターンが `tool_calls` で終わって次のリクエストを組むとき、そのターンまでに保持した正規化済みの item を、assistant の function call より前の位置で `input` に再送する。
再送する item の列は、直列化後の UTF-8 で 64 KB までとする。
超える場合は、古い item から順に `stdout` / `stderr` を先頭と末尾だけ残して切り詰める。
それでも超える場合は、古い item から順に列から外す。
1 件だけで 64 KB を超える item は、出力をすべて落として `action.commands` と `outcome` だけにし、なお超えるなら外す。
切り詰めた箇所と落とした箇所には、省いた文字数を示す目印（`[N characters omitted]`）を入れ、モデルが空の出力と取り違えないようにする。

再送する item の大きさは、client tool の結果に使える文脈の残量からも引く。
引くのは、次のリクエストに載せる列全体を 64 KB に収めた後の大きさである。
新しい実行が加わると古い出力が切り詰められるので、ターンごとの大きさを足し続けると、送らない出力の分まで残量が減る。
会話がモデルの扱える長さを超えて再送するときは、直前のターンの tool の結果と同じく、shell の item の出力もすべて落とす。

内部 DTO には、`OpenRouterClient` が `input` へそのまま写す型を 1 つ足す。

```ts
/** 生成の間だけ使う。会話履歴へは保存しない */
export interface ServerToolItemMessage {
  role: "server_tool_item";
  item: Record<string, unknown>;
}
```

生成が終わって `ToolLoopResult.history` として返すときは、この型のメッセージを取り除く。
以後の発言の文脈は Discord から組み直すので、shell の item が次の応答へ持ち越されることは無い。

再送する item は、OpenAPI 定義の `Inputs` が受け付ける `OutputShellServerToolItem` の形に合わせる。
`reasoning` の item の後、function call の item の前に置く。
コマンドの出力を `system` メッセージへ入れることはしない。
出力は信頼できないデータであり、指示としての優先度を与えないためである。

### shell の ServerTool の組み立て

```ts
function buildShellTool(
  containerId: string,
  networkEnabled: boolean,
  allowedDomains: readonly string[],
): ServerTool {
  return {
    type: "openrouter:shell",
    parameters: {
      engine: "openrouter",
      environment: {
        type: "container_reference",
        container_id: containerId,
        ...(networkEnabled && {
          network_policy: { type: "allowlist", allowed_domains: [...allowedDomains] },
        }),
      },
    },
  };
}
```

`chatService` は guild 設定を読んだあと、`CODE_EXECUTION_ENABLED` と `code_execution_enabled` の両方が有効で、モデルが tool に対応するときだけこの tool を `serverTools` に入れる。
shell は、Web 検索、ページの読み取り、`openrouter:datetime` と並べて載せ、それらを置き換えない。
`openrouter:datetime` は、`anthropic/` のモデルには、最初のリクエストでも再試行でも渡さない。
渡すと、キャッシュの区切りが無視されるためである（[プロンプトキャッシュの指定](../prompt-caching/design.md)）。
同じことは `openrouter:web_search` でも起きたので、測っていない shell でも起きると見なす。
したがって、`anthropic/` のモデルでコード実行を有効にすると、server tool を載せていなかった返答でも、プロンプト全体が書き込まれ、次の返答が前の返答のキャッシュを読まない可能性が高い。
区切りの送り方は、shell の有無で変えない。
shell を載せるときは、ファイルを home の下に書くこと、通信できるホスト、コマンドの出力が非信頼データであることを伝える system メッセージを付ける。
コンテナ ID は `run_${requestId}_${randomBytes(4).toString("hex")}` として、`runToolLoop()` を呼ぶ直前に一度だけ採番する。
`max_tool_calls` は `requestFields` ではなく、loop が残り予算から毎ターン計算して載せる。
`requestFields` は全ターンに同じ値を送る仕組みなので、ターンごとに減る値には使えない。

モデルの `supported_parameters` に `tools` が無いとき、またはモデルの情報を取得できないときは、shell もその system メッセージも載せない。
tool に対応しないモデルに shell を渡すと、返答自体が HTTP 404（`No endpoints found that support tool use`）で失敗するためである。
OpenRouter は server tool を「どのモデルでも使える」と説明しているが、shell には当てはまらない。
モデルの情報は、会話履歴も Discord 操作も使わない返答でも、コード実行が有効なら調べる。
Bot が自分の機能を説明する system メッセージでも、このモデルではコード実行を使えないと伝える。

### 実行結果の表示と公開

実行結果は、`runToolLoop()` が返ったあと、`messageCreate` が本文を確定してから公開する。
公開は `shellResultPublisher` が所有し、本文のメッセージに続く別のメッセージとして、実行の順に送る。

```text
実行ごとに 1 通:
  見出し（### コード実行 n: 成功 など）と成否の色（成功 GREEN / 失敗あり RED / タイムアウトあり ORANGE）
  コマンドごとに: コマンド、stdout、stderr（あれば）、終了コードが 0 以外またはタイムアウトならその旨
最後に 1 通（添付か警告があるときだけ）:
  画像（MediaGallery に PNG / JPEG）
  その他のファイルと、省いた出力の全文 shell-output.txt（File）
  表示できなかったものの警告
```

- 成否は `outcome` で判定する。`{type:"exit", exit_code:0}` だけが成功で、0 以外の終了コード、`{type:"timeout"}`、結果の無いコマンドは失敗として色と文言を変える。タイムアウトとほかの失敗が両方あるときは、タイムアウトの色にする
- サンドボックスの失敗で実行されなかったコマンドには、画面でも `shell-output.txt` でも、終了コードではなく「実行されませんでした」と書く
- 実行の番号は、表示できる実行だけに、完了した順に振る
- 生成ファイルは、全実行の `files[]` をパスで重複排除したものを 1 回ずつ取得する。内容は取得した時点のものであり、どの実行が作ったファイルかは表示しない
- 1 ファイルの上限と合計の上限は、メタデータのサイズではなく、実際に読み取ったバイト数で強制する。メタデータを調べたあとにファイルが大きくなっている場合があるためである
- 添付の枠（1 回の生成で 10 件、合計 `MAX_ATTACHMENT_TOTAL_BYTES`）は、出力の全文、画像、その他のファイルの順に使う
- 添付の名前は、パスの最後の部分を ASCII の英数字と `.` `_` `-` に直し、重なれば番号を付ける。先頭と末尾の `.` と `_` は取り除き、続く `.` は 1 つにする。`..` で始まる名前のファイルは、候補から外さず、この名前で添付する。Discord が名前を変えると `attachment://` の参照が切れるためである
- ファイルの取得に失敗した場合は、ファイル名と「取得に失敗しました」を 5 件まで示し、残りは件数だけにして、結果の表示は続ける
- 添付を Discord が 4xx で断った場合は、添付を外して「ファイルを添付できませんでした」と示す
- 取得には、生成の支払いに使ったキーを使う。コンテナはそのキーの workspace に属するためである

公開の条件と上限は次のとおりである。

- 生成が `final` かつ `finishReason: "stop"` で終わり、`aborted` で閉じた block も、shell を渡したままストリームの途中で失敗したターンも、検証に失敗した実行も無い場合（`shellRuns` の `aborted` が `false` で `unreadableCount` が 0）は、コマンド、出力、ファイルを公開する。`final` でも `length` / `content_filter` の場合、`aborted` の block がある場合、shell の実行の後に、shell を渡したターンがストリームの途中で失敗した場合、`error` で終わった場合は、コマンドと出力だけを公開する。失敗したターンは、届いていない shell の実行で、前の実行のファイルを書き換えたかもしれないためである
- `stop` で終わった生成に検証に失敗した実行が混ざる場合は、成功した実行のコマンドと出力だけを公開し、ファイルは公開しない。「n 件の実行結果を確認できなかったため、生成されたファイルは表示しません」という警告を添える
- 保持の上限を超えて残さなかった実行（`omittedCount`）は、検証には成功しているので、ファイルの公開を止める理由にしない。残した実行の `files[]` だけを候補にする
- `cancelled` で終わった場合は何も公開しない（ユーザが止めた生成の続きを出さない）
- ファイルの取得は 1 件ずつ順に行い、1 件あたりの期限（`CONTAINER_FILE_DEADLINE_MS`）と、公開全体の期限（`PUBLISH_DEADLINE_MS`）を置く。全体の期限は、取得を打ち切り、次のメッセージの送信を止める。期限は、元の発言を確認した後の、送信の直前にも調べる。送信中のメッセージは、送れたかどうかが分からなくなるので待つ。表示し残したものがあるまま期限に達したら、送信済みのメッセージを残し、「表示を打ち切りました」と示して終える
- 公開は返答の記録の確定（`finalize`）のあとに始まるので、本文の確定を遅らせず、本文の確定が結果メッセージを書き換えたり削除したりすることも無い。結果メッセージは updater の本文の列（`messages`）には入れない。`error` で終わった場合は、エラーの通知のあとに公開する
- 公開の途中の失敗は、ログに書いて公開だけを終える。確定した回答をエラーとして扱わない
- Bot が停止を始めたら、元の発言の確認とファイルの取得を待たずにやめ、残りを送らずに終える。停止の合図は `ChatService` の `closingSignal` で受け取る
- 結果メッセージの ID は、送信のたびに `reply_results` 表へ元の発言の ID と組にして記録する。`reply_pages` には入れない。会話の窓は、登録されたページをすべて回答の本文として読み、1 つでも見つからなければそのやり取りを外すためである。記録できなかった結果メッセージは、元の発言と一緒に消せないので、その場で削除して公開を終える。削除もできなければ警告をログに書く
- publisher は、1 通を送る前ごとと、最後の 1 通を送ったあとに、元の発言がまだあるかを Discord から読んで確認する。削除されていれば（`Unknown Message`）、残りを送らず、送信済みの結果メッセージを削除する。読む権限が無いなど、ほかの理由で確認できないときや、5 秒待っても返らないときは、残りを送らず、送信済みのものは残す。一時的に見えることまでは防げない
- 元の発言が削除されたら、Gateway の `MESSAGE_DELETE` と `MESSAGE_DELETE_BULK` を受けて、返答の本文のページ（`reply_pages`）と結果メッセージ（`reply_results`）をすべて削除する（`src/bot/replyDeletion.ts`）。片方だけが残ると、何への返答か、何の結果かが分からなくなるためである。本文のページは、コード実行の有無に関係なく削除する。返答の生成中なら生成を止め、削除の後に送られたページも生成が終わったときに削除し、停止やエラーの表示は出さない。結果の公開の途中なら、公開も止め、送信中だった 1 通は送信が終わってから削除する。返答の記録とページの行は残す。品質の報告は、ページの削除のイベントからページの行を引いて消すためである。discord.js の `messageDelete` は、キャッシュに無い発言や、起動の前にアーカイブされたスレッドの発言では発火しないので使わない。Bot の停止中の削除は受け取れないので、その返答と結果メッセージは残る
- 停止中に届いた発言への返答（[停止中に届いた発言に起動後に答える](../missed-mention-recovery/design.md)）でも、同じ条件で公開する。返答の記録は生成の前に作られるので、結果メッセージの ID を記録でき、元の発言が削除されたら本文と一緒に削除する。結果メッセージは、本文と違って元の発言への返信にはしない
- 本文の数式や生成画像を載せるページは、公開の前に確定している。結果メッセージの添付の枠は 1 通ごとに数えるので、本文のページの画像とは競合しない
- [回答の再生成](../conversation-regeneration/design.md) では、作り直しが始まるときに、前の回答の公開を止め、その結果メッセージを `reply_results` から引いて削除する。一度削除した結果を復元する操作は提供しない。コンテナのファイルを取り直しても、公開時と同じ内容になる保証が無いためである

### 環境変数

| 変数 | 既定 | 用途 |
| ---- | ---- | ---- |
| `CODE_EXECUTION_ENABLED` | `false` | 機能全体の有効化。`false` なら guild 設定に関係なく tool を載せず、設定パネルと `/status` にも項目を出さない |
| `CODE_EXECUTION_ALLOWED_DOMAINS` | `pypi.org,files.pythonhosted.org,registry.npmjs.org` | ネットワーク許可時の allowlist。完全一致のホスト名だけを受け付け、`*` を含む項目や、scheme、path、port を含む項目は起動時に拒否する。50 件、カンマを含めて合計 3,000 文字までとする。50 件は OpenRouter の上限、3,000 文字は、有効化の確認文に全ホストを載せて Discord の 4,000 文字に収めるための上限である |

次の値はコードの定数にする。

| 定数 | 値 | 用途 |
| ---- | -- | ---- |
| `SERVER_TOOL_CALL_BUDGET` | 8 | shell を渡す返答の、1 発言あたりの server tool 実行回数の予算（全 server tool の合計）。実際には 1 回多く動きうる |
| `MAX_CONTAINER_FILE_BYTES` | 9 MiB | 取得して添付する 1 ファイルの上限 |
| `CONTAINER_FILE_DEADLINE_MS` | 15 秒 | 1 ファイルの取得に掛ける時間の上限 |
| `PUBLISH_DEADLINE_MS` | 60 秒 | 1 回の生成の実行結果の公開（取得と送信）全体に掛ける時間の上限 |
| `MAX_ATTACHMENT_TOTAL_BYTES` | 24 MiB | 1 回の生成で添付するファイルの合計バイト数の上限 |

添付の上限は Discord の制約から決める。
1 ファイルの既定の上限は 20 MiB、1 リクエストの合計は 25 MiB である（2026-09-24 に Discord の API リファレンスで確認）。
1 リクエストの合計にはファイル本体のほかに multipart の境界と JSON の payload（components）も含まれるので、ファイルの合計をちょうど 25 MiB にすると上限を超えうる。
そのため合計の既定を 24 MiB とし、1 MiB を payload の余裕に残す。

### DB スキーマ

`guild_settings` に 2 列を足す。

```sql
ALTER TABLE guild_settings ADD COLUMN code_execution_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE guild_settings ADD COLUMN code_execution_network_enabled INTEGER NOT NULL DEFAULT 0;
```

結果メッセージの記録には、`reply_results` 表を足す。
返答の記録が消えるときに、一緒に消す。

```sql
CREATE TABLE reply_results (
  result_msg_id   TEXT PRIMARY KEY,
  trigger_msg_id  TEXT NOT NULL REFERENCES reply_records(trigger_msg_id) ON DELETE CASCADE
);
```

切り替えは [設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) の「機能」ページで行う（Decisions「トグルの置き場所と確認」）。
どちらも Decisions「トグルの認可」の権限を要求し、権限の無い操作は設定を変えずに拒否する。

2 つの列は独立に保存する。
コード実行を off にしてもネットワークの設定値は消さず、再び on にしたときに元の値が効く。
設定パネルの表示では、保存されている値と、実際に効いている値（`CODE_EXECUTION_ENABLED` と 2 つの列を合わせた結果）の両方を示す。
2 つが食い違うのは、コード実行が無効でネットワークの保存値が有効の場合だけなので、このときに限り、保存値の下に実効値は無効であると書く。
`CODE_EXECUTION_ENABLED` が `false` なら項目自体を出さず、以前に送ったパネルに残っているボタンの押下も拒否する。
どの項目を出さないかは、`buildConfigPanel` の `options.hiddenSwitches` で渡す。
ネットワークのトグルの説明文は「一覧のホストへの通信を許可する」とし、パッケージのインストール専用であるかのような表現にしない。

### 変更対象ファイル

- 修正: `src/types/index.ts` — `StreamServerToolChunk`、`ServerToolItemMessage`、guild 設定の 2 項目を追加
- 修正: `src/llm/openrouter.ts` — `openrouter:shell` の item を `StreamServerToolChunk` へ写像し、外形を検証する。`server_tool_item` を `input` へ写す。`MAX_SSE_FRAME_BYTES` を 4 MiB にする
- 修正: `src/llm/toolLoop.ts` — `StreamServerToolChunk` を updater の server tool block hook へ渡す。server tool の実行回数の予算、item の保持の上限、生成の途中の文脈、閉じられなかった block の後始末。`ToolLoopResult` に `shellRuns` を足す
- 修正: `src/llm/contextBudget.ts` — 再送する item の大きさの見積もり
- 新規: `src/llm/serverTools/shell.ts` — `buildShellTool()`、shell の system メッセージ、`normalizeShellItem`（item の中身の検証と正規化）、再送する item の切り詰め
- 新規: `src/bot/shellResultPublisher.ts` — 実行結果の表示用の要素への変換、ファイルの選択と取得、結果メッセージの送信、期限、結果メッセージの削除
- 新規: `src/bot/replyDeletion.ts` — 元の発言が削除されたときの、生成の停止と、本文のページと結果メッセージの削除
- 新規: `src/db/repositories/replyResult.ts` — 結果メッセージの記録
- 新規: `src/llm/containerFileClient.ts` — コンテナのファイル取得（サイズ上限つきの bounded read）
- 修正: `src/services/chatService.ts` — guild 設定に応じてコンテナ ID を採番し、`serverTools` と system メッセージを組み立てる。再試行で shell を外し、残りの予算を引き継ぐ
- 修正: `src/bot/events/streamingUpdater.ts` と `src/utils/chatContainerBuilder.ts` — `beginServerToolBlock` / `endServerToolBlock` による進捗表示、footer の `Server tools:` 表示
- 修正: `src/bot/events/messageCreate.ts` — 本文の確定のあとに、生成の結果に応じて実行結果を公開する
- 修正: `src/utils/configPanel.ts` と `src/bot/events/configPanelHandler.ts` — 「機能」ページの 2 つの項目、確認文、その認可
- 修正: `src/utils/statusMessage.ts` と `src/utils/botSelfDescription.ts` — 2 つのトグルの実効値の表示。環境変数で無効なら項目を出さない
- 修正: `src/services/settingsService.ts` と `src/db/` — 2 つのトグルの保存、migration、repository
- 修正: `src/config/envVars.ts` と `src/config/index.ts` — 上表の環境変数とその検証
- 修正: `src/index.ts`、`src/bot/commands/handlers.ts`、`src/bot/events/interactionCreate.ts` — 環境変数で決まる、出さない項目と許可するホストの受け渡し、発言の削除のイベント

### セキュリティとプライバシー

- 隔離は OpenRouter のサンドボックスに依存する。コンテナは account と workspace に scope され、他テナントと共有されない（OpenRouter の説明による）
- 実行するコマンド、その出力、生成ファイルは OpenRouter のサンドボックスに渡る。コンテナの home 配下のファイルは最終利用から 30 日間保持され、公開されている API に削除の手段は無い。OpenRouter のゼロデータ保持（ZDR）の設定も、サンドボックスの中のデータには適用されない（[OpenRouter の説明](https://openrouter.ai/docs/guides/features/server-tools#privacy-and-regional-availability)）。guild の管理者が有効化する際に、この点を設定パネルの確認文に明記する
- `container_id` は Discord の message ID から導くので推測可能だが、コンテナは Bot の API キーの workspace に scope されるため、他者からは参照できない。Bot の内部では、ある発言のコンテナを別の発言が参照する経路を作らない
- ネットワーク許可時も到達できるのは allowlist のホストの 80 / 443 番だけである（OpenRouter のプラットフォーム側の制約）
- 実行の記録としてログに書くのは、コマンド数、各 exit code、出力のバイト数、`container_id`、`server_tool_cost` などの値だけであり、コマンドとその出力は書かない。ただし、OpenRouter のエラーの `message` と `metadata` は、コード実行の有無に関係なくログに書く（`openrouter.ts`）。同じ生成の後続のリクエストは過去のコマンドと出力を `input` に含むので、上流のエラー文がそれを引用した場合は、その一部がログに残る

## Tasks

### Phase A: server tool item の受け渡し

- [x] `StreamServerToolChunk` を追加し、client で `openrouter:shell` の item を写像する。外形の違反（`added` の無い `done`、`type` の食い違い、二重の `added` や `done`、完了した index の再利用（shell とほかの item のどちらが先でも）、追跡数の超過）が protocol error になること、`openrouter:web_fetch` を除くほかの server tool の item は `seen` で知らせ、外形の検証が効かないこと、既存の reasoning item と function call の処理が変わらないこと、どの処理にも当たらない item が heartbeat のままであることをテストで固定
- [x] `MAX_SSE_FRAME_BYTES` を 4 MiB にし、上限を超える shell item が protocol error になることをフィクスチャで固定
- [x] updater に `beginServerToolBlock` / `endServerToolBlock` を足し、`runToolLoop()` から `<ターン番号>:<index>` を key にして呼ぶ。閉じられなかった block を `aborted` で閉じる
- [x] `runToolLoop()` に server tool の実行回数の予算を実装する（残り予算を `max_tool_calls` に載せる、usage から引く、回数が分からないターンは全量を消費、ストリームが始まる前に断られたターンは減らさない、尽きたら `openrouter:datetime` を除く server tool を外す、そのほかの失敗の後の再送に shell を載せない、再試行へ残りを引き継ぐ、`max_tool_calls` と `stop_server_tools_when` を `requestFields` から取り除く）。コード実行が無効なら、リクエストに予算の影響が無いことをテストで固定
- [x] `normalizeShellItem`（実行された item と実行前に失敗した item の区別、`container_id` の照合、`file_id` の検証）と、item の保持の上限（16 件、1 MiB）
- [x] 生成の途中の文脈（正規化済みの item の再送と 64 KB の上限）を実装し、shell → client tool → 継続の列で、2 回目のリクエストに shell の item が含まれることをテストで固定。会話履歴へ返す前に取り除くこともテストで固定
- [x] 予算のある返答で、ページの読み取りが予算を減らし、予算と一緒に外れ、進捗に出ないことをテストで固定
- [x] 実 wire から採取した shell の item をフィクスチャにする

### Phase B: shell tool の有効化

- [x] `guild_settings` の 2 列と、設定パネルの「機能」ページの 2 項目と確認の 2 段。権限の無い操作が拒否されること（確認の押下での拒否を含む）、off にしてもネットワークの設定値が残ること、保存値と実効値の両方が表示されることをテストで固定
- [x] `buildShellTool()` と、`chatService` でのコンテナ ID の採番と `serverTools` の組み立て。モデルが tool に対応しないときは、shell とその system メッセージのどちらも渡さないことをテストで固定
- [x] `anthropic/` のモデルに、shell と並べるときも、shell を外した再試行でも `openrouter:datetime` を渡さないことをテストで固定
- [x] 環境変数と `CODE_EXECUTION_ALLOWED_DOMAINS` の検証（`*`、scheme、path、port を含む項目を拒否）

### Phase C: 結果の表示

- [x] updater の進捗表示（実行中、完了、中断）
- [x] `shellResultPublisher` の表示（成否の判定、表示用の要素への変換、バッククォートの加工）
- [x] `containerFileClient`（メタデータの取得、サイズ上限、期限）と、取得前のファイルの選択
- [x] planner による割り付け（[画像生成](../image-generation/design.md) の、続くメッセージを作る関数を使う）
- [x] `messageCreate` での公開。すべての実行が完了した `stop` の生成ではファイルまで、`length` / `content_filter` / 未完了の実行あり / `error` ではコマンドと出力だけが公開され、`cancelled` では公開されないこと、公開全体の期限で打ち切られること、本文の確定が結果メッセージに触れないこと、元の発言が削除されたら残りを送らず送信済みの結果メッセージを削除すること、元の発言を確認できないときと記録に失敗したときに公開を続けないことをテストで固定
- [x] 結果メッセージを既存の payload builder で組み立て、`allowedMentions: { parse: [] }` が付くことをテストで固定
- [x] 停止中に届いた発言への返答でも結果が公開され、元の発言の削除で結果メッセージが消えることをテストで固定
- [x] 元の発言の削除で、返答の本文のページと結果メッセージがすべて消えること、生成中と再生成中の削除では生成を止めてページも通知も残さないこと、最初のページを送る前の削除では投稿も生成もしないことをテストで固定
- [x] footer の `Server tools:` 表示
- [x] `bun run preview` に実行中、成功、失敗、timeout、中断、添付ありの fixture を追加

### Phase D: 検証とリリース

- [x] 実 API で確認する: tool に対応しないモデルに shell を渡したときの応答、返る `container_id` が採番した ID と同じ文字列であること、許可時に `pip install` が通ること、`max_tool_calls` が全 server tool の合計に効くこと
- [x] 接続を中断したあとのコンテナ側の挙動を実 API で確認する
- [x] e2e のシナリオ `code-execution`（計算、コマンドの表示、CSV の添付、footer の `Server tools:`）を追加
- [x] `bun run e2e code-execution` を実行して通す
- [x] 手動確認: 設定パネルの「コード実行」で「有効にする」を押し、確認文を読んで有効にできること
- [x] 手動確認: `matplotlib` で折れ線グラフを作るよう頼み、画像が結果メッセージに表示され、余分なファイルが付かないこと
- [x] 手動確認: 1 から 5000 までを 1 行ずつ出力するコマンドと、失敗するコマンドと、`sleep 30` を 5 秒の timeout で実行するコマンドを頼み、省いた表示、`shell-output.txt`、失敗とタイムアウトの色が見やすいこと
- [x] 手動確認: `sleep 60` の実行中に停止を押し、停止の表示になり、結果メッセージが出ないこと
- [x] 手動確認: 結果が表示されたあとに元の発言を削除し、返答の本文と結果メッセージの両方が消えること
- [x] README に、課金とデータの取り扱いを追記
- [ ] `docs/changes/code-execution/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **中断後の費用に上限を置けない**: HTTP リクエストを中断しても、サンドボックスのコマンドは最後まで動き続ける（「実測で確認した事実」）。1 call は最大 100 コマンドを順に実行でき、timeout はコマンドごとなので、停止ボタンの後の実行時間も費用も Bot 側から制限できない。OpenRouter の API キーに設定するクレジットの上限で新しいリクエストは止まるが、実行中のものは最後まで動くので、上限を超えることがある
- **完了しないリクエスト**: `pip install` を含む複数コマンドの call が 16 分たっても完了しなかった事例が 1 回ある（原因未特定）。Bot 側は 600 秒の wall-clock で待つのをやめるが、その間の課金は発生し、中断後もコマンドは動き続ける
- **home の外に書かれたファイル**: `/root` や `/tmp` に書かれたファイルは `files[]` に出ず、表示できない。shell を載せるときの system メッセージで、利用者に渡すファイルは今の作業ディレクトリ（home）に書くよう指示する
- **生成ファイルの候補の漏れ**: 各 call の `files[]` は、その call が作成または変更したファイルを新しい順に最大 10 件までしか挙げない（OpenAPI 定義の `OutputShellServerToolItem.files`）。`pip install` のように多数のファイルに触れるコマンドと同じ call で画像を書くと、画像が候補から漏れうる。漏れが実際に起きるか、起きる場合にコンテナのファイル一覧から出力用のディレクトリだけを読むなどの代替を採るかは、Phase D の Discord 上の確認で判断する
- **断られたリクエストで server tool が動いていないことは推論である**: ストリームが始まる前に断られたときは予算を減らさず、再送に shell を残す。断られた要求が server tool を動かしていれば、同じコマンドが二重に実行される。会話の長さの超過がこの形で届くことは実測したが、コマンドを実行した後の失敗がこの形にならないことは確認していない
- **ページの読み取りを拒否するワークスペース**: OpenRouter の設定で Exa を許可していないワークスペースのキーでは、Web 検索が有効な返答が 403 で断られる可能性がある（[URL の先のページと PDF を読む](../web-fetch-tool/design.md) の Risks）。再試行には Web 検索が残るが、shell は外れるので、そのワークスペースでは Web 検索を無効にするまでコード実行を使えない
- **shell を拒否するワークスペース**: OpenRouter の Server Tools の設定で `openrouter:shell` を拒否しているワークスペースのキーでは、shell を載せたリクエストが断られる（[OpenRouter の説明](https://openrouter.ai/blog/announcements/shell-tool/#disabling-tools-for-a-workspace)）。shell を外して 1 回送り直すので返答は続くが、コード実行は使えず、返答のたびに断られるリクエストが 1 回増える。断られ方が 403 になることは OpenAPI の定義（`disabled_server_tools` の説明）による。拒否する設定での実測はしていない
- **ページの読み取りの数え方は実 API で確認していない**: `tool_calls_requested` に数えられることは OpenAPI 定義の説明による。`max_tool_calls` が全 server tool の合計に効くことは実測したが、`openrouter:web_fetch` を含む組み合わせでは測っていない
- **予算を 1 リクエストの中で超えうる**: `max_tool_calls` は、渡した値より 1 回多い実行を許す。プロバイダー自身の検索は `tool_calls_requested` に数えられないので、`max_tool_calls` でも止まらない可能性がある（未確認）。Bot は検索の回数を次のターンの前に引くだけなので、`native` と `auto` では、1 回のリクエストの検索が残り予算を超えうる
- **beta**: server tool は beta で、API と挙動は変わりうる。item の中身を normalizer で検証し、想定外の形なら結果表示だけを諦めて本文は返す。外形が崩れた場合と 4 MiB を超えた場合はターンがエラーになる。`CODE_EXECUTION_ENABLED` と再起動で全体を止められる
- **実行環境は選べない**: イメージ、言語のバージョン、CPU とメモリは OpenRouter が決める。`gcc` が無いので、コンパイルを要する Python パッケージはインストールできないことがある
- **in-region endpoint では使えない**: shell とコンテナは `openrouter.ai` でのみ動き、`eu.` / `us.` の endpoint では拒否される。現行の Bot は `openrouter.ai` を使っているので影響は無い
- **コンテナの sleep**: コンテナは 5 分の idle で sleep し、再開時に復元されるのは home 配下のファイルだけである。1 発言の途中で client tool が 5 分以上かかった場合、インストール済みのパッケージやプロセスは失われる
- **生成ファイルは取得した時点の内容になる**: ある実行が作ったファイルを後の実行が上書きした場合、表示されるのは上書き後の内容だけである。実行ごとのバージョンを取得する手段は API に無い
- **実行結果は回答のあとに出る**: 生成中に見えるのは進捗だけで、コマンドや出力は回答が完了してから表示される。長い実行では、ユーザは結果を見ないまま回答を読み始めることになる
- **停止中に削除された発言の返答が残る**: Bot の停止中に元の発言が削除されると、削除のイベントが届かず、返答の本文と結果メッセージが残る。モデレータはどちらも直接削除できる
- **記録の無いメッセージは残る**: 入力の不備やエラーの通知と、ページの記録に失敗した返答は、返答の記録から引けないので、元の発言を後から削除しても残る
- **空のファイルの扱い**: 空のファイルを添付すると Discord がメッセージごと断る可能性があり、確認していないので、添付せずに、空のファイルであることを名前と一緒に示す
- **履歴に実行結果が残らない**: 次の発言でモデルが参照できるのは前回の本文だけである。「さっきのスクリプトを直して」のような依頼では、モデルは本文に書かれた範囲でしか前回を知らない。会話単位の持続コンテナ（将来別 change）と合わせて扱う

## 参照

- [OpenRouter Shell Server Tool](https://openrouter.ai/docs/guides/features/server-tools/shell) — engine、environment、network policy、上限、課金
- [OpenRouter Containers](https://openrouter.ai/docs/guides/features/containers) — コンテナ ID の決まり方、寿命、ファイルの保存と `files[]`
- [OpenRouter Server Tools](https://openrouter.ai/docs/guides/features/server-tools) — `max_tool_calls` と `stop_server_tools_when`
- OpenRouter の公開 OpenAPI 定義（`https://openrouter.ai/openapi.json`）— `GET /containers/{container_id}/files/{file_id}/content`、`POST /containers/{container_id}/files/{file_id}/promote`、`ResponsesRequest.max_tool_calls`（既定かつ最大が 30）、`Inputs` が `OutputShellServerToolItem` を含むこと
