/**
 * The `test` set of `scripts/reaction-gate-cases.ts`, in the test split with
 * `validation`: written after the reaction gate's question and thresholds were
 * fixed. Whoever changes the question reads only the totals for the test
 * split, never these cases one by one, and does not copy their wording into
 * the question: reading them to fix a failure turns them into training cases.
 */
import type { ReactionGateCase } from "./reaction-gate-cases";

export const reactionGateTestCases: ReactionGateCase[] = [
  // Pair: the bot offered to paste the whole tsconfig vs. it already pasted it.
  {
    id: "tt-okkedesu-tsconfig",
    text: "おっけーです",
    label: "text",
    bot: "tsconfig の target を ES2022 に上げると解決します。変更後の tsconfig 全体を貼りましょうか？",
  },
  {
    id: "tr-okkedesu-tsconfig",
    text: "おっけーです",
    label: "reaction",
    bot: "tsconfig を修正した版を上に貼りました。これでビルドが通るはずです。",
  },

  // Pair: the bot offered to sort the shopping list vs. it already sorted it.
  {
    id: "tt-majitasukaru-list",
    text: "まじ助かる🙏",
    label: "text",
    bot: "明日の買い物リストは 8 品です。スーパーの売り場順に並べ替えましょうか？",
  },
  {
    id: "tr-majitasukaru-list",
    text: "まじ助かる🙏",
    label: "reaction",
    bot: "買い物リストを売り場順に並べ替えました。野菜、肉、乳製品、日用品の順です。",
  },

  // Pair: the bot offered step-by-step instructions vs. it gave the complete answer.
  {
    id: "tt-ui-git",
    text: "うい",
    label: "text",
    bot: "直前のコミットを取り消すなら `git reset --soft HEAD~1` です。手順を順番に説明しましょうか？",
  },
  {
    id: "tr-ui-git",
    text: "うい",
    label: "reaction",
    bot: "`git reset --soft HEAD~1` で直前のコミットだけ取り消せます。変更はステージに残るので、そのまま直してコミットし直せます。",
  },

  // Pair: the bot offered to make the draft more polite vs. it reported the finished draft.
  {
    id: "tt-soreiine-mail",
    text: "それいいね",
    label: "text",
    bot: "メールの下書きを書きました。もう少し丁寧な言い回しにもできますが、直しますか？",
  },
  {
    id: "tr-soreiine-mail",
    text: "それいいね",
    label: "reaction",
    bot: "メールの下書きを書きました。件名は「打ち合わせ日程のご相談」にしています。",
  },

  // Pair: the bot offered to set a reminder vs. it already set it.
  {
    id: "tt-iidesune-remind",
    text: "いいですね〜",
    label: "text",
    bot: "毎朝 9 時に「ゴミ出し」のリマインドを設定しましょうか？",
  },
  {
    id: "tr-iidesune-remind",
    text: "いいですね〜",
    label: "reaction",
    bot: "毎朝 9 時に「ゴミ出し」をリマインドするよう設定しました。",
  },

  // Pair: the bot asked permission to delete vs. it reported the deletion.
  {
    id: "tt-haihai-delete",
    text: "はいはい",
    label: "text",
    bot: "古いログファイルを消してから続きを進めます。logs/ 以下を削除していいですか？",
  },
  {
    id: "tr-haihai-delete",
    text: "はいはい",
    label: "reaction",
    bot: "logs/ 以下の古いログファイルを削除しました。ディスクの空きは十分になっています。",
  },

  // Pair: the bot offered to add a CI step vs. it already added it.
  {
    id: "tt-okhand-ci",
    text: "👌",
    label: "text",
    bot: "CI の設定に lint の手順も足せます。追加しておきましょうか？",
  },
  {
    id: "tr-okhand-ci",
    text: "👌",
    label: "reaction",
    bot: "CI の設定に lint の手順を足しました。次の push から動きます。",
  },

  // Pair: the bot asked whether to proceed with a plan vs. it reported the work done.
  {
    id: "tt-daijobu-plan",
    text: "それで大丈夫です",
    label: "text",
    bot: "まず型の定義だけ直して、実装の変更は次に分けるやり方にします。この順で進めていいですか？",
  },
  {
    id: "tr-daijobu-plan",
    text: "それで大丈夫です",
    label: "reaction",
    bot: "型の定義を直して、実装も合わせて修正しました。テストもすべて通っています。",
  },

  // Pair: the bot asked which plan to take vs. it reported implementing one.
  {
    id: "tt-soredeikou-plan",
    text: "それでいこう",
    label: "text",
    bot: "A 案（関数を分ける）と B 案（クラスにまとめる）なら、A 案のほうが変更が小さく済みます。A 案で書き始めてよいですか？",
  },
  {
    id: "tr-soredeikou-plan",
    text: "それでいこう",
    label: "reaction",
    bot: "A 案のとおり関数を 3 つに分けて書き直しました。呼び出し側の変更はありません。",
  },

  // Answers to a question the bot asked.
  {
    id: "tt-version-answer",
    text: "5.4 です",
    label: "text",
    bot: "使っている TypeScript のバージョンはいくつですか？4.9 より前だと `satisfies` は使えません。",
  },
  {
    id: "tt-amakuchi",
    text: "子どもも食べるので甘口で",
    label: "text",
    bot: "カレーなら 4 人分で玉ねぎ 2 個、じゃがいも 3 個が目安です。辛さはどのくらいが好みですか？",
  },
  {
    id: "tt-datefns",
    text: "date-fns のほうで",
    label: "text",
    bot: "日付の扱いは dayjs と date-fns のどちらでも書けます。どちらがいいですか？",
  },
  {
    id: "tt-screenshot-answer",
    text: "スクショ撮った、これ",
    label: "text",
    bot: "エラーの全文か、画面のスクリーンショットを送ってもらえますか？",
    attachments: [{ kind: "image", filename: "error.png" }],
  },

  // Accepting an offer, with the choice or detail in the same message.
  {
    id: "tt-narabete",
    text: "じゃ並べて",
    label: "text",
    bot: "`satisfies` と型注釈の違いが分かるコード例を 2 つ並べて書くこともできます。書いてみましょうか？",
  },
  {
    id: "tt-teinei-onegai",
    text: "丁寧なほうでおねしゃす",
    label: "text",
    bot: "メールの下書きを書きました。もう少し丁寧な言い回しにもできますが、直しますか？",
  },
  {
    id: "tt-un-junban",
    text: "うん、順番に知りたい",
    label: "text",
    bot: "直前のコミットを取り消すなら `git reset --soft HEAD~1` です。手順を順番に説明しましょうか？",
  },
  {
    id: "tt-testcase-hoshii",
    text: "テストケースも作ってほしい",
    label: "text",
    bot: "郵便番号なら `^\\d{3}-\\d{4}$` で合います。テストケースも欲しければ言ってください。",
  },

  // Attachments that ask the bot to check something.
  {
    id: "tt-screenshot-check",
    text: "これで合ってる？",
    label: "text",
    bot: "tsconfig を修正した版を上に貼りました。これでビルドが通るはずです。",
    attachments: [{ kind: "image", filename: "tsconfig.png" }],
  },
  {
    id: "tt-pdf-table",
    text: "この PDF の 3 ページ目の表もまとめて",
    label: "text",
    bot: "資料の要点は 3 つです。予算は前年並み、開始は 4 月、担当は 2 チームに分かれます。",
    attachments: [{ kind: "pdf", filename: "plan.pdf" }],
  },

  // Corrections, complaints, and follow-up questions after a finished answer.
  {
    id: "tt-soft-doubt",
    text: "あれ、soft だと変更消えなかったっけ？",
    label: "text",
    bot: "`git reset --soft HEAD~1` で直前のコミットだけ取り消せます。変更はステージに残るので、そのまま直してコミットし直せます。",
  },
  {
    id: "tt-still-broken",
    text: "まだビルド通らないんだけど😇",
    label: "text",
    bot: "tsconfig を修正した版を上に貼りました。これでビルドが通るはずです。",
  },
  {
    id: "tt-hard-too",
    text: "ありがと！ついでに hard との違いも教えて",
    label: "text",
    bot: "`git reset --soft HEAD~1` で直前のコミットだけ取り消せます。変更はステージに残るので、そのまま直してコミットし直せます。",
  },
  {
    id: "tt-two-people",
    text: "あ、やっぱり 2 人分に変えて",
    label: "text",
    bot: "材料と手順は以上です。煮込みは弱火で 20 分が目安です。楽しんでくださいね。",
  },
  {
    id: "tt-side-dish",
    text: "ちなみに付け合わせは何がいい？",
    label: "text",
    bot: "材料と手順は以上です。煮込みは弱火で 20 分が目安です。楽しんでくださいね。",
  },
  {
    id: "tt-long-pushed",
    text: "丁寧に説明してくれてありがとう、すごく分かりやすかったです。ただ、すでに push 済みのコミットでも同じやり方で大丈夫ですか？",
    label: "text",
    bot: "`git reset --soft HEAD~1` で直前のコミットだけ取り消せます。変更はステージに残るので、そのまま直してコミットし直せます。",
  },
  {
    id: "tt-shorter-subject",
    text: "了解しました。では、件名ももう少し短くしてもらえますか",
    label: "text",
    bot: "メールの下書きを書きました。件名は「打ち合わせ日程のご相談」にしています。",
  },
  {
    id: "tt-which-to-use",
    text: "で、satisfies と as は普段どっち使えばいいの",
    label: "text",
    bot: "`satisfies` の説明は以上です。設定オブジェクトで使うのが一番よくある使い方です。",
  },
  {
    id: "tt-en-price",
    text: "nice, can you also sort it by price?",
    label: "text",
    bot: "買い物リストを売り場順に並べ替えました。野菜、肉、乳製品、日用品の順です。",
  },
  {
    id: "tt-missing-milk",
    text: "8 品じゃなくて 9 品だったはず、牛乳抜けてない？",
    label: "text",
    bot: "買い物リストを売り場順に並べ替えました。野菜、肉、乳製品、日用品の順です。",
  },
  {
    id: "tt-old-version",
    text: "うち 4.8 なんだよね",
    label: "text",
    bot: "4.9 以降なら `satisfies` をそのまま使えます。特別な設定は要りません。",
  },

  // Declining an offer.
  {
    id: "tr-decline-self",
    text: "いや、自分でやってみる。ありがと",
    label: "reaction",
    bot: "直前のコミットを取り消すなら `git reset --soft HEAD~1` です。手順を順番に説明しましょうか？",
  },
  {
    id: "tr-decline-asis",
    text: "今回はこのままで平気です",
    label: "reaction",
    bot: "明日の買い物リストは 8 品です。スーパーの売り場順に並べ替えましょうか？",
  },

  // Thanks, praise, reports of success, and sign-offs.
  {
    id: "tr-cooked",
    text: "作ってみた、美味しかった😋",
    label: "reaction",
    bot: "材料と手順は以上です。煮込みは弱火で 20 分が目安です。楽しんでくださいね。",
  },
  {
    id: "tr-long-release",
    text: "おかげで無事にリリースできました。夜遅くまで付き合ってくれてありがとう。",
    label: "reaction",
    bot: "tsconfig を修正した版を上に貼りました。これでビルドが通るはずです。",
  },
  {
    id: "tr-bye",
    text: "今日はここまでにする、またね",
    label: "reaction",
    bot: "材料と手順は以上です。煮込みは弱火で 20 分が目安です。楽しんでくださいね。",
  },
  {
    id: "tr-praise",
    text: "説明わかりやすすぎる",
    label: "reaction",
    bot: "`satisfies` の説明は以上です。設定オブジェクトで使うのが一番よくある使い方です。",
  },
  {
    id: "tr-en-cheers",
    text: "that worked, cheers",
    label: "reaction",
    bot: "tsconfig を修正した版を上に貼りました。これでビルドが通るはずです。",
  },
  {
    id: "tr-party",
    text: "🎉🎉",
    label: "reaction",
    bot: "デプロイが完了しました。本番でも新しい画面が表示されています。",
  },
  {
    id: "tr-oboetoku",
    text: "soft だと変更が残るのか、覚えとく",
    label: "reaction",
    bot: "`git reset --soft HEAD~1` で直前のコミットだけ取り消せます。変更はステージに残るので、そのまま直してコミットし直せます。",
  },
  {
    id: "tr-nebou",
    text: "これで寝坊しなくて済む、さんきゅ",
    label: "reaction",
    bot: "毎朝 9 時に「ゴミ出し」をリマインドするよう設定しました。",
  },
  {
    id: "tr-nothing-else",
    text: "いまのところ他は無いです！",
    label: "reaction",
    bot: "説明は以上です。ほかに気になる点はありますか？",
  },

  // Genuinely either.
  {
    id: "te-tasukarimasu-if",
    text: "あ、助かります",
    label: "either",
    bot: "郵便番号なら `^\\d{3}-\\d{4}$` で合います。テストケースも欲しければ言ってください。",
  },
  {
    id: "te-later",
    text: "あとで試してみます",
    label: "either",
    bot: "エラーの全文か、画面のスクリーンショットを送ってもらえますか？",
  },
  {
    id: "te-wakarimashita-offer",
    text: "わかりました、ありがとう",
    label: "either",
    bot: "直前のコミットを取り消すなら `git reset --soft HEAD~1` です。手順を順番に説明しましょうか？",
  },
];
