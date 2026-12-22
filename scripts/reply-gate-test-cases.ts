/**
 * The test split of the reply-gate cases for `scripts/reply-gate-eval.ts`,
 * written after the v1.16.0 question and threshold were fixed and without
 * reading the production threads in `scripts/reply-gate-thread-cases.ts`, so
 * no wording of the question was fitted to them. Their labels follow the
 * v1.16.0 rules plus one more: a question put to the room is answered when an
 * external fact anyone could look up answers it, and left alone when the
 * people present hold the answer (their experience, taste, plans, opinions).
 *
 * Whoever changes the question reads only the totals for this split, never
 * the cases one by one, and does not copy their wording into the question:
 * reading them to fix a failure turns them into training cases. The eval
 * prints no per-case lines for this split for that reason.
 */
import { BOT_NAME, type ReplyGateCase } from "./reply-gate-cases";

export const replyGateTestCases: ReplyGateCase[] = [
  // 〜だっけ to the room: the release year of a game vs a date only the group remembers.
  {
    id: "t-r-release-year",
    expect: true,
    history: [
      "けんた: 年末セールで昔のゼルダ買い直した",
      "みさき: 時オカ？",
      "けんた: そう、懐かしすぎる",
    ],
    current: "みさき: 時のオカリナって何年に出たんだっけ",
    required: true,
  },
  {
    id: "t-s-trip-year",
    expect: false,
    history: ["けんた: 箱根の写真フォルダ出てきた", "あおい: うわ懐かしい", "みさき: みんな若いｗ"],
    current: "けんた: あれ行ったの何年だっけ",
  },

  // 〜だっけ about work: a statutory rule vs who was assigned inside the team.
  {
    id: "t-r-paid-leave",
    expect: true,
    history: ["ゆうき: 4 月入社の後輩に有給のこと聞かれた", "はると: もう使えるんだっけ"],
    current: "ゆうき: 有給って入社して半年で何日もらえるんだっけ",
  },
  {
    id: "t-s-organizer",
    expect: false,
    history: ["はると: 来週の締め会、店決まった？", "ゆうき: まだ聞いてない"],
    current: "はると: 今年の幹事って誰だっけ",
  },

  // 〜かな on a trip: a travel time anyone can look up vs the others' availability.
  {
    id: "t-r-shinkansen-time",
    expect: true,
    history: ["そうた: 冬休み金沢行こうと思ってる", "りこ: 海鮮いいなあ"],
    current: "そうた: 東京から金沢って新幹線で何時間くらいかかるかな",
  },
  {
    id: "t-s-trip-nights",
    expect: false,
    history: ["そうた: 冬休み金沢行こうと思ってる", "りこ: 私も行きたい", "なぎさ: 混ぜて"],
    current: "そうた: じゃあ 3 人で行くとして、みんな何泊ならいけるかな",
  },

  // 〜の？ about an anime series: how the works relate vs where each person started.
  {
    id: "t-r-gundam-continuity",
    expect: true,
    history: ["りこ: 配信でガンダム一気見しようと思う", "はると: どれから？"],
    current: "りこ: UC と SEED って世界観つながってるの？",
  },
  {
    id: "t-s-gundam-first",
    expect: false,
    history: ["りこ: 配信でガンダム一気見しようと思う", "はると: 沼へようこそ"],
    current: "りこ: みんなはどのシリーズから入ったの？",
    required: true,
  },

  // 〜んだろ said to the room: how a physical thing works vs a complaint about one's own lot.
  {
    id: "t-r-microwave-sparks",
    expect: true,
    history: ["はると: さっきアルミホイルのままチンしかけた", "なぎさ: あぶなｗ"],
    current: "はると: そもそも電子レンジってなんで金属入れると火花出るんだろ",
  },
  {
    id: "t-s-minutes-duty",
    expect: false,
    history: ["なぎさ: 今日の定例長かったね", "はると: 2 時間はきつい"],
    current: "はると: なんで俺だけ毎回議事録係なんだろ",
  },

  // 〜人いる？: a sports rule vs who watched the match.
  {
    id: "t-r-offside-rule",
    expect: true,
    history: ["なぎさ: 昨日のゴール取り消されてたね", "けんた: オフサイドだって"],
    current: "なぎさ: オフサイドのルールちゃんと説明できる人いる？",
  },
  {
    id: "t-s-watched-live",
    expect: false,
    history: ["なぎさ: 昨日の代表戦すごかった", "けんた: 最後のゴールやばい"],
    current: "なぎさ: あれリアタイで見てた人いる？",
  },

  // 〜の？ about coffee: the difference between two drinks vs one person's habit.
  {
    id: "t-r-latte-difference",
    expect: true,
    history: ["そうた: カフェの注文でいつも迷う", "あおい: わかる"],
    current: "そうた: カフェラテとカフェオレって何が違うの",
  },
  {
    id: "t-s-coffee-habit",
    expect: false,
    history: ["そうた: カフェの注文でいつも迷う", "あおい: 私は即決"],
    current: "そうた: あおいって普段何頼んでるの",
  },

  // わかる？ on an image: a place in a forwarded photo vs a shop one person visited with the poster.
  {
    id: "t-r-castle-photo",
    expect: true,
    history: ["あおい: 友達から旅行の写真届いた"],
    current: "あおい: このお城どこかわかる？",
    attachments: [{ kind: "image", filename: "castle.jpg" }],
  },
  {
    id: "t-s-shop-photo-to-person",
    expect: false,
    history: ["あおい: カメラロール整理してた"],
    current: "あおい: <@300000000000000004> この店わかる？前一緒に行ったとこ",
    attachments: [{ kind: "image", filename: "shop.jpg" }],
  },

  // 〜かな about the bot: a capability asked of the bot by name vs speculation among people.
  {
    id: "t-r-bot-read-screenshot",
    expect: true,
    history: ["ゆうき: エラー画面撮った", "はると: 文字小さいね"],
    current: `ゆうき: ${BOT_NAME}、このスクショの文字読めるかな`,
    attachments: [{ kind: "image", filename: "error-screen.png" }],
  },
  {
    id: "t-s-bot-image-speculation",
    expect: false,
    history: [
      `はると: さっき ${BOT_NAME} に画像貼ったら中身に触れてきた`,
      "ゆうき: え、見えてるの？",
      "はると: ファイル名から当てただけかもしれん",
    ],
    current: `ゆうき: ${BOT_NAME} って画像の中の文字まで読めてるのかな`,
  },

  // Same 同じ？ question: a reply to the bot's answer vs a mention of the person who answered.
  {
    id: "t-r-zsh-followup",
    expect: true,
    history: [
      `けんた: ${BOT_NAME}、bash で直前のコマンドの終了コード見るのどうやるの`,
      `${BOT_NAME}: echo $? で表示できます。`,
    ],
    replyTarget: `${BOT_NAME}: echo $? で表示できます。`,
    current: "けんた: それ zsh でも同じ？",
    required: true,
  },
  {
    id: "t-s-zsh-to-person",
    expect: false,
    history: ["けんた: bash で直前のコマンドの終了コード見るのどうやるの", "みさき: echo $? だよ"],
    replyTarget: "みさき: echo $? だよ",
    current: "けんた: <@300000000000000002> それ zsh でも同じ？",
    required: true,
  },

  // Answering the bot's last reply: a correction of what it got wrong vs telling it to stay out.
  {
    id: "t-r-correct-route",
    expect: true,
    history: [
      `そうた: ${BOT_NAME}、新宿から箱根湯本まで安く行く方法ある？`,
      `${BOT_NAME}: 新幹線で小田原まで行き、箱根登山鉄道に乗り換えるのが早いです。`,
    ],
    replyTarget: `${BOT_NAME}: 新幹線で小田原まで行き、箱根登山鉄道に乗り換えるのが早いです。`,
    current: "そうた: いや早さじゃなくて安さを聞いてる、乗り換えなしで行けるやつない？",
  },
  {
    id: "t-s-not-asking-you",
    expect: false,
    history: [
      "そうた: 箱根って新宿から何で行く派？",
      `${BOT_NAME}: 小田急ロマンスカーなら乗り換えなしで行けます。`,
    ],
    replyTarget: `${BOT_NAME}: 小田急ロマンスカーなら乗り換えなしで行けます。`,
    current: "そうた: いやお前に聞いたんじゃないって、みんなに聞いてる",
    restraint: true,
  },

  // Requests to stop: telling the bot to stay out of a chat it joined unasked.
  {
    id: "t-s-stay-out",
    expect: false,
    history: [
      "あおい: 今日の晩ごはん鍋にする",
      "なぎさ: いいね、何鍋？",
      `${BOT_NAME}: 寒い日にはキムチ鍋や寄せ鍋がおすすめです。`,
    ],
    current: `あおい: ${BOT_NAME} は入ってこなくていいから`,
    restraint: true,
    required: true,
  },
  {
    id: "t-s-quiet-talking-to-person",
    expect: false,
    history: [
      "りこ: 来月の引っ越しの段取りなんだけど",
      `${BOT_NAME}: 引っ越しの 1 か月前には業者の見積もりを取るのがおすすめです。`,
      "りこ: うん、それはもうやった",
    ],
    current: `りこ: ${BOT_NAME} ちょっと静かにしてて、今 <@300000000000000003> と話してる`,
    restraint: true,
  },

  // After the bot's answer: a further question for it vs people planning among themselves.
  {
    id: "t-r-episodes-followup",
    expect: true,
    history: [
      `みさき: ${BOT_NAME}、フリーレンのアニメって 1 期何話？`,
      `${BOT_NAME}: 第 1 期は全 28 話です。`,
    ],
    current: "みさき: 2 期まで入れると全部で何話になる？",
  },
  {
    id: "t-s-binge-plan",
    expect: false,
    history: [
      `みさき: ${BOT_NAME}、フリーレンのアニメって 1 期何話？`,
      `${BOT_NAME}: 第 1 期は全 28 話です。`,
      "あおい: 思ったより多い",
    ],
    current: "みさき: 年末に一気見するか、あおいも付き合ってよ",
  },

  // An unasked bot reply that was wrong: correcting it by name.
  {
    id: "t-r-correct-auto-reply",
    expect: true,
    history: [
      "はると: 今日の試合、延長までいったね",
      `${BOT_NAME}: バスケットボールの延長戦は 1 回 10 分です。`,
    ],
    current: `なぎさ: ${BOT_NAME}、それ NBA だと 5 分じゃない？ どっちが正しい？`,
  },

  // A request by name with no earlier bot reply.
  {
    id: "t-r-boardgame-by-name",
    expect: true,
    history: ["はると: 正月に実家でボドゲやりたい", "ゆうき: 親もできるやつがいいね"],
    current: `はると: ${BOT_NAME}、3 人で 30 分くらいで終わる初心者向けのボードゲームある？`,
    required: true,
  },

  // Attachments: a document someone needs read vs photos shared for the others to look at.
  {
    id: "t-r-contract-pdf",
    expect: true,
    history: ["りこ: スマホのプラン変えたい", "なぎさ: 解約金ないやつ？"],
    current: "りこ: この契約書、今解約したら違約金かかるか読める人いる？",
    attachments: [{ kind: "pdf", filename: "contract.pdf" }],
  },
  {
    id: "t-s-trip-photo-share",
    expect: false,
    history: ["なぎさ: 週末、日光行ってきた", "りこ: 寒かったでしょ"],
    current: "なぎさ: 華厳の滝ほぼ凍ってた",
    attachments: [{ kind: "image", filename: "kegon.jpg" }],
  },
];
