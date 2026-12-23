---
title: "/health で Gateway の無応答を検出する"
status: investigating
priority: low
summary: "/health が、接続が Ready でない間に加えて heartbeat の ACK が途絶えた間にも 503 を返し、デプロイ先の liveness probe が再起動できるようにする。つながったままイベントだけが届かない状態は、最後のイベントからの時間を示すだけにとどめる"
---

# /health で Gateway の無応答を検出する

## Why

Bot は Discord の Gateway（WebSocket の接続）でメッセージのイベントを受け取り、それを契機に答える。
`/health` は今、shard ごとの接続を discord.js のイベントから持ち、再接続の間と回復できない切断の後に 503 を返す（Design の「現在の動作」）。
一方で、discord.js が再接続を始めないまま heartbeat の ACK が返らなくなった場合と、つながったままイベントが届かなくなった場合は 200 を返し続けるので、Bot が黙ったままでもデプロイ先は再起動しない。
本 change は、heartbeat の ACK が途絶えた間にも `/health` が 503 を返すようにし、liveness probe がそれを使って Bot を起動し直せるようにする。
つながったままイベントだけが届かない状態は、最後のイベントからの時間を `/health` に示すだけで、503 にはしない（理由は Decisions）。

## 依存 / 関連 change

- 連携: [Bot が止まっていた間のメンションに起動後に答える](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/missed-mention-recovery/design.md) — 本 change で liveness probe が Bot を起動し直すと、イベントが届かなかった間と起動し直す間のメンションには答えないままになる。その回復はあちらが扱う

## Goals / Non-Goals

**Goals:**

- 最後の heartbeat の ACK から時間が経ちすぎたとき、`/health` が 503 を返す。
- `/health` の JSON に、接続の状態、最後の heartbeat の ACK からの経過時間、最後のイベントからの経過時間を出し、運用者が状態を読めるようにする。
- Gateway の切断、再接続、再開をログに残す。今はどれも記録していないので、Bot が黙った時刻に Gateway で何が起きたかを後から調べられない。
- README の、デプロイ先で `/health` を probe に使う説明を、本 change の動作に合わせる。

**Non-Goals:**

- Bot のプロセスの中で Gateway に再接続し直すこと（理由は Decisions）。
- 止まっていた間に届かなかったメンションに答えること。[missed-mention-recovery](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/missed-mention-recovery/design.md) が扱う。
- デプロイ先の probe の設定そのもの。デプロイ先ごとの手順はこのリポジトリに置かない（AGENTS.md の Release 節）。

## Decisions

| 判断事項 | 選択 | 理由 |
| -------- | ---- | ---- |
| heartbeat の ACK の古さ | shard の `lastPingTimestamp` と、その shard が最後に接続し終えた時刻の遅い方からの経過時間が閾値を超えたら 503 にする（Design の「判定の規則」）。閾値の値は **要判断** | discord.js は ACK を受け取るたびに、その heartbeat を送った時刻を `lastPingTimestamp` に入れ、再接続の間も値を消さない。ACK が届かない状態が続けば経過時間が伸びるので、再接続が終わらない場合も検出できる。接続し終えた時刻も基準にすれば、最初の ACK が一度も届かない shard も検出でき、再接続の直後に古い値で誤って 503 にすることもない。閾値は、正常な間隔の 2 回分（ACK が 1 回欠けて、ライブラリが次の送信の時に接続を閉じるまで）と再開にかかる時間より長くする必要がある |
| 最後のイベントからの経過時間 | JSON には出すが、503 の判定には使わない（**要判断**） | 本 Bot が購読するイベント（`Guilds`、`GuildMessages`、`MessageContent` の intent）は、サーバーで誰も発言しなければ何時間も届かないのが普通である。この経過時間で 503 にすると、静かなサーバーだけに入っている Bot が、正常なまま一定時間ごとに再起動を繰り返す。heartbeat の ACK が返るのにイベントだけが届かない状態は、ACK の古さでは検出できないので、この判断はその状態を検出しないことを受け入れる |
| 回復の手段 | `/health` が 503 を返し、再起動はデプロイ先の liveness probe に任せる | 同じ token で 2 つのプロセスを接続させないため、デプロイ先は古いプロセスを止めてから新しいプロセスを起動する（README の「本番へのデプロイ」節）。再起動をこの順序を守る側に寄せれば、Bot の中に同じ規則を持たなくてよい。プロセスの中で `client.destroy()` と `client.login()` をやり直す方式は、discord.js が自分で再接続している途中の状態に重なり、`messageCreate` の処理や定期実行が動いている間に接続を差し替えることになるので採らない。異常を検出したプロセスが自分で終了する方式は、probe の無いデプロイ先でも回復するが、SIGTERM の時の終了処理（応答中の返答を閉じる処理）を通らずに終わるので採らない |
| 判定の猶予 | `/health` はその時点の状態だけを返し、一時的な再接続を許す猶予は probe の側の失敗回数と間隔で決める | 再開（Resume）による再接続は普段から起きる。`/health` の中に猶予を持たせると、readiness と liveness で別の猶予にしたい場合に応えられない |
| 状態を返す場所 | 今の `/health` の応答に足す。新しい経路は作らない | デプロイの確認と `scripts/admin.ts` は、`/health` の `version`、`startedAt`、`now` を読む。フィールドを足すだけなら、この読み手は変わらない |

