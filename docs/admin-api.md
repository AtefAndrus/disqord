# 管理 API（Admin Endpoints）

Bot 自身に組み込まれた HMAC 認証付きの読み取り専用 HTTP API。
Claude Code や運用者がログ・メトリクスを直接取得するための窓口で、`/health` と同じ Bun サーバから提供される。

## エンドポイント

| メソッド | パス | 説明 |
| -------- | ---- | ---- |
| `GET` | `/admin/metrics` | プロセス・Discord・OpenRouter・コマンド・SQLite・ログ容量の JSON スナップショット |
| `GET` | `/admin/logs` | 直近のログ行（`?level=` `?lines=` `?since=` `?until=` でフィルタ）|
| `GET` | `/admin/reports` | 利用者が報告した返答の一覧（`?since=` でフィルタ）|
| `GET` | `/admin/reports/conversation` | 報告 1 件の返答と、その前後の発言（`?id=` が必須）|

非 GET メソッドは常に `405 Method Not Allowed` + `Allow: GET` を返す。

## 認証

ヘッダ:

| 名前 | 形式 |
| ---- | ---- |
| `X-Admin-Timestamp` | Unix epoch milliseconds の 10 進文字列（例: `1751342400000`） |
| `X-Admin-Signature` | `sha256=<hex>` 形式の HMAC-SHA256 |

署名対象（正規化済み文字列、LF 区切り、末尾改行なし）:

```text
${METHOD}\n${path}\n${canonicalQuery}\n${timestamp}
```

`canonicalQuery` の生成手順:

1. `URLSearchParams` で query をパースして `[key, value][]` を取得
2. `key` 昇順 → 同一 `key` 内では `value` 昇順で安定ソート（重複キーは保持）
3. `key` / `value` をそれぞれ `encodeURIComponent`
4. `${encodedKey}=${encodedValue}` を `&` で連結。query が無い場合は空文字

検証ルール:

- `ADMIN_API_SECRET` が未設定なら全リクエストが `503 Service Unavailable`
- `X-Admin-Timestamp` 欠落 / 数値以外 / `Number.isSafeInteger` を満たさない / 5 分のドリフト窓を外れる → `401`
- `X-Admin-Signature` 欠落 / `sha256=` プレフィックス無し / HMAC 不一致 → `401`

nonce は持たない。残存リスクは「5 分以内の同一 GET 再送が成功する」のみで、書込系エンドポイントが存在しないため副作用ゼロ。

## メトリクスのレスポンス

`GET /admin/metrics` は以下の JSON を返す:

```json
{
  "uptime": 3600,
  "memory": { "rss": 123456, "heapUsed": 65432 },
  "discord": { "ping": 45 },
  "counters": {
    "openrouter.requests": 12,
    "openrouter.errors": 0,
    "command.chat": 5,
    "command.errors": 0
  },
  "dbBytes": 78901,
  "logBytes": 234567
}
```

- `uptime` はプロセス起動からの秒数（`Date.now()` ベース）
- `discord.ping` は `-1`（未接続 / 未計測）を `null` に正規化
- `counters` はプロセス開始からの累積。OpenRouter API 呼び出しは試行ごとに `openrouter.requests` を計上し、throw された場合のみ `openrouter.errors` も計上
- `dbBytes` は SQLite 本体 + `-wal` + `-shm` の合計（不在ファイルは 0）
- `logBytes` は `LOG_DIR` 配下の現行 + ローテ済みログの合計

## ログのレスポンス

`GET /admin/logs` は `text/plain; charset=utf-8` で、フィルタ後の最新行を最大 `lines` 件返す（古い順に並ぶ）。
ログファイルが無い、または `LOG_DIR` 未設定なら空文字を返す。

query パラメータ:

| 名前 | デフォルト | 説明 |
| ---- | --------- | ---- |
| `level` | (なし、全レベル) | `debug` / `info` / `warn` / `error`。指定すると当該以上のレベルだけ返す |
| `lines` | `200` | `[1, 10000]` の整数。最後尾から N 件 |
| `since` | (なし) | `Date.parse` で解釈可能な文字列（ISO 8601 推奨）。タイムスタンプがそれ以降の行のみ返す |
| `until` | (なし) | `Date.parse` で解釈可能な文字列（ISO 8601 推奨）。指定時刻を含め、それ以前の行を返す |

不正値（範囲外、形式不正など）は `400 Bad Request`。

## 報告のレスポンス

利用者がメニュー「返答を報告」で報告した返答を読む。
報告されていない返答の会話を読む方法はない。
保存期間の 90 日を過ぎた報告は、一覧にも会話の口にも現れない。
期限を過ぎた記録は、bot の起動時と 1 日 1 回の処理でデータベースから削除する。
削除に失敗した場合は次の処理で削除し、それまでの間も一覧と会話の口には現れない。
削除するのは報告の記録だけで、返答の記録（返答の ID、モデルなど）と、ログに残る報告の ID と理由には、この期限はかからない。

`GET /admin/reports` は、報告を報告時刻の古い順に返す。
`since` には `Date.parse` で解釈可能な文字列を渡し、その時刻以降の報告に絞る。

```json
{
  "reports": [
    {
      "id": 7,
      "triggerMsgId": "400000000000000001",
      "replyMsgId": "400000000000000002",
      "guildId": "100000000000000000",
      "channelId": "300000000000000000",
      "reporterId": "200000000000000000",
      "reason": "wrong_facts",
      "model": "provider/model-id",
      "reportedAt": 1751342400000
    }
  ]
}
```

- `replyMsgId` は返答の最初のページ、`triggerMsgId` は bot が返答した発言の ID である
- `reason` は `wrong_facts`（事実の誤り）、`off_target`（頼んだことに答えていない）、`interruption`（呼んでいないのに割り込んだ）、`slow`（返答が遅い）、`error`（エラーや表示の崩れ）、`other`（その他）のどれかである
- `model` は、モデルの記録がない返答では `null` になる

