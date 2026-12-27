# DisQord 実装進捗

---

## バックログ（優先度順）

各機能の詳細設計は [docs/changes/](changes/) を参照。

<!-- AUTO:PROGRESS:START -->
| 機能 | 優先度 | ステータス | 概要 |
| ---- | ------ | ---------- | ---- |
| [コード実行の結果と検索結果のリンクを折りたたみで表示する](changes/collapse-tool-results/design.md) | 中 | in-progress | コード実行のコマンドと出力、Web 検索の結果のリンクを、見出しだけを見せる Discord の折りたたみコンポーネント（Collapsible）で表示する |
| [回答の再生成](changes/conversation-regeneration/design.md) | 中 | in-progress | 最後の返答に付くボタンで、返答のページを書き換えて同じ発言に答え直す |
| [判定とツール選択の評価を分割し、1 変更ずつ改善する](changes/eval-hillclimbing/design.md) | 中 | in-progress | 返答判定と反応判定の評価の例を train と test に分け、ツール選択の評価を足し、1 回に 1 つの変更を両方の集合で測って採否を決める手順を定める |
| [外の MCP サーバのツールを会話から使う](changes/mcp-client/design.md) | 中 | implemented | サーバーの管理者が /config で MCP サーバを登録し、許可された人が Bot にメンションしたとき、モデルがそのツールを呼ぶ。書き込むツールは、頼んだ本人がボタンを押すまで実行しない |
| [推論を折りたたみで表示する](changes/reasoning-collapsible/design.md) | 中 | implemented | 返答の推論を、黒塗りの文字の代わりに Discord の折りたたみコンポーネント（Collapsible）で表示する |
| [生成中に同じ人が送った追加の発言の扱い](changes/busy-followup-handling/design.md) | 低 | investigating | 返答の生成中に同じ人が訂正や追加を送ったとき、前の生成を止めて、両方の発言に 1 つの返答で答え直す |
| [選択肢のボタンで利用者に聞き返すツール](changes/clarify-choice-tool/design.md) | 低 | investigating | 依頼が曖昧なとき、モデルが選択肢のボタンの付いた質問を出し、依頼した人が押すと、その選択を受けて次の返答を始める |
| [定期実行に flex の service tier を使う](changes/cron-flex-tier/design.md) | 低 | investigating | 定期実行の生成リクエストに flex の service tier を指定し、同じモデルのまま優先度の低い処理枠で生成する。費用が下がるかはモデルのエンドポイントの値段による。flex が使えないときは今と同じリクエストで送り直す |
| [会話の分岐 (fork)](changes/fork/design.md) | 低 | investigating | 指定した発言からスレッドを作り、そのスレッドの会話が親チャンネルの発言以前まで遡って読めるようにする |
| [/health で Gateway の無応答を検出する](changes/gateway-health-check/design.md) | 低 | investigating | /health が、接続が Ready でない間に加えて heartbeat の ACK が途絶えた間にも 503 を返し、デプロイ先の liveness probe が再起動できるようにする。つながったままイベントだけが届かない状態は、最後のイベントからの時間を示すだけにとどめる |
| [サーバーツール付きの返答の LLM 入力を見る](changes/llm-input-server-tools/design.md) | 低 | investigating | Web 検索や会話履歴を有効にしたギルドでは、OpenRouter のサーバーツールを渡すので「LLM 入力を見る」で入力を見られない（Web 検索が無効なときの Anthropic のモデルを除く）。見られるようにする方法を決める |
| [サーバーツールの費用の上限](changes/server-tool-cost-limit/design.md) | 低 | investigating | stop_server_tools_when の max_cost と step_count_is を使い、1 回の応答で Web 検索などの server tool に使う費用と回数に上限を掛ける |
| [生成中に実行中のツール名を出す](changes/tool-progress-display/design.md) | 低 | investigating | 返答の生成中に、停止ボタンの横の「生成中...」を、実行中のツールの内容（「過去の発言を読んでいます...」など）に替える |
<!-- AUTO:PROGRESS:END -->

---

## 完了済み

変更履歴の詳細は [CHANGELOG.md](../CHANGELOG.md) を参照。
