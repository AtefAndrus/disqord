# DisQord 実装進捗

---

## バックログ（優先度順）

各機能の詳細設計は [docs/changes/](changes/) を参照。

<!-- AUTO:PROGRESS:START -->
| 機能 | 優先度 | ステータス | 概要 |
| ---- | ------ | ---------- | ---- |
| [自動応答の返答判定の再調整](changes/reply-gate-retuning/design.md) | 高 | implemented | v1.16.0 の調整後も残る、人どうしの会話への割り込みと、調べれば答えの出る疑問の取りこぼしを、判定の問いの基準で直す |
| [音声メッセージの文字起こしと動画の入力](changes/audio-video-input/design.md) | 中 | implemented | Discord の音声メッセージと音声ファイルを OpenRouter の文字起こしでテキストにしてモデルに渡し、動画の添付は動画に対応したモデルに渡す |
| [コード実行（OpenRouter shell server tool）](changes/code-execution/design.md) | 中 | implemented | OpenRouter の shell server tool による hosted サンドボックスでのコード実行と、その結果の Discord 表示 |
| [回答の再生成](changes/conversation-regeneration/design.md) | 中 | in-progress | 最後の返答に付くボタンで、返答のページを書き換えて同じ発言に答え直す |
| [e2e のシナリオに必要な設定の自動切り替え](changes/e2e-scenario-settings/design.md) | 中 | implemented | `bun run e2e` が、選んだシナリオに必要な `/config` の設定を bot の起動の前に入れ、終わったら元の値に戻す |
| [判定とツール選択の評価を分割し、1 変更ずつ改善する](changes/eval-hillclimbing/design.md) | 中 | in-progress | 返答判定と反応判定の評価の例を train と test に分け、ツール選択の評価を足し、1 回に 1 つの変更を両方の集合で測って採否を決める手順を定める |
| [画像生成](changes/image-generation/design.md) | 中 | implemented | OpenRouter で画像を生成し、生成画像と生成ファイルを Discord の MediaGallery / File で表示する |
| [数式を画像で表示する](changes/math-rendering/design.md) | 中 | implemented | 返答の別行立ての数式を PNG にして本文の該当位置に差し込み、文中の数式はコードの表記にする |
| [画像生成と文字起こしのモデルの選択](changes/media-model-selection/design.md) | 中 | implemented | 画像生成のモデルをサーバー、チャンネル、ユーザーごとに、文字起こしのモデルをサーバーごとに選べるようにする |
| [サーバー内のメッセージ検索ツール](changes/message-search-tool/design.md) | 中 | implemented | Discord の Search Guild Messages をクライアントツールにし、全員が読めるチャンネルと依頼されたチャンネルの過去の発言を、モデルが条件を付けて探せるようにする |
| [停止中に届いた発言に起動後に答える](changes/missed-mention-recovery/design.md) | 中 | implemented | Bot が止まっていた間や Gateway のセッションを作り直す間に届いたメンションと自動応答チャンネルの発言を、起動後に Discord の履歴から見つけ、返答の記録で二重の返答を防ぎながら答える |
| [プロンプトキャッシュの指定](changes/prompt-caching/design.md) | 中 | implemented | 会話履歴を読む返答のリクエストで、Anthropic と OpenAI のモデルにだけ会話の窓の終わりへキャッシュの区切り（prompt_cache_breakpoint）を付け、書き込み量を footer と使用量の記録に残す |
| [返答の報告と、報告された返答の確認](changes/quality-feedback/design.md) | 中 | implemented | 利用者が bot の返答を右クリックのメニューから理由を選んで報告し、運営者が報告された返答とその前後 10 件ずつの発言だけを管理 API で読む |
| [推論を折りたたみで表示する](changes/reasoning-collapsible/design.md) | 中 | planned | 返答の推論を、黒塗りの文字の代わりに Discord の折りたたみコンポーネント（Collapsible）で表示する |
| [同じ人の続けての発言をまとめて判定する](changes/reply-message-batching/design.md) | 中 | implemented | 自動応答チャンネルで、同じ人が続けて送った発言を少し待ってから、最後の発言を起点にまとめて判定し、1 回だけ答える |
| [設定階層化 + LLMパラメータ + カスタムプロンプト](changes/settings-hierarchy/design.md) | 中 | in-progress | guild/channel/user 設定階層 + LLM パラメータ + カスタムプロンプト |
| [URL の先のページと PDF を読む](changes/web-fetch-tool/design.md) | 中 | implemented | Web 検索を有効にしたサーバーで、OpenRouter の openrouter:web_fetch サーバーツールを使い、貼られた URL や検索で見つけたページと PDF をモデルが読めるようにする |
| [生成中に同じ人が送った追加の発言の扱い](changes/busy-followup-handling/design.md) | 低 | investigating | 返答の生成中に同じ人が訂正や追加を送ったとき、前の生成を止めて、両方の発言に 1 つの返答で答え直す |
| [選択肢のボタンで利用者に聞き返すツール](changes/clarify-choice-tool/design.md) | 低 | investigating | 依頼が曖昧なとき、モデルが選択肢のボタンの付いた質問を出し、依頼した人が押すと、その選択を受けて次の返答を始める |
| [定期実行に flex の service tier を使う](changes/cron-flex-tier/design.md) | 低 | investigating | 定期実行の生成リクエストに flex の service tier を指定し、同じモデルのまま優先度の低い処理枠で生成する。費用が下がるかはモデルのエンドポイントの値段による。flex が使えないときは今と同じリクエストで送り直す |
| [会話の分岐 (fork)](changes/fork/design.md) | 低 | investigating | 指定した発言からスレッドを作り、そのスレッドの会話が親チャンネルの発言以前まで遡って読めるようにする |
| [/health で Gateway の無応答を検出する](changes/gateway-health-check/design.md) | 低 | investigating | /health が、接続が Ready でない間に加えて heartbeat の ACK が途絶えた間にも 503 を返し、デプロイ先の liveness probe が再起動できるようにする。つながったままイベントだけが届かない状態は、最後のイベントからの時間を示すだけにとどめる |
| [サーバーツール付きの返答の LLM 入力を見る](changes/llm-input-server-tools/design.md) | 低 | investigating | Web 検索や会話履歴を有効にしたギルドでは、OpenRouter のサーバーツールを渡すので「LLM 入力を見る」で入力を見られない（Web 検索が無効なときの Anthropic のモデルを除く）。見られるようにする方法を決める |
| [Web 検索の前後の文章の区切り](changes/search-text-break/design.md) | 低 | implemented | モデルが Web 検索の前に書いた文と検索の後の本文が改行なしでつながり、本文の先頭の Markdown が崩れるのを防ぐ |
| [サーバーツールの費用の上限](changes/server-tool-cost-limit/design.md) | 低 | investigating | stop_server_tools_when の max_cost と step_count_is を使い、1 回の応答で Web 検索などの server tool に使う費用と回数に上限を掛ける |
| [生成中に実行中のツール名を出す](changes/tool-progress-display/design.md) | 低 | investigating | 返答の生成中に、停止ボタンの横の「生成中...」を、実行中のツールの内容（「過去の発言を読んでいます...」など）に替える |
<!-- AUTO:PROGRESS:END -->

---

## 完了済み

変更履歴の詳細は [CHANGELOG.md](../CHANGELOG.md) を参照。
