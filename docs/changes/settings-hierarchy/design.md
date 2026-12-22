---
title: "設定階層化 + LLMパラメータ + カスタムプロンプト"
status: implemented
priority: medium
summary: "guild/channel/user 設定階層 + LLM パラメータ + カスタムプロンプト"
---

# 設定階層化 + LLMパラメータ + カスタムプロンプト

## Why

Bot の設定は Guild 単位でしか持てず、チャンネルやユーザーごとに使い分けられない。
例えば、技術チャンネルではコード向けのモデル、雑談チャンネルでは汎用モデルを使うといった運用ができない。
temperature などの LLM パラメータや、システムプロンプトを変える手段もない。

## 依存 / 関連 change

- 先行: [Responses API への移行](https://github.com/AtefAndrus/disqord/blob/2b2a78350778992e14d014a42b09825df05718c1/docs/changes/responses-api-migration/design.md) — 解決済みパラメータを全ターンへ渡す経路（`IToolLoopParams.requestFields`）は同 change が用意した。あわせて送信できるパラメータ集合が Chat Completions より狭い（後述）
- 連携: [reasoning-output](https://github.com/AtefAndrus/disqord/blob/5f1bfa49759e1d5ee74e97718d61adff81f2b601/docs/changes/reasoning-output/design.md) — reasoning の effort と token 上限は本 change の LLM パラメータで解決し、推論本文を表示するかどうかは同 change が入れた Guild 設定 `reasoning_display_enabled` で扱う
- 先行: [ギルド設定変更の共通認可](https://github.com/AtefAndrus/disqord/blob/72517eb35f9d3e8928a954f83e12da2f445d9424/docs/changes/permissions/design.md) — guild スコープと channel スコープへの書き込みは同 change の共通認可関数 `canManageGuildSettings` で認可する
- 先行: [設定パネル（/config の再構成）](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) — プロンプトと LLM パラメータの編集は、同 change の「プロンプトとパラメータ」ページと本人にだけ見える「自分の設定」のパネルに載せる。`/config` はサブコマンドを持たないので、本 change はサブコマンドや別のスラッシュコマンドを足さない
- 連携: [OAuth BYOK](https://github.com/AtefAndrus/disqord/blob/294ebc5e0ebcddc1b038e92fbee6c14c7569fb6b/docs/changes/oauth-byok/design.md) — 利用者ごとのモデルを入れると、利用者が自分のキーで払うときにも `free_models_only` を課すかを本 change で決める必要がある

## Goals / Non-Goals

**Goals:**

- モデル、LLM パラメータ、カスタムシステムプロンプトを Guild / Channel / User の各スコープで上書きできる
- モデルごとの既定パラメータを考慮して LLM パラメータを解決する
- Guild が課す制約（`free_models_only`）を、下位スコープの上書きで迂回できないようにする

**Non-Goals:**

- ロール単位の設定（解決順序にロール間の優先度が加わり、複雑になりすぎる）
- 既存の Guild 設定トグル（Web 検索、会話履歴など）の階層化
- パラメータのプリセット機能
- プロンプトのバージョン管理
- reasoning 本文の取得と表示 UI（[reasoning-output](https://github.com/AtefAndrus/disqord/blob/5f1bfa49759e1d5ee74e97718d61adff81f2b601/docs/changes/reasoning-output/design.md) が実装済み）

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| 階層化する設定 | モデル、LLM パラメータ、システムプロンプトの 3 つ | チャンネルやユーザーで使い分けたい動機があるのはこの 3 つである。既存のトグルを Guild 専用に残す理由は設計メモ「階層化する設定と Guild 専用の設定」に書く |
| 出荷の単位 | 階層化、LLM パラメータ、カスタムプロンプトを同じリリースで出し、フォルダは分けない | LLM パラメータとカスタムプロンプトを Guild スコープだけで先に出すと、後で scope を足すときにコマンドと保存先をもう一度変えることになる |
| 設定優先順位 | User > Channel > Guild > モデル既定値 | 細かいスコープが粗いスコープを上書きする |
| スレッドでの解決 | スレッドに channel スコープの上書きが無い項目は、親チャンネルの上書きを使う（User > スレッド > 親チャンネル > Guild） | スレッドは親チャンネルの話題の続きとして作られる。スレッドごとに設定し直さなくても、チャンネルの使い分けがスレッドにも効く |
| Guild 制約との関係 | `free_models_only` は、Guild のキーか Bot の既定のキーで払うときに、解決後のモデルへ適用し、違反する上書きは飛ばす。利用者が自分のキーで払うときは適用しない | `free_models_only` は Guild が費用を抑えるための方針である。ユーザーやチャンネルの上書きで有料モデルを選べると意味を失うが、利用者が自分のキーで払う費用は Guild の費用ではない |
| 無料モデル限定で価格を確認できない場合 | 通常の返信では価格が不明な User や Channel の上書きを飛ばして次の段へ進み、Guild のモデルも価格が不明ならそのまま使う。定期実行では Guild のモデルが無料と確認できなければ、その回を止める | 通常の返信は保存時に価格を確認した Guild のモデルで続けられる。定期実行は誰も見ていない時刻にも動作するため、無料と確認できないモデルで費用が発生するのを避ける |
| 「解説する」の設定 | 依頼者の支払い元とスレッドの親チャンネルを使い、キャッシュに無いチャンネルは Discord から取得する | メンションへの応答と同じ条件で設定を解決する |
| 定期実行の設定 | Guild のモデル、システムプロンプト、LLM パラメータを使う | 定期実行は Guild のジョブであり、投稿先や登録者が異なっても同じ Guild 設定を使う |
| モデル既定値の送信 | `default_parameters` は表示（実効値と由来）にだけ使い、リクエストには設定したスコープの値だけを送る | 送らなければ、プロバイダーが自分の既定値を使い、今と同じリクエストになる。Models API の既定値はモデル単位で、OpenRouter がプロバイダーを切り替えたときにそのプロバイダーの既定値と一致する保証が無い |
| ユーザー設定の単位 | Guild ごと（`guild_id`, `user_id`） | Guild の制約や運用方針は Guild ごとに違い、ある Guild 向けのプロンプトが別の Guild で適切とは限らない |
| 書き込みの認可 | 書き込みと同じトランザクションで、guild と channel は `canManageGuildSettings`、user は本人かを判定する | 保存時の管理ロールと書き込み対象で判定する |
| NULL 値の扱い | 上位スコープを継承する。空欄か空白だけのシステムプロンプトは NULL として保存する | プロンプトを空にする操作で上位の指示を継承できる |
| パラメータ形式 | JSON 文字列（SQLite カラム） | 送信できるパラメータが増えてもスキーマを変えずに済む |
| パラメータの許可リスト | 本 change が持つ対応表のキー | Models API の `supported_parameters` は Chat Completions の名前を返し、Responses API で送れる名前と一致しない |
| 出力トークン数の上限 | 保存した `max_output_tokens` はモデル詳細から求めた上限までに収める。モデル詳細が無い場合は保存値を使う | 設定した上限を保ちつつ、モデルが出力できる範囲と入力用の枠を確保する |
| カスタムプロンプトの置き場所 | Responses の `input` 先頭の system メッセージ | 設計メモ「プロンプトの置き場所と順序」に書く |
| 編集の入口 | プロンプトとパラメータは [設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) の「プロンプトとパラメータ」ページと「自分の設定」のパネルで編集する。モデルは `/model <model> [scope]` で設定する | 自由入力は modal に向き、保存値と実効値と由来を並べて見せられる。モデルは数百件から autocomplete で選ぶ必要があり、選択メニュー（最大 25 件）に収まらないのでスラッシュコマンドに残す |

## Design

### 階層化する設定と Guild 専用の設定

`guild_settings` の各カラム（`src/db/schema.ts:13-98`）を次のように扱う。

| カラム | 扱い | 理由 |
| ------ | ---- | ---- |
| `default_model` | 階層化（Guild の値になる） | 本 change の主目的である |
| `llm_params`（新規） | 階層化 | 同上 |
| `system_prompt`（新規） | 階層化 | 同上 |
| `free_models_only` | Guild 専用。解決後のモデルに対する制約として働く | 費用を抑えるための Guild の方針であり、下位スコープで緩められると意味がない |
| `web_search_enabled` | Guild 専用 | 検索ごとに課金されるので、費用の方針として Guild が決める |
| `history_enabled` | Guild 専用 | 会話履歴を読むかどうかは、その Guild のプライバシー方針として決める |
| `reasoning_display_enabled` | Guild 専用 | 推論本文を表示するかは、チャンネルに出る内容の方針として決める |
| `show_llm_details` | Guild 専用 | 表示の好みであり、階層化の需要が出たら別 change で扱う |
| `twitter_expand_enabled` | Guild 専用 | 同上 |
| `auto_reply_channels` | Guild 専用 | 値そのものがチャンネルの一覧なので、チャンネル単位の上書きと重なる |

Guild 専用のトグルは、[設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) の「応答」「機能」ページで切り替える。

### 解決順序と Guild 制約

各項目を User → Channel → Guild の順に見て、最初に NULL でない値を使う。
発言がスレッドの中にあるときは、Channel の段でスレッドの行を見て、その項目が NULL なら親チャンネルの行を見る。
LLM パラメータだけは JSON のキー単位でマージし、Guild、親チャンネル、スレッド（またはチャンネル）、User の順に重ねる。
モデル既定値はリクエストに入れず、パネルで実効値と由来を示すときにだけ、最も下に重ねて見せる。

モデルは解決した後に Guild 制約を適用する。
制約を適用するのは、その応答を Guild のキーか Bot の既定のキーで払うとき（`ApiKeyService` が解決したキーの `source` が `guild` か `default`）だけである。
利用者が自分のキーで払うとき（`source` が `user`）は、`free_models_only` が有効でも、解決したモデルをそのまま使う。
通常の返信で Guild の `free_models_only` が有効なときは、User または Channel で解決したモデルが有料か価格を確認できなければ、そのスコープを飛ばして次の段を見る。
価格の確認が `null` を返すか例外を投げた場合は、`logger.warn` を使い、管理 API で取得できるログに警告を残す。
Guild のモデルも価格を確認するが、価格が不明なら保存時に確認したモデルで応答する。
`free_models_only` を有効にする時点の確認（`src/services/settingsService.ts` の `assertCanEnableFreeOnly`）はその時点の価格に対するもので、後でモデルが有料に変わると Guild のモデルも制約を満たさなくなる。
Guild のモデルも有料と確認できた場合はリクエストを送らず、管理者に `/model <model>` で無料モデルを選び直すよう促すエラーを返す。
モデルを変更するときは、[コマンド体系の作り直し](https://github.com/AtefAndrus/disqord/blob/ba6200fbfa5516c3a40fbaabdc03ea185a3c60ac/docs/changes/command-redesign/design.md#decisions) と同じく、`ModelService.getFreshModelDetails(model)` で OpenRouter から最新のモデル一覧を取得し、選んだモデルの存在と価格を確認する。
一覧を取得できなかった場合や一覧が空の場合は、取得できなかったことを伝えて変更を保存しない。
保存の直前に最新の `free_models_only` と取得した価格を照合し、制約を満たす場合だけ保存する。
応答時にも価格を確認するのは、上書きを保存した後に `free_models_only` が有効になる場合や、モデルが有料に変わる場合があるためである。

解決結果のモデルは、`ChatService.generateChatResponse` が現在 `settings.defaultModel` を使っているすべての箇所（ツイート展開の画像対応判定、モデル詳細の取得、リクエストの組み立て）と、`messageCreate` のモデル名表示と画像対応判定で使う。
`generateChatResponse` の `ctx`（`ChatRequestContext`）はすでに `channelId` と `userId` を持つ。
スレッドの親チャンネルの ID と、解決したキーの `source` は、呼び出し側（`messageCreate`）が持っているので、`ctx` に足して渡す。
「解説する」は、依頼者の支払い元と親チャンネルの ID で設定を解決する。
チャンネルが `interaction.channel` に無ければ `channels.fetch` で取得し、取得できなければ親チャンネル無しとして解決する。
応答の許可チャンネルは、取得できたチャンネル情報で判定する。

定期実行で回答を生成するときは、Guild のモデルと LLM パラメータを使い、Guild のシステムプロンプトを先頭の system メッセージとして送る。
`free_models_only` が有効な場合は、`assertScheduledModel` と共通の価格確認で Guild のモデルが無料と確認できた回だけ実行する。
定期実行は誰も見ていない時刻にも動作するため、価格が不明な場合にその回を止め、意図しない課金を避ける。
スケジュールの解釈には、スケジュール形式を指定する専用の指示を使う。

### 書き込みの認可

- guild スコープと channel スコープ: [ギルド設定変更の共通認可](https://github.com/AtefAndrus/disqord/blob/72517eb35f9d3e8928a954f83e12da2f445d9424/docs/changes/permissions/design.md) の共通認可関数 `canManageGuildSettings` で、書き込みのたびに認可する。
  パネルの「編集」の modal の送信、「上書きを削除」の押下、`/model <model>` の実行が対象である。
- user スコープ: 本人が自分の設定だけを書き換えられる。「自分の設定」のパネルは本人にだけ見える（ephemeral）ので、他のメンバーからは押せない。Guild か既定のキーで払う応答では解決時に Guild 制約が勝つので、本人の上書きで Guild の費用方針を迂回することはできない。

スコープの認可は、保存と同じトランザクションで現在の設定を使って行う。
`/model` の user スコープで有料モデルを保存できるのは、無料モデル限定が無効か、利用者が自分のキーで支払う場合である。
無料モデル限定が有効な場合、autocomplete は有料モデルを候補から外す。
user スコープで利用者が自分のキーを持つ場合は、有料モデルも候補に含める。

### DB スキーマ変更

```sql
CREATE TABLE channel_settings (
    channel_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    model TEXT,
    system_prompt TEXT,
    llm_params TEXT,  -- JSON: {temperature, top_p, ...}
    version INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (guild_id) REFERENCES guild_settings(guild_id)
);

CREATE TABLE user_settings (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    model TEXT,
    system_prompt TEXT,
    llm_params TEXT,  -- JSON
    version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id),
    FOREIGN KEY (guild_id) REFERENCES guild_settings(guild_id)
);

ALTER TABLE guild_settings ADD COLUMN llm_params TEXT;
ALTER TABLE guild_settings ADD COLUMN system_prompt TEXT;
```

DB は `PRAGMA foreign_keys = ON` で開く（`src/db/index.ts:11`）が、`guild_settings` の行は最初の書き込み時に作られる（`GuildSettingsRepository.update` の `insertDefaultRow`）。
そのため channel や user の設定を書く前に、Guild の既定行を同じトランザクションで作っておく必要がある。

### 設定パネルでの編集

[設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) の「スコープ付き設定のページ」の形に載せる。

- 「プロンプトとパラメータ」ページ（チャンネルに公開）は guild と channel のスコープを扱う。対象のスコープを String Select で選び、channel のときは Channel Select で対象のチャンネルを選ぶ。
- 項目はモデル、LLM パラメータ、システムプロンプトの 3 つで、それぞれに選んだスコープの保存値、実際に効いている値、その値がどのスコープ由来か（モデル既定値を含む）を表示する。LLM パラメータの由来はキーごとに示す。
- LLM パラメータとシステムプロンプトは modal を開いて書き換える。LLM パラメータは 1 項目に 1 つの入力欄を置き、値が決まっている項目は選択メニューにする。Discord の modal に置ける欄は 5 つまでなので、「応答の傾向を編集」（`temperature`、`top_p`、`top_k`、`presence_penalty`、`frequency_penalty`）と「長さと推論を編集」（`max_output_tokens`、`reasoning_effort`、`reasoning_max_tokens`、`verbosity`）の 2 つに分ける。
- channel と user のスコープでは、3 項目とも「上書きを削除」で選んだスコープの値を NULL に戻して上位を継承させる。
  guild スコープでは LLM パラメータとシステムプロンプトだけを削除でき、モデルは削除できない（`guild_settings.default_model` は NOT NULL で、解決の最後の段なので継承先が無い）。
  モデルの設定は `/model <model>` で行い、パネルでは表示と上書きの削除を扱う。
- user スコープは、パネルの「自分の設定」ボタンから開く、本人にだけ見えるパネルで同じ操作を行う。
- modal のバージョンの比較、下書き、「入力を修正する」による復旧は設定パネルの仕組みを使う。下書きを直して保存したら、最初に「編集」を押したパネルを更新し、「入力を修正する」を押したエラーの表示は消す。長い設定を 3 つに分けて表示したときの前の 2 つと、前の回のエラーの表示は、本人だけに見えるまま残る。そのパネルが別のページか別の設定対象に切り替わっているか、もう書き換えられなければ、エラーの表示を更新後のパネルに変える。`channel_settings` と `user_settings` は、`guild_settings.settings_version` と同じ意味の `version` 列を行ごとに持ち、書き換えるたびに 1 増やす。modal はその行のバージョンと比べる。入力の誤りで断った下書きは、最初に modal を開いたときのバージョンを持ち続けるので、その間にほかの人が保存していれば、直して送ったときに衝突として知らせる。

### /status の表示

`/status` は状態の表示に専念し、設定を変える部品を持たない（[設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md)）。
`/status` は Ephemeral ではない返信なので、Guild の設定の要約を表示し、実行したチャンネルに channel スコープの上書きがあれば、そのモデルと、プロンプトとパラメータが設定されているかどうかを 1 項目として加える。
user スコープの値は `/status` には出さず、本人が「自分の設定」のパネルで確かめる。

### 変更対象ファイル

- 修正: `src/db/schema.ts` — `channel_settings`, `user_settings` テーブル追加、`guild_settings` へのカラム追加
- 新規: `src/db/repositories/` — channel と user の設定 Repository
- 修正: `src/services/settingsService.ts` — 階層解決と Guild 制約の適用
- 修正: `src/services/modelService.ts` — モデル既定パラメータの取得
- 修正: `src/services/chatService.ts` — 解決済みのモデル、パラメータ、プロンプトの適用
- 修正: `src/bot/events/messageCreate.ts` — 解決済みモデルでの表示と画像対応判定
- 修正: `src/bot/commands/` — `/model <model>` の scope
- 修正: `src/utils/configPanel.ts` / `src/bot/events/configPanelHandler.ts` — 「プロンプトとパラメータ」ページ、「自分の設定」のパネル、編集の modal と上書きの削除
- 修正: `src/utils/statusMessage.ts` — channel 上書きの表示

---

### LLM パラメータ

**モデルごとの既定パラメータ**:

1. `GET /api/v1/models` のレスポンスに含まれる `default_parameters` を使う。型は `object | null` なので、取得側で `default_parameters ?? {}` としてから表示用に重ねる。object の場合の中身は `temperature` / `top_p` / `top_k` / `frequency_penalty` / `presence_penalty` / `repetition_penalty` で、いずれも nullable である。
2. `ModelService` がモデル一覧をキャッシュするときに一緒に保存する。
3. `repetition_penalty` は Responses API で送れない（後述）ので、既定値に含まれていても表示の対象から外す。
4. 既定値はリクエストに入れない（Decisions の「モデル既定値の送信」）。

**送信できるパラメータと対応表**:

Responses API（`POST /api/v1/responses`、`ResponsesRequest`）で送れるパラメータの集合は、Models API の `supported_parameters` が返す名前と一致しない。

- Responses に無いもの: `logit_bias` / `logprobs` / `min_p` / `repetition_penalty` / `response_format` / `seed` / `stop` / `top_a`。これらは `supported_parameters` に載っていても送れない。
- 名前や位置が違うもの: `max_tokens` / `max_completion_tokens` は `max_output_tokens`、`reasoning_effort` は `reasoning.effort`、`verbosity` は `text.verbosity` になる。
- `supported_parameters` は Chat Completions のパラメータ名を返す。全 445 モデル中 432 件が `max_tokens` を返し、`max_completion_tokens` を返すのは 63 件である（2026-09-18 に `GET /api/v1/models` で確認）。

そこで本 change は、能力判定に使う名前（Models API が返す名前）と、実際に送信するフィールドの対応表を持つ。

| 設定キー | 能力判定に使う `supported_parameters` の名前 | 送信先（`ResponsesRequest`） |
| -------- | ------------------------------------------ | ---------------------------- |
| `temperature` | `temperature` | `temperature` |
| `top_p` | `top_p` | `top_p` |
| `top_k` | `top_k` | `top_k` |
| `presence_penalty` | `presence_penalty` | `presence_penalty` |
| `frequency_penalty` | `frequency_penalty` | `frequency_penalty` |
| `max_output_tokens` | `max_tokens` または `max_completion_tokens` | `max_output_tokens` |
| `reasoning_effort` | `reasoning` または `reasoning_effort` | `reasoning.effort` |
| `reasoning_max_tokens` | `reasoning` | `reasoning.max_tokens` |
| `verbosity` | `verbosity` | `text.verbosity` |

対応表のキーだけが設定できるパラメータであり、表に無いキーは書き込み時に拒否する。
モデルの詳細を取得できた場合は、解決したパラメータのうち、使うモデルの `supported_parameters` に対応する名前があるものだけを送る。
`max_output_tokens` の設定値が `computeMaxOutputTokens` で求めた上限を超える場合は、その上限を送る。
モデルの詳細を取得できなければ、設定されている `max_output_tokens` を送る。
対応表は、ユーザー設定の検証とリクエストの組み立ての両方が参照する単一の定義にする。
`reasoning` は、`reasoning_display_enabled` が有効なときに `ChatService` が `{ summary: "auto" }` を設定している（`src/services/chatService.ts`）ので、`reasoning.effort` と `reasoning.max_tokens` はこのオブジェクトにマージする。
`temperature` などのトップレベルのフィールドは `IToolLoopParams.requestFields` で渡し、`runToolLoop()` がリクエスト body に展開する（`src/llm/toolLoop.ts:1037`）。

**設定の入口**:

- モデルは `/model <model> [scope]` で設定する。
  scope は `guild`（既定）、`channel`、`user` から選べる。
  `channel` を選ぶと、コマンドを実行したチャンネルが対象になる。
- LLM パラメータ: 設定パネルの 2 つの modal に項目ごとに入力する。空欄か「上書きしない」の項目は、そのスコープの保存値から除く。もう一方の modal の項目は変えない。全角の数字も受け付け、範囲の外の値は、該当する項目をすべて並べて断る。すべての項目が空なら、そのスコープの設定を消す。「上書きを削除」でそのスコープの設定を消して上位を継承させる
- 解決後の値と、各キーがどのスコープ由来かは、設定パネルの「プロンプトとパラメータ」ページと「自分の設定」のパネルに表示する

**JSON パラメータの検証**:

- `llm_params TEXT`（JSON 文字列）は、先に `JSON.parse` を自前の try/catch で呼び、その結果を `z.object({...}).strict().safeParse(parsed)` で検証する。`z.object` のキーは対応表から作り、`.strict()` で表に無いキーを拒否する。
- `z.string().transform(JSON.parse)` とは書かない。transform 内の throw は Zod に捕捉されず、`safeParse` でも `SyntaxError` が外に出る。
- zod v4 の `z.json()` は任意の JSON 値を検証するバリデータで、文字列をパースしないので使わない。

---

### カスタムシステムプロンプト

**編集**:

- 設定パネルの「編集」で開く modal の Text Input（段落形式、最大 2000 文字）に入力する。modal を開くときは、そのスコープの保存値を初期値に入れる。
- 「上書きを削除」でそのスコープのプロンプトを消し、上位のスコープのプロンプトを継承させる。
- 空欄または空白だけのプロンプトを送信した場合も NULL を保存し、上位のスコープのプロンプトを継承させる。
- パネルには保存値と実効値の先頭だけを表示し、全文は「編集」の modal で読む。1 つのパネルに複数のスコープのプロンプトの全文を並べると、メッセージの文字数の上限に近づくからである。

どのスコープにもプロンプトが設定されていなければ、カスタムプロンプトは送らない（現在と同じリクエストになる）。

**プロンプトの置き場所と順序**:

`ChatService` は現在、Bot 自身の指示をすべて `role: "system"` のメッセージとして組み立て、`OpenRouterClient` がそれを Responses の `input` に system 項目として並べる（`src/llm/openrouter.ts` の `toResponsesInput`）。
会話履歴ありのリクエストの `input` は、次の順に並ぶ（`src/services/chatService.ts` の `buildHistoryMessages`）。

1. 先頭の system メッセージ: Web 検索の固定指示（検索が有効なとき）、会話履歴を非信頼データとして扱う安全指示（`buildConversationSafetyMessage`、履歴があるとき）
2. 引用する会話履歴と返信先
3. 末尾の system メッセージ: ツイート展開の指示（展開したとき）、現在日時（`buildDateTimeSystemMessage`、常に）
4. 今回のユーザー発言

カスタムプロンプトは 1 の先頭に system メッセージとして置く。
Bot 自身の安全指示と日時指示はその後ろに来るので、カスタムプロンプトがそれらより後に読まれて打ち消す並びにはならない。
リクエストごとに変わらない内容を先頭に集める現在の並びも崩さない。

Responses の `instructions` フィールドに入れる方法は採らない。
OpenRouter が `instructions` と `input` 内の system 項目を、OpenAI 以外のプロバイダーでどう合成して渡すかは未検証であり、Bot の指示の置き場所が二つに分かれると、その順序を Bot 側で決められなくなる。

## Tasks

- [x] `channel_settings`, `user_settings` テーブル追加と `guild_settings` へのカラム追加
- [x] 階層解決（スレッドの親チャンネルの継承を含む）と、支払い元に応じた Guild 制約の適用（`SettingsService`）
- [x] `ChatService` と `messageCreate` で解決済みモデルを使う
- [x] `/model <model>` の scope 対応と書き込み時の認可
- [x] モデル既定パラメータの取得と保存（`ModelService`、表示用）
- [x] パラメータ対応表と検証、リクエストへの適用
- [x] 設定パネルの「プロンプトとパラメータ」ページ（スコープと対象チャンネルの選択、保存値と実効値と由来の表示、編集の modal、上書きの削除）
- [x] 「自分の設定」のパネル（user スコープ、本人にだけ見える）
- [x] 設定パネルの modal の仕組み（バージョンの比較と保存を同じトランザクションで行うこと、下書き、「入力を修正する」）を、[設定パネル](https://github.com/AtefAndrus/disqord/blob/67291dde3d1ca40f9243d10430e98c3600341dbf/docs/changes/config-panel/design.md) の「modal の下書き」の仕様どおりに実装する
- [x] modal の handler の単体テスト（書き込み時の認可、バージョンの衝突、入力エラー、下書きの期限切れと本人以外の押下）
- [x] 手動確認: PC とスマホで、プロンプトとパラメータを modal で編集し、入力エラーからの「入力を修正する」とほかの人の変更と重なったときの表示を確認する
- [x] プロンプトの適用
- [x] `/status` に channel 上書きを表示
- [ ] `docs/changes/settings-hierarchy/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- Guild に 1 つのモデルだけがある今は、支払い元によって使うモデルが変わる箇所が無い。本 change から、同じ上書きでも、利用者が自分のキーを接続しているかどうかで使うモデルが変わる。そこで、チャンネルに公開する「プロンプトとパラメータ」ページの実効値は Guild か既定のキーで払う場合の値を示し、「自分の設定」のパネルは本人の支払い元で解決した値を示す。

## 参照

- [OpenRouter OpenAPI 定義](https://openrouter.ai/openapi.json) — `ResponsesRequest`（`temperature`, `top_p`, `top_k`, `presence_penalty`, `frequency_penalty`, `max_output_tokens`, `top_logprobs`, `text`, `reasoning`, `instructions`。`logit_bias`, `seed`, `stop` は無い）と `DefaultParameters`
- [OpenRouter Models API](https://openrouter.ai/docs/api/api-reference/models/get-models) — `default_parameters` と `supported_parameters`
- [Zod v4](https://zod.dev/v4)
