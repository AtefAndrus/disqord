# DisQord 実装進捗

---

## バックログ（優先度順）

各機能の詳細設計は [docs/changes/](changes/) を参照。

<!-- AUTO:PROGRESS:START -->
| 機能 | 優先度 | ステータス | 概要 |
| ---- | ------ | ---------- | ---- |
| [自動応答の返答判定の再調整](changes/reply-gate-retuning/design.md) | 高 | investigating | v1.16.0 の調整後も残る、人どうしの会話への割り込みと、調べれば答えの出る疑問の取りこぼしを、判定の問いの基準で直す |
| [ChatGPT プランでの応答](changes/chatgpt-plan-provider/design.md) | 中 | investigating | ホスティング者本人の発言に、Sign in with ChatGPT で接続した本人の ChatGPT プランで答え、OpenRouter の従量課金を減らす |
| [コード実行（OpenRouter shell server tool）](changes/code-execution/design.md) | 中 | investigating | OpenRouter の shell server tool による hosted サンドボックスでのコード実行と、その結果の Discord 表示 |
| [回答の再生成と取り消し](changes/conversation-regeneration/design.md) | 中 | investigating | 返答のページを書き換えて同じ発言に答え直す再生成と、返答のページを消して会話から外す取り消し |
| [判定とツール選択の評価を分割し、1 変更ずつ改善する](changes/eval-hillclimbing/design.md) | 中 | investigating | 返答判定と反応判定の評価の例を train と test に分け、ツール選択の評価を足し、1 回に 1 つの変更を両方の集合で測って採否を決める手順を定める |
| [解説に前の会話を渡す](changes/explain-conversation/design.md) | 中 | implemented | 「解説する」で、選んだメッセージより前の会話を背景としてモデルに渡し、省略された語や話題を踏まえて解説する |
| [設定パネルでの、Bot が閲覧できないチャンネルの扱い](changes/hidden-channel-settings/design.md) | 中 | in-progress | Discord が名前と権限を隠すチャンネルを、設定パネルの一覧で見分けられるようにし、管理ロールだけの人も一覧から外せるようにする |
| [画像生成](changes/image-generation/design.md) | 中 | investigating | OpenRouter で画像を生成し、生成画像と生成ファイルを Discord の MediaGallery / File で表示する |
| [数式を画像で表示する](changes/math-rendering/design.md) | 中 | investigating | 返答の別行立ての数式を PNG にして本文の該当位置に差し込み、文中の数式はコードの表記にする |
| [サーバー内のメッセージ検索ツール](changes/message-search-tool/design.md) | 中 | investigating | Discord の Search Guild Messages をクライアントツールにし、会話の窓より前やほかのチャンネルの発言を、依頼した人が読める範囲で探せるようにする |
| [返答への不満の記録と本番の監査](changes/quality-feedback/design.md) | 中 | investigating | 利用者が返答への不満を伝える手段と、運営者が返答とその前後の会話を DisQord 自身で監査する手段を、扱う発言の範囲と保存の有無を決めてから作る |
| [推論を折りたたみで表示する](changes/reasoning-collapsible/design.md) | 中 | planned | 返答の推論を、黒塗りの文字の代わりに Discord の折りたたみコンポーネント（Collapsible）で表示する |
| [設定階層化 + LLMパラメータ + カスタムプロンプト](changes/settings-hierarchy/design.md) | 中 | investigating | guild/channel/user 設定階層 + LLM パラメータ + カスタムプロンプト |
| [会話の分岐 (fork)](changes/fork/design.md) | 低 | investigating | 指定した発言からスレッドを作り、そのスレッドの会話が親チャンネルの発言以前まで遡って読めるようにする |
| [サーバーツール付きの返答の LLM 入力を見る](changes/llm-input-server-tools/design.md) | 低 | investigating | Web 検索や会話履歴を有効にしたギルドでは、OpenRouter のサーバーツールを渡すので「LLM 入力を見る」で入力を見られない。見られるようにする方法を決める |
| [Web 検索の前後の文章の区切り](changes/search-text-break/design.md) | 低 | investigating | モデルが Web 検索の前に書いた文と検索の後の本文が改行なしでつながり、本文の先頭の Markdown が崩れるのを防ぐ |
<!-- AUTO:PROGRESS:END -->

---

## 完了済み

変更履歴の詳細は [CHANGELOG.md](../CHANGELOG.md) を参照。