## Design

### 現在の動作

`src/health.ts` の `startHttpServer` は、`/health` で `trackGatewayConnection`（`src/index.ts` が `login()` の前に呼ぶ）の判定を読み、つながっていれば 200、そうでなければ 503 を返す。
`trackGatewayConnection` は shard ごとの接続を discord.js のイベントから持つ。
Gateway から `READY` か `RESUMED` の dispatch が届いた（`Events.Raw`）shard をつながっているとし、`Events.ShardReconnecting` か `Events.ShardDisconnect` を受けた shard を切れているとする。
`client.isReady()` が true で、`client.ws.shards` に shard が 1 つ以上あり、そのすべてがつながっていれば、つながっていると判定する。

discord.js の状態の値を直接読まない理由は次のとおりである。

discord.js 14.28.1 の `Client#isReady()`（`node_modules/discord.js/src/client/Client.js`）は `!this.ws.destroyed && this.ws.status === Status.Ready` である。
`WebSocketManager` の `status`（`node_modules/discord.js/src/client/websocket/WebSocketManager.js`）に代入する箇所は、初期値の `Idle` と、すべての shard が揃った時の `triggerClientReady()` の `Ready` の 2 つだけである。
再接続を始めた時（`Closed` を受けて `ShardReconnecting` を出す処理）も、回復できない切断（`UNRECOVERABLE_CLOSE_CODES`、認証の失敗や intent の不許可）の時も、変わるのは shard の `status` だけである。
`destroyed` が true になるのは `destroy()` の時だけである。
したがって、`isReady()` は最初に Ready になった後、プロセスが `client.destroy()` を呼ぶまで true のままである。

shard の `status` は再接続の間 `Connecting`、`Resuming`、`Identifying` に、回復できない切断では `Disconnected` に変わるが、これも当てにならない。
READY を受けて guild を待つ間（`WaitingForGuilds`）に接続が閉じると、その READY で始まった待ち時間 `waitGuildTimeout` のタイマーが、閉じた後に shard の `status` を `Ready` に戻し、`Events.ShardReady` も出す（`WebSocketShard.js` の `checkReady`）。
再接続の途中でも、回復できない切断の後でも同じことが起きる。
このタイマーは Gateway の packet を出さないので、`READY` と `RESUMED` の dispatch だけを接続の回復とみなせば、タイマーに引きずられない。

`trackGatewayConnection` が切れたと分かるのは、discord.js がイベントで知らせた時だけである。
次の 2 つの間は、イベントが出ないので 200 のままである。

- 切断の close の応答を待つ間。`@discordjs/ws` の `destroy()` は close が終わってから `Closed` を出し、discord.js はそこで `ShardReconnecting` を出す。
- Discord が再開できる `INVALID_SESSION` を送り、`@discordjs/ws` が同じ接続のまま `RESUME` を送り直してから `RESUMED` が届くまで。

close を待つ間は、`@discordjs/ws` が close の前に heartbeat を止めるので、ACK が古くなり判定の規則の 3 で 503 になる。同じ接続で `RESUME` を送り直す間は ACK が返り続けうるので、規則の 3 でも検出できない。

`ping` は、shard ごとの最後の heartbeat の往復時間の平均である。
再接続の間も最後の値が残るので、接続が切れていることは `ping` からは分からない。

### discord.js が自分で行う回復

Discord の Gateway の文書は、heartbeat の送信の間に ACK が届かなければ、接続を 1000 と 1001 以外の close code で閉じて、再接続と再開を試みるよう求めている。

`@discordjs/ws` 1.2.3 の `WebSocketShard`（`node_modules/@discordjs/ws/dist/index.js`）は、これを次のように実装している。

- `heartbeat()` は、前に送った heartbeat の ACK がまだ届いていなければ（`isAck` が false）、送る代わりに `destroy({ reason: "Zombie connection", recover: Resume })` を呼ぶ。
- `destroy()` は、接続が開いていれば close を送って `onclose` を待ち、その後 500 ミリ秒待って `internalConnect()` で接続し直す。
- Discord が接続を閉じた場合も、close code ごとに再接続か再開を選んで接続し直す（`onClose`）。回復できない close code では接続し直さない。

