# DisQord

[![CI](https://github.com/AtefAndrus/disqord/actions/workflows/ci.yml/badge.svg)](https://github.com/AtefAndrus/disqord/actions/workflows/ci.yml)

Discord上でOpenRouter経由のLLMと対話するBot。メンションで呼び出す単発応答型。

## セットアップ

### 必要なもの

- [mise](https://mise.jdx.dev/)
- Discord Bot Token
- OpenRouter API Key

### Discord への招待

Developer Portal の Bot ページで Message Content Intent を有効にする。
招待 URL は OAuth2 → URL Generator で、Scopes に `bot` を選び、Bot Permissions に次を選んで作る（`permissions=2832651191962688`）。

- View Channels
- Send Messages
- Send Messages in Threads
- Read Message History
- Embed Links
- Attach Files
- Add Reactions、Create Polls、Create Public Threads、Pin Messages、Create Events、Connect（`/config` の 機能 → Discord 操作 が使う。Connect はボイスチャンネルのイベントを作るときに要る）

URL Generator を使わずに作るときは、次のひな型の `<CLIENT_ID>` に Developer Portal の Application ID を入れる。

```text
https://discord.com/oauth2/authorize?client_id=<CLIENT_ID>&permissions=2832651191962688&integration_type=0&scope=bot
```

既にサーバーにいる bot も、権限を足した URL で認可し直すと、bot のロールの権限が更新される。
Discord 操作は bot と依頼したメンバーの双方がその権限を持つときだけ実行するので、足りなければ実行せずにその旨をモデルが伝える。

`bun run e2e` のテスト bot には、上の権限に加えて次を付ける。
テスト bot は Discord 操作の依頼者になるので、bot と同じ操作の権限が要る。e2e で作るイベントは外部イベントだけなので、Connect は外してもよい。

- Manage Threads（`discord-tools` シナリオが作ったスレッドを片付けるため）
- `/config` で設定した管理者ロール（`cron` と `cron-search` シナリオが定期実行を提案するため。Manage Server でも足りるが、サーバーの設定をすべて変えられる権限なので管理者ロールを勧める）

テスト bot の招待 URL の `permissions` は、管理者ロールを付けるなら `2832668371831872`、代わりに Manage Server を付けるなら `2832668371831904` にする（どちらも Connect を含む）。

### ローカル開発

```bash
mise install       # Bun を自動インストール
mise run setup     # bun install + .env コピー
# .env を編集して環境変数を設定
bun dev            # 起動
```

### Docker

```bash
docker build -t disqord .
docker run -d \
  -e DISCORD_TOKEN=your_token \
  -e DISCORD_APPLICATION_ID=your_app_id \
  -e OPENROUTER_API_KEY=your_api_key \
  -v disqord-data:/app/data \
  disqord
```

### コンテナイメージ (GHCR)

GitHub Release を正式版として公開すると（prerelease を正式版に変えたときを含む）、`.github/workflows/publish-image.yml` がイメージをビルドして `ghcr.io/atefandrus/disqord` へ push する。
デプロイ先はこのイメージを取りに行って動く（下の「本番へのデプロイ」）。

- イメージは GitHub-hosted runner の x64 上でビルドするので、`linux/amd64` だけである。
- タグは Release のタグ名（`v1.10.0` など）とコミットの完全な SHA の 2 つで、`latest` は自動では付けない。workflow を手動実行したときは完全な SHA だけを付ける。
- Release のタグ名は `v<major>.<minor>.<patch>` の形でなければ、push せずに失敗する。
- 付けるタグが 1 つでも既にレジストリにあれば、push せずに失敗する。GHCR はタグの書き換えを禁止できないので、イメージを取得する側は digest で固定する。
- 同じコミットのイメージを既に公開していると SHA のタグが重なるため、そのコミットを指す Release の公開や手動実行は失敗する。
- push した digest には別の job で build provenance の attestation が付き、`gh attestation verify oci://ghcr.io/atefandrus/disqord@sha256:<digest> --repo AtefAndrus/disqord` で検証できる。その job だけが失敗したときは、実行画面の「Re-run failed jobs」で attestation だけをやり直せる。

初回の公開で作られる package は private なので、公開後に package の設定画面で公開範囲を public に切り替える。

### OpenRouter の入出力ログ

返答を右クリックして「アプリ → LLM 入力を見る」で入力と出力を取得するには、デプロイ先の OpenRouter アカウントで Input & Output Logging を有効にし、API キーの絞り込みで bot のキーを除外しない。
有効にする前の generation には、入出力ログが保存されない。
この操作は「サーバーの管理」権限か `/config` の管理者ロールを持ち、対象チャンネルの履歴を読める人だけが使える。
管理者ロールでメニューを使うには、サーバーの連携サービス設定でコマンドを許可する。
ユーザー接続キーの生成は本人のアカウントに属するため、この操作ではログを取得しない。
サーバー接続キーの生成は、現在のサーバー接続キーで取得する。

### OpenRouter アカウントの接続

運営者が `ENCRYPTION_KEY` に `openssl rand -hex 32` で生成した値を設定すると、利用者が `/account` で自分の OpenRouter アカウントを接続できる。
認可ページを開き、表示されたコードを Discord の「コードを入力」に貼り付ける。
接続キーは運営者のサーバーに暗号化して保存されるため、DB のバックアップには同じ `ENCRYPTION_KEY` を保持する。
認可ページのリンクは他人に渡さない。

Bot への直接のメンションと Bot の発言への通知付きの返信では、ユーザー、サーバー、Bot の既定のキーの順に支払い元を選ぶ。
自動応答、ロールだけへのメンション、自動応答の判定、定期実行はサーバー、デフォルトの順で支払い、ユーザーキーは使わない。
「サーバーの管理」権限か管理ロールを持つ人は `/config` の「管理」ページでサーバー用アカウントを接続できる。
入出力ログを有効にしたサーバー用アカウントの持ち主は、そのキーで支払った会話を OpenRouter 上で読める。
自動応答の取捨選択を使う場合は、判定モデル `typesafe/jev-1.14` も接続先 workspace で許可する。
接続キーが無効になった場合や復号できない場合は、別の支払い元へ切り替えずエラーにする。

`/account` は本人だけに接続状態と自分のキーの上限までの残額を表示する。
上限なしのキーではアカウント残高を表示できないため、OpenRouter で確認する。
サーバー接続キーの残額は `/config` の「管理」ページの「残額を見る」で確認でき、操作した管理者本人に表示される。
「接続を解除する」を押すと Bot に保存したキーが消える。
OpenRouter 上に残るキーが不要なら、返答に示されるキー設定で削除する。
接続し直す前のキーも OpenRouter に残る。

未接続時にデフォルトキーを使わせない運用では、`ALLOW_UNAUTHENTICATED=false` と `ENCRYPTION_KEY` を設定する。
`ENCRYPTION_KEY` が無い場合は接続機能を無効にするが、保存済みの接続キーがある状態では起動に失敗する。

`OAUTH_CALLBACK_URL` を設定するとコードの貼り付けが不要になり、ブラウザで承認すると接続が完了する。
URL は HTTPS、または `localhost` / `127.0.0.1` の HTTP とし、ユーザー情報、クエリ、フラグメントを含めない。
リバースプロキシでは `GET /auth/callback` だけを公開し、同じ HTTP サーバーの `/health` と `/admin/*` は公開しない。
コールバック URL に認可コードが含まれるため、プロキシのアクセスログにもクエリを保存しない。
Bot に届くパスは `/auth/callback` とし、必要ならプロキシで書き換える。

### 本番へのデプロイ

このリポジトリから本番へ届く workflow はない。
デプロイ先では、Release のタグとその digest にイメージを替えて起動し直す。
手で替えるほか、Kubernetes では GitOps の image automation に、GHCR のタグのうち `v<major>.<minor>.<patch>` の形で semver が最も新しいものと、その digest を定義へ書き戻させることもできる。
この形にすると、Release を正式版として公開すれば、`publish-image.yml` が push したイメージがそのまま本番に入る。公開から起動し直すまでの時間は、image automation とデプロイ先の適用の設定で決まる。
workflow の手動実行で付くのは完全な SHA のタグだけで、この形に合わないので、本番には入らない。

同じ Discord の token で 2 つのプロセスを同時に接続させないよう、古いプロセスを止めてから新しいプロセスを起動する（Kubernetes ではレプリカ 1 つの StatefulSet がこの順序で入れ替える）。
SQLite のデータベースは `/app/data` に置き、永続ボリュームをここへマウントする。
bot は SIGTERM を受けると応答中の返答を打ち切り、`🛑 Stopped by restart` を付けて閉じ終わるのを最大 8 秒待ってから終了する（`src/index.ts` の `CHAT_SHUTDOWN_TIMEOUT_MS`）ので、停止の猶予はそれより長くする（Kubernetes の既定は 30 秒）。
新しいバージョンが Discord に接続して動き始めたかは、管理 API の `/health` が HTTP 200 と新しい `version` を返すかで確認する。
それ以外の応答や応答がないときは、切り替わったとはみなさない。
`version` は `package.json` の値なので、公開したイメージで動いていることまでは示さない。それは、動いているコンテナのイメージの digest が公開したタグの digest と一致することで確認する。
bot は Discord との接続が切れている間 `/health` に 503 を返すので、readiness probe に `/health` を使うと、起動の途中のプロセスと、接続が切れて probe が失敗し続けたプロセスは Service から外れる。
管理 API の公開の仕方は [docs/admin-api.md](docs/admin-api.md) にある。

## 環境変数

<!-- AUTO:ENV_VARS:START -->
| 変数名 | 必須 | 説明 |
| ------ | ---- | ---- |
| DISCORD_TOKEN | Yes | Discord Bot Token |
| DISCORD_APPLICATION_ID | Yes | Discord Application ID |
| OPENROUTER_API_KEY | Yes | OpenRouter API Key |
| ENCRYPTION_KEY | No | OpenRouter 接続キーの暗号化用キー（hex 64 文字）。未設定なら接続機能を無効化 |
| ALLOW_UNAUTHENTICATED | No | 未接続時にデフォルトキーを使わせる（false には ENCRYPTION_KEY が必要）（デフォルト: `true`） |
| OAUTH_CALLBACK_URL | No | OpenRouter 接続の公開コールバック URL。未設定ならコードを貼り付けて接続 |
| NODE_ENV | No | アプリ動作モード（development または production）（デフォルト: `development`） |
| DATABASE_PATH | No | SQLiteパス（デフォルト: `data/disqord.db`） |
| DEFAULT_MODEL | No | デフォルトモデル（デフォルト: `google/gemma-4-26b-a4b-it:free`） |
| HEALTH_PORT | No | ヘルスチェック用HTTPポート（デフォルト: `3000`） |
| ADMIN_API_SECRET | No | 管理API HMAC署名検証用シークレット（未設定時は /admin/* が 503） |
| ADMIN_API_BASE_URL | No | 調査する bot の管理 API のベース URL（`bun scripts/admin.ts` だけが使う） |
| LOG_DIR | No | ログファイル保存ディレクトリ（本番のみ書込み、未設定でno-op） |
| LOG_MAX_BYTES | No | ログローテーション閾値（バイト）（デフォルト: `10485760`） |
| WEB_SEARCH_ENGINE | No | Web検索のエンジン（perplexity / exa / parallel / native / auto / firecrawl）。料金はエンジンごとに異なる（デフォルト: `perplexity`） |
| IMAGE_GENERATION_ENABLED | No | 画像生成を使えるようにする（true / false）。使うサーバーは /config でも有効にする（デフォルト: `false`） |
| IMAGE_GENERATION_MODEL | No | 画像生成に使うモデル。1 枚あたりの費用はモデルごとに異なる（デフォルト: `meta/muse-image-2`） |
| CODE_EXECUTION_ENABLED | No | コード実行を使えるようにする（true または false）。false ならサーバーの設定に関係なく使わず、設定の項目も出さない（デフォルト: `false`） |
| CODE_EXECUTION_ALLOWED_DOMAINS | No | コード実行に通信を許可したサーバーで、サンドボックスから接続できるホスト名（カンマ区切り。50 件、合計 3,000 文字まで。`*`、スキーム、パス、ポートは書けない）（デフォルト: `pypi.org,files.pythonhosted.org,registry.npmjs.org`） |
| REPLY_GATE_THRESHOLD | No | 自動応答の取捨選択で返答する確率のしきい値（0〜1）（デフォルト: `0.45`） |
| FXTWITTER_API_BASE | No | ツイート展開に使う fxtwitter API のベース URL（デフォルト: `https://api.fxtwitter.com`） |
| E2E_TESTER_BOT_ID | No | e2e 用テスト bot のユーザ ID。この bot からの発言にだけ応答する（NODE_ENV=production では無視） |
| E2E_TESTER_BOT_TOKEN | No | e2e 用テスト bot のトークン（`bun run e2e` だけが使う） |
| E2E_CHANNEL_ID | No | e2e の発言を送るチャンネル ID（`bun run e2e` だけが使う） |
<!-- AUTO:ENV_VARS:END -->

ツイート展開は、呼びかけ本文で検出したツイート ID を `FXTWITTER_API_BASE` のホストへ送信して本文を取得する。
会話履歴が有効で返信先を読み取れた場合は、その返信先のX投稿リンクも展開する。
対象には `x.com`、`twitter.com`、`fixupx.com`、`fxtwitter.com` などのリンクを含み、呼びかけ本文を優先して返信先と合わせて最大3投稿、4画像まで取得する。
会話履歴とツイート展開が有効で、モデルがtoolに対応するときは、履歴、過去の発言、ピン留めとしてモデルに示した発言のX投稿も、モデルが必要に応じて `read_x_post` で読む。
このtoolは発言番号と投稿の順番を指定して1投稿ずつ取得し、画像は画像入力に対応するモデルに最大4枚渡す。
`/config` の「応答」ページで「ツイート展開を無効にする」を押すと、ギルド単位で無効にできる。
`FXTWITTER_API_BASE` を変更すれば、自ホストした fxtwitter インスタンスを取得先に指定できる。

画像生成は、運営者が `IMAGE_GENERATION_ENABLED=true` を設定し、サーバーの管理者が `/config` の「機能」ページで「画像生成」を有効にすると使える。
画像を頼まれるとモデルが `generate_image` を呼び、作った画像を返信に付ける。
1 枚ごとに `IMAGE_GENERATION_MODEL` の料金が返答と同じ支払い元にかかり、1 つの返答で作る画像は失敗した分も数えて最大 4 枚である。
「無料モデル限定」を有効にしているサーバーでも、画像生成を有効にすれば費用がかかる。
会話のモデルが tool に対応しないときは使えない。

コード実行は、運営者が `CODE_EXECUTION_ENABLED=true` を設定し、サーバーの管理者が `/config` の「機能」ページで「コード実行」を有効にすると使える。
モデルが必要と判断したときに、OpenRouter のサンドボックスでコマンドを実行し、回答のあとに、コマンド、出力、作られたファイルを別のメッセージで表示する。
サンドボックスから外部への通信は、「コード実行からの通信」も有効にしたときだけ、`CODE_EXECUTION_ALLOWED_DOMAINS` のホストに限って許可する。
費用はサンドボックスを使った時間に応じて返答と同じ支払い元にかかり、返答の詳細表示の `Cost` に含まれる。`Server tools` は、このうちコード実行や Web 検索などの分である。
「無料モデル限定」を有効にしているサーバーでも、コード実行を有効にすれば費用がかかる。
会話のモデルが tool に対応しないときは使えない。
1 つの返答で実行できる回数は、Web 検索などと合わせて約 8 回とし、Bot は 1 回のリクエストを最長 10 分待つ。
「約」とするのは、OpenRouter が指定した上限より 1 回多く実行することがあるためである。
停止ボタンを押しても、サンドボックスで始まったコマンドは最後まで動き続けるので、その後の費用を Bot は抑えられない。
費用の確かな上限は、OpenRouter の API キーに設定するクレジットの上限だけである。
実行するコマンド、その出力、作られたファイルは OpenRouter に渡り、サンドボックスの home に置かれたファイルは最後に使われてから 30 日間残る。それより前に削除する方法は無い。
Bot は、コマンドと出力をデータベースに保存しない。元の発言を削除すると、結果のメッセージも削除する。

`/config` の「機能」ページで会話履歴を有効にすると、Botは同じチャンネルの直近の会話をDiscordから読み取り、窓に入った発言、reply先、および必要に応じてtoolで取得した過去の発言や添付ファイルをLLMへ送る。
別BotやWebhookの発言に返信してDisQordを呼び出した場合も、その返信先の本文、Embedの文字情報、Components V2のTextDisplayを引用資料としてLLMへ送る。
別BotやWebhookの発言を読むのは明示的な返信先だけであり、通常の会話履歴や過去の発言を読むtoolには含めない。
toolで取得できる過去の発言に期間の制限は無く、Discordに残っている同じチャンネルの人の発言と、下の記録が残っているBotの返答をさかのぼって読む。
一度に読む量は、使っているモデルのコンテキスト長から応答ごとに決まる。
Botが保存する返答の記録は、どの発言にどのメッセージで返答したかというIDとページの順序、返答の状態とページ数、作成と確定の時刻、コード実行の結果を載せたメッセージのIDであり、発言の本文や添付ファイルは保存しない。
この記録は期限では消さず、Botがguildから外れたとき（停止中に外れた場合は次の起動時）と、Botが削除を受け取ったチャンネルやスレッドの分を消す。
Botの停止中に削除されたチャンネルやスレッドの記録は残るが、そのチャンネルは二度と読まれない。
添付ファイルの中身は質問への応答中だけ取得して次の発言へ持ち越さない。
Discord上で既にLLMへ送られた内容は、後から発言や添付ファイルを削除しても送信済みの状態を取り消せない。
会話履歴が有効なときは、「解説する」でも、選んだメッセージより前の会話を背景としてLLMへ送る。
同じページで会話履歴を無効にすると、以後の発言と解説について過去の会話をLLMへ送らない。
ただし「解説する」は、会話履歴の設定にかかわらず、選んだメッセージとその返信先1件をLLMへ送る。

## コマンド一覧

<!-- AUTO:COMMANDS:START -->
| コマンド | 説明 |
| -------- | ---- |
| `/help` | DisQordの使い方を表示 |
| `/account` | 自分の OpenRouter アカウントの接続を管理する |
| `/status` | このチャンネルでの Bot の動きを確認する |
| `/model [model] [scope]` | モデルを表示または変更する |
| `/config` | 設定パネルを開く |
| `/cron` | 定期実行のパネルを開く |
| `/release-note [version]` | リリースノート（変更点）を表示 |
| `/stats user [user] [period]` | 自分または指定したメンバーの使用統計を表示する |
| `/stats server [period]` | サーバー全体の使用統計を表示する |
| `/stats model [model] [period]` | モデル別の使用統計を表示する |
<!-- AUTO:COMMANDS:END -->

メッセージを右クリックして「アプリ → 解説する」を選ぶと、そのメッセージに出てくる用語や背景の解説が自分にだけ表示される。
サーバーの会話履歴が有効なら、そのメッセージより前の会話も踏まえて解説する。

返答を右クリック → アプリ → **LLM 入力を見る**: 管理者向けに、その返答の入出力ログと生成情報を JSON ファイルで本人だけに返す。

## ライセンス

MIT
