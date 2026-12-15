# DisQord 実装進捗

---

## バックログ（優先度順）

各機能の詳細設計は [docs/changes/](changes/) を参照。

<!-- AUTO:PROGRESS:START -->
| 機能 | 優先度 | ステータス | 概要 |
| ---- | ------ | ---------- | ---- |
| [定期実行の結論だけの投稿、\[SILENT\] 判定、実行ログ](changes/cron-silent-and-logs/design.md) | 高 | implemented | 定期実行では検索の前置きを除いた結論だけを投稿し、前置きの後に \[SILENT\] を書いた回を投稿せず、成功と失敗をジョブ ID 付きでログに残す |
| [自動応答の返答判定の再調整](changes/reply-gate-retuning/design.md) | 高 | investigating | v1.16.0 の調整後も残る、人どうしの会話への割り込みと、調べれば答えの出る疑問の取りこぼしを、判定の問いの基準で直す |
| [Bot に自分の機能を知らせる](changes/bot-self-knowledge/design.md) | 中 | in-progress | バージョン、呼び出し方、このサーバーで有効な機能、コマンドを system メッセージで渡し、Bot が自分について古い Web 検索の結果から答えないようにする |
| [ChatGPT プランでの応答](changes/chatgpt-plan-provider/design.md) | 中 | investigating | ホスティング者本人の発言に、Sign in with ChatGPT で接続した本人の ChatGPT プランで答え、OpenRouter の従量課金を減らす |
| [コード実行（OpenRouter shell server tool）](changes/code-execution/design.md) | 中 | investigating | OpenRouter の shell server tool による hosted サンドボックスでのコード実行と、その結果の Discord 表示 |
| [コマンド体系の作り直し](changes/command-redesign/design.md) | 中 | in-progress | 自分のこと（/account）、サーバーの設定（/config）、状態の閲覧（/status）に入口を分け、同じ情報や操作の入口を 1 つにする |
| [回答の再生成と取り消し](changes/conversation-regeneration/design.md) | 中 | investigating | 返答のページを書き換えて同じ発言に答え直す再生成と、返答のページを消して会話から外す取り消し |
| [カスタム絵文字・スタンプ・GIF への対応](changes/discord-expressions/design.md) | 中 | in-progress | カスタム絵文字、スタンプ、GIF の埋め込みをモデルが読めるようにし、返信でサーバーのカスタム絵文字を使えるようにする |
| [画像生成](changes/image-generation/design.md) | 中 | investigating | OpenRouter で画像を生成し、生成画像と生成ファイルを Discord の MediaGallery / File で表示する |
| [数式を画像で表示する](changes/math-rendering/design.md) | 中 | investigating | 返答の別行立ての数式を PNG にして本文の該当位置に差し込み、文中の数式はコードの表記にする |
| [メッセージの解説（コンテキストメニュー）](changes/message-explain/design.md) | 中 | in-progress | メッセージの右クリックメニュー「アプリ → 解説する」で、そのメッセージの専門用語や背景を本人にだけ見える返信で解説する |
| [サーバー内のメッセージ検索ツール](changes/message-search-tool/design.md) | 中 | investigating | Discord の Search Guild Messages をクライアントツールにし、会話の窓より前やほかのチャンネルの発言を、依頼した人が読める範囲で探せるようにする |
| [返答への不満の記録と本番の監査](changes/quality-feedback/design.md) | 中 | investigating | 利用者が返答への不満を伝える手段と、運営者が返答とその前後の会話を DisQord 自身で監査する手段を、扱う発言の範囲と保存の有無を決めてから作る |
| [設定階層化 + LLMパラメータ + カスタムプロンプト](changes/settings-hierarchy/design.md) | 中 | investigating | guild/channel/user 設定階層 + LLM パラメータ + カスタムプロンプト |
| [返答に出る \[current\] を発言へのリンクにする](changes/current-ref-link/design.md) | 低 | implemented | モデルが返答に書いた \[current\] を、\[m<N>\] と同じく今回の発言へのリンクに書き換える |
| [会話の分岐 (fork)](changes/fork/design.md) | 低 | investigating | 指定した発言からスレッドを作り、そのスレッドの会話が親チャンネルの発言以前まで遡って読めるようにする |
| [サーバーツール付きの返答の LLM 入力を見る](changes/llm-input-server-tools/design.md) | 低 | investigating | Web 検索や会話履歴を有効にしたギルドでは、OpenRouter のサーバーツールを渡すので「LLM 入力を見る」で入力を見られない。見られるようにする方法を決める |
| [Web 検索の前後の文章の区切り](changes/search-text-break/design.md) | 低 | investigating | モデルが Web 検索の前に書いた文と検索の後の本文が改行なしでつながり、本文の先頭の Markdown が崩れるのを防ぐ |
| [ストリーミング中の分割表示の改善](changes/streaming-split-ux/design.md) | 低 | implemented | 複数メッセージに分かれる返信で、数文字だけのメッセージが現れたり文章が移動して見えたりする表示を直す |
| [使用統計](changes/usage-stats/design.md) | 低 | implemented | サーバー/ユーザー/モデル別の使用量とコストを記録し /stats で表示する |
<!-- AUTO:PROGRESS:END -->

---

## 完了済み

変更履歴の詳細は [CHANGELOG.md](../CHANGELOG.md) を参照。