ACK が 1 回欠けると、次の送信の時刻に接続を閉じるので、ACK の経過時間は正常でも heartbeat の間隔の 2 回分近くまで伸びる。
間隔は Discord が Hello で指定し、文書の例は 45000 ミリ秒である。

次の 2 つは確認していない（**未確認**）。

- discord.js が、ACK を返しながらイベントだけを届けない状態や、再接続が終わらない状態に実際に陥るか。他の実装（hermes-agent の Discord の adapter、Python の discord.py を使う）は、heartbeat の ACK が返り続けるのにイベントが届かない状態を、運用で観測したと文書に書いている。discord.js で同じことが起きるかは分からない。
- Bun の上での `ws` の close の動作。`@discordjs/ws` は `ws` の package を使うが、Bun はこれを自分の実装に置き換える。相手が応答しない接続で `close()` の後に `onclose` が呼ばれるまでの時間に上限があるかを確認していない。上限が無ければ、`destroy()` が `onclose` を待ったまま止まり、再接続が始まらない可能性がある。discord.js は close が終わってから `ShardReconnecting` を出すので、close を待つ間の `/health` は今は 200 のままである。ACK の古さによる検出は、この場合も働く。

### 判定の規則

`/health` は、次のどれかに当たれば 503 を返し、そうでなければ 200 を返す。

1. `client.isReady()` が false（最初に接続し終える前、または `destroy()` の後）。今の動作のまま。
2. `client.ws.shards` に shard が 1 つも無いか、つながっていない shard がある（`trackGatewayConnection`）。今の動作のまま。
3. ACK の経過時間が閾値を超えている shard がある。本 change で足す。

ACK の経過時間は、`Date.now()` から、shard の `lastPingTimestamp` と、その shard が最後に接続し終えた時刻の遅い方を引いた値とする。
`lastPingTimestamp` は ACK を受け取った時刻ではなく、ACK が返った heartbeat を送った時刻（`@discordjs/ws` の `HeartbeatComplete` の `heartbeatAt`）なので、この値は実際の ACK からの時間より往復の時間の分だけ長い。
最後に接続し終えた時刻は、`trackGatewayConnection` が `READY` か `RESUMED` の dispatch を受けた時刻を shard ごとに記録する。
`Events.ShardReady` は guild 待ちのタイマーでも出るので、基準には使わない。

接続し終えた時刻を基準に加えるのは、次の 2 つの場合のためである。

- 最初の heartbeat は、Hello を受け取ってから間隔の範囲で揺らした時刻に送るので、Ready の直後には `lastPingTimestamp` が `-1` のことがある。`-1` の shard を判定から外すと、最初の ACK が一度も届かない shard を検出できない。接続し終えた時刻から数えれば、ACK が届かないまま閾値を超えた時点で 503 になる。
- 再接続の後も、`lastPingTimestamp` には前の接続の値が残る。この値だけで数えると、再接続にかかった時間が経過時間に含まれ、新しい接続で最初の ACK が返る前に閾値を超えうる。

接続し終えたことのない shard は、2 の規則で 503 になる。

JSON の `discord` に次を足す。
`connected` と `ping` は今の意味のまま残す。

```json
{
  "discord": {
    "connected": true,
    "ping": 42,
    "shards": [{ "id": 0, "status": "Ready", "heartbeatAckAgeMs": 21000 }],
    "lastEventAgeMs": 360000
  }
}
```

`status` は discord.js の `Status` の名前、`heartbeatAckAgeMs` は判定の規則の 3 で使う ACK の経過時間で、ACK を受け取ったことも接続し終えたことも無ければ `null` にする。
`lastEventAgeMs` は、最後に Gateway の dispatch のイベントを受け取ってからの時間で、`Events.Raw`（dispatch ごとに出る）で時刻を更新する。
まだ受け取っていなければ `null` にする。

### ログ

`src/index.ts` で、`Events.ShardDisconnect`、`Events.ShardReconnecting`、`Events.ShardResume`、`Events.ShardError` をログに出す。
回復できない切断（`ShardDisconnect`）は error、再接続と再開は info にする。
`/health` が 503 を返し始めた時と 200 に戻った時も、その理由と一緒に 1 回ずつ warn と info で出す。
probe は数十秒ごとに `/health` を読むので、読むたびに出すとログが埋まる。

### デプロイ先での使い方

README の「本番へのデプロイ」節に、次を一般的な形で書く。