`GET /admin/reports/conversation?id=<報告の ID>` は、`report`（上と同じ形）、`before`（返答の前の最大 10 件）、`reply`（返答のすべてのページ）、`after`（返答の後の最大 10 件）を返す。
発言は、呼び出しのたびに bot が Discord から取得し、保存しない。

| ステータス | 意味 |
| ---------- | ---- |
| `400` | `id` がないか、報告の ID の形ではない |
| `404` | その ID の報告がない（取り消し、期限切れ、報告の後に bot がサーバーから外れた場合を含む） |
| `410` | 報告された返答かそのチャンネルが Discord から削除されている。前後の発言も返さず、報告を消すので、次の呼び出しからは `404` になる |
| `502` | 発言を返せない。権限の不足、Discord の障害、25 秒以内に取得が終わらない場合、返答のすべてのページの記録が残っていない場合、bot が Discord に接続していない場合、返答が再生成中か取得の途中で作り直された場合がある。再生成の場合は、生成が終わってから呼び直すと読める |

取得の途中で報告が取り消されたか期限が切れたときも、読んだ発言を返さずに `404` を返す。

応答には利用者の発言が含まれるので、ファイルや Issue に写さない。

## 検証用 curl 例

```bash
SECRET="$ADMIN_API_SECRET"
BASE="http://localhost:3000"

# 1. メトリクス取得（query なし）
TS=$(date +%s%3N)
PATH_=/admin/metrics
SIG=$(printf 'GET\n%s\n\n%s' "$PATH_" "$TS" \
      | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $2}')
curl -sS "$BASE$PATH_" \
  -H "X-Admin-Timestamp: $TS" \
  -H "X-Admin-Signature: sha256=$SIG"

# 2. ログ取得（直近 200 行、warn 以上）
PATH_=/admin/logs
QUERY="level=warn&lines=200"
TS=$(date +%s%3N)
SIG=$(printf 'GET\n%s\n%s\n%s' "$PATH_" "$QUERY" "$TS" \
      | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $2}')
curl -sS "$BASE$PATH_?$QUERY" \
  -H "X-Admin-Timestamp: $TS" \
  -H "X-Admin-Signature: sha256=$SIG"

# 3. POST → 405 を確認
TS=$(date +%s%3N)
SIG=$(printf 'POST\n/admin/metrics\n\n%s' "$TS" \
      | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $2}')
curl -sS -X POST "$BASE/admin/metrics" \
  -H "X-Admin-Timestamp: $TS" \
  -H "X-Admin-Signature: sha256=$SIG" -i | head -n 5
```

## 設定

| 環境変数 | 必須 | デフォルト | 説明 |
| -------- | ---- | --------- | ---- |
| `ADMIN_API_SECRET` | No | (未設定なら全 `/admin/*` が 503) | HMAC 検証用の共通シークレット。ランダム 32 バイト以上推奨 |
| `LOG_DIR` | No | (未設定なら no-op) | ログ保存ディレクトリ。`nodeEnv === "production"` のときのみ書込みが有効 |
| `LOG_MAX_BYTES` | No | `10485760` (10 MB) | ローテーション閾値。超過すると `disqord.5.log` を破棄して `.4 → .5`、`.3 → .4`、... 、`disqord.log → disqord.1.log` の順にシフト |

### ローカル

`.env.local` に追記する:

```bash
ADMIN_API_SECRET=$(openssl rand -hex 32)
LOG_DIR=data/logs
```

`bun dev` で起動し、上の curl 例をそのまま実行して `200` / `405` / `503` を目視する。

### 本番

デプロイ先の環境変数に `ADMIN_API_SECRET` と `LOG_DIR=/app/data/logs` を設定する。
コンテナは `bun` ユーザーで動き、書き込めるのは DB と同じ永続ボリュームの `/app/data` の下だけである（Dockerfile）。
`LOG_DIR` が未設定のときも、書き込めないディレクトリのときも、ログは保存されず `/admin/logs` は空を返す。

HTTP サーバー（ポート 3000）はインターネットに公開せず、VPN などの閉じたネットワークの中から HTTPS で届くようにする。
上の curl 例の `BASE` をその宛先に変えて応答を確認する。

### Claude Code から呼ぶ

`bun scripts/admin.ts metrics`、`bun scripts/admin.ts logs [--level L] [--lines N] [--since ISO]` で呼ぶ。
署名はスクリプトが計算し、接続先と秘密鍵は `.env` の `ADMIN_API_BASE_URL` と `ADMIN_API_SECRET` から読む。
`bun scripts/admin.ts message <Discord のメッセージリンク>` は、リンク先の前後の会話と、投稿の 5 分前から 10 分後までのログを最新 10,000 行まで表示する。
取得したログが 10,000 行以上なら、期間の初めのログが欠けている可能性を知らせる。
`until` に未対応の bot では、投稿から 10 分を過ぎたログも取得件数に含まれる。
あわせて、`/health` が返す稼働中のバージョンとその起動時刻、リンク先より前の最後の起動行を表示する。
`bun scripts/admin.ts channel <チャンネル ID> --since <ISO 8601>` は、その時刻以降のチャンネルの発言をすべてと、同じ時刻以降のログを表示する。
`bun scripts/admin.ts reports [--since <ISO 8601>]` は報告の一覧を、`bun scripts/admin.ts report <報告の ID>` は報告された返答とその前後の発言を表示する。
この 2 つは管理 API だけを使うので、手元の bot のトークンが参加していないサーバーの報告も読める。
調査の手順は `.agents/skills/production-investigation/SKILL.md` にある。