- readiness probe に加えて liveness probe に `/health` を使うと、Gateway の接続が戻らないプロセスを起動し直せる。
- liveness probe の失敗の回数と間隔の積は、普段の再開にかかる時間と、ACK の閾値の判定が戻るまでの時間より長くする。短いと、普段の再接続のたびに起動し直す。
- 起動し直すと、応答中の返答は打ち切られ、止まっていた間のメンションには答えない（[missed-mention-recovery](https://github.com/AtefAndrus/disqord/blob/2d7bdf9fcd48b2480e0525063300b8f3842ee870/docs/changes/missed-mention-recovery/design.md) が無い場合）。打ち切った返答に `🛑 Stopped by restart` を付ける書き込みは REST で行い、終了処理はその完了を `CHAT_SHUTDOWN_TIMEOUT_MS` までしか待たない（`src/index.ts` の `shutdown`）。Gateway の障害と同時に REST への書き込みも失敗していると、この表示は付かず、返答は最後に書けた生成中の表示のまま残りうる。

`Dockerfile` の `HEALTHCHECK` は `/health` が 200 以外なら失敗とするので、再接続の間に加え、本 change の後は ACK が途絶えた間も unhealthy になる。
Docker Engine だけで動かす場合、unhealthy になったコンテナを Docker が自動で起動し直すかは確認していない（**未確認**）。

### 変更対象ファイル

- 修正: `src/health.ts` — 判定の規則と JSON のフィールド。`trackGatewayConnection` が、shard ごとに最後に接続し終えた時刻と最後のイベントの時刻も持つ
- 修正: `src/index.ts` — shard のイベントをログに出す
- 修正: `tests/unit/health.test.ts` — shard の状態、ACK の経過時間、`-1` の扱い、JSON のフィールドのテスト。`createMockClient` の shard に `lastPingTimestamp` を足す
- 修正: `README.md` — 「本番へのデプロイ」節の `/health` の説明
- 修正: `docs/admin-api.md` — `/health` の応答の説明があれば合わせる

## Tasks

- [ ] ACK の閾値と、最後のイベントからの経過時間を判定に使うかを決め、`status` を `planned` にする
- [ ] 判定の規則と JSON のフィールドを実装し、テストする
- [ ] shard のイベントと、`/health` の状態の変化をログに出す
- [ ] README と `docs/admin-api.md` を合わせる
- [ ] `bun run e2e chat` を実行する（起動の時に動く `src/index.ts` の変更を通す）
- [ ] 手動確認: 開発用の Bot を起動したまま、ネットワークを切るなどで Gateway の接続を切り、`/health` が 503 を返し、接続が戻ると 200 に戻ること、ログに再接続が出ることを確認する
- [ ] `docs/changes/gateway-health-check/` 削除（リリース完了時、git 履歴がアーカイブ）

## Open Questions / Risks

- **ACK の閾値**: Hello の間隔は Discord が決め、discord.js は shard の側にこの値を公開していない。固定の値にするか、間隔を読み取る方法を探すかを決める。固定の値なら、文書の例の 45000 ミリ秒の 2 回分と再開の時間に余裕を足した値になる。
- **イベントの途絶を検出するか**: 経過時間で 503 にしない限り、ACK が返るのにイベントだけが届かない状態は検出できない。検出するなら、静かなサーバーでの再起動を許せる長い上限（hermes-agent の既定は 4 時間）にするか、Bot が自分で dispatch のイベントを起こして届くかを調べる方式にするかを比べる。後者は、発言の投稿のように利用者に見える操作を使わずにできる方法を見つけていない。
- **再接続の間の readiness**: readiness probe も `/health` を使うデプロイ先では、再接続の間、Bot は Service から外れる。外部から届く経路は OAuth の callback（`/auth/callback`）だけなので、利用者への影響は再接続の間に `/account` の接続を終えようとした人に限られる。管理 API（`/admin/logs`、`/admin/metrics`）を同じ Service で通すデプロイ先では、Gateway の障害を調べたい間に管理 API にも届かなくなる。
- **Bot が実際に黙る状態の再現**: discord.js でイベントが届かなくなる状態を観測していないので、本 change の効果は確認できていない。ログを足した後に、Bot が黙った時刻の Gateway のログを読み、どの状態だったかを調べる。

## 参照

- [Discord Gateway の文書（Sending Heartbeats）](https://docs.discord.com/developers/events/gateway.md)
- discord.js 14.28.1: `node_modules/discord.js/src/client/Client.js`（`isReady`）、`node_modules/discord.js/src/client/websocket/WebSocketManager.js`、`node_modules/discord.js/src/client/websocket/WebSocketShard.js`
- `@discordjs/ws` 1.2.3: `node_modules/@discordjs/ws/dist/index.js`（`heartbeat`、`destroy`、`onClose`）
- [hermes-agent の Discord の文書（Gateway WebSocket health）](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/messaging/discord.md) と [adapter の実装](https://github.com/NousResearch/hermes-agent/blob/main/plugins/platforms/discord/adapter.py)（`_read_websocket_health`）
