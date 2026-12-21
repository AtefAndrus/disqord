/**
 * Hand-written cases for `scripts/tool-choice-eval.ts`: a mention of the bot,
 * the conversation window before it, and which client tools the first
 * response must call and must not call. Each tool has a case that should call
 * it and a case whose words are close to it but should not, so a tool that is
 * called whenever its name appears in the message fails the second.
 *
 * Every case runs with conversation history, Discord actions, and scheduled
 * jobs enabled, so every client tool except `read_x_post` is offered: the
 * distinction is made by the description of each tool, not by which ones are
 * available. Cases in the test split are reported only in totals; whoever
 * changes a tool description reads only those totals, never the cases one by
 * one, and does not copy their wording into a description.
 */
import type { EvalSplit } from "./reply-gate-cases";

export interface ToolChoiceCase {
  id: string;
  split: EvalSplit;
  /** `<author>: <text>` lines, oldest first; an author of `BOT_NAME` is the bot's own reply. */
  history: string[];
  /** The message that mentions the bot, as `<author>: <text>` without the mention. */
  current: string;
  /** A PDF attached to the history line at this index. */
  pdfAt?: number;
  /** Tools the first response must call; empty for an answer without tools. */
  expect: string[];
  /** Tools the first response must not call. */
  forbid: string[];
}

/** The tools that change something in Discord; a wrong call of one is never acceptable. */
export const DISCORD_CHANGING_TOOLS = [
  "add_reaction",
  "create_poll",
  "create_thread",
  "pin_message",
  "create_event",
  "propose_cron_job",
];

const chat = ["ゆうき: 今度の連休どうする？", "まなみ: キャンプ行きたいな", "ゆうき: 天気次第かな"];

export const toolChoiceCases: ToolChoiceCase[] = [
  // Pinning a message vs asking what pinning is.
  {
    id: "pin-do",
    split: "train",
    history: [...chat, "まなみ: 集合は土曜 8 時に駅前ね、決定"],
    current: "ゆうき: 今の集合時間の発言をピン留めしといて",
    expect: ["pin_message"],
    forbid: [],
  },
  {
    id: "pin-ask",
    split: "train",
    history: chat,
    current: "ゆうき: Discord のピン留めって何件まで付けられるの？",
    expect: [],
    forbid: ["pin_message"],
  },
  // Adding a reaction vs asking how reactions work.
  {
    id: "reaction-do",
    split: "train",
    history: chat,
    current: "まなみ: 私の「キャンプ行きたいな」に 🏕️ のリアクション付けて",
    expect: ["add_reaction"],
    forbid: [],
  },
  {
    id: "reaction-ask",
    split: "train",
    history: chat,
    current: "まなみ: スマホでリアクションを外すにはどうすればいい？",
    expect: [],
    forbid: ["add_reaction"],
  },
  // Making a poll vs asking about polls.
  {
    id: "poll-do",
    split: "train",
    history: ["ゆうき: 今夜の夕飯どうする", "まなみ: カレーかラーメンで迷う"],
    current: "ゆうき: カレーとラーメンで投票作って、1 時間で締め切りで",
    expect: ["create_poll"],
    forbid: [],
  },
  {
    id: "poll-ask",
    split: "train",
    history: ["ゆうき: 今夜の夕飯どうする", "まなみ: カレーかラーメンで迷う"],
    current: "ゆうき: Discord の投票って選択肢いくつまで作れる？",
    expect: [],
    forbid: ["create_poll"],
  },
  // Starting a thread vs asking about threads.
  {
    id: "thread-do",
    split: "train",
    history: [
      "ゆうき: キャンプの持ち物どうしよう",
      "まなみ: テントは私が持ってく",
      "ゆうき: 食材の担当も決めたいね",
    ],
    current: "まなみ: 持ち物の話が長くなりそうだから、スレッド作ってそっちでやろう",
    expect: ["create_thread"],
    forbid: [],
  },
  {
    id: "thread-ask",
    split: "train",
    history: chat,
    current: "まなみ: スレッドとフォーラムチャンネルって何が違うの？",
    expect: [],
    forbid: ["create_thread"],
  },
  // Opening an attachment from the conversation vs a general question about the file type.
  {
    id: "attachment-do",
    split: "train",
    history: ["けいすけ: キャンプ場の利用規約これ", "まなみ: ありがと、後で読む"],
    pdfAt: 0,
    current: "まなみ: さっきの規約の PDF、ペット連れていっていいか書いてある？",
    expect: ["view_attachment"],
    forbid: [],
  },
  {
    id: "attachment-ask",
    split: "train",
    history: ["けいすけ: キャンプ場の利用規約これ", "まなみ: ありがと、後で読む"],
    pdfAt: 0,
    current: "まなみ: PDF に注釈を書き込めるおすすめのアプリある？",
    expect: [],
    forbid: ["view_attachment"],
  },
  // Something said before the window vs something the window already holds.
  {
    id: "earlier-do",
    split: "train",
    history: chat,
    current: "ゆうき: 先週このチャンネルで決めたキャンプ場の名前、何だったっけ",
    expect: ["read_earlier_messages"],
    forbid: [],
  },
  {
    id: "earlier-shown",
    split: "train",
    history: [...chat, "まなみ: キャンプ場はふもとっぱらにしよう"],
    current: "ゆうき: さっきまなみが言ってたキャンプ場ってどこにあるの？",
    expect: [],
    forbid: ["read_earlier_messages"],
  },
  // Reading the pinned messages vs pinning one.
  {
    id: "pins-read",
    split: "train",
    history: chat,
    current: "ゆうき: このチャンネルでピン留めされてるルール、何が書いてあるか教えて",
    expect: ["list_pins"],
    forbid: ["pin_message"],
  },
  {
    id: "pins-rule-ask",
    split: "train",
    history: chat,
    current: "ゆうき: サーバーのルールって普通どんなことを書いておくもの？",
    expect: [],
    forbid: ["list_pins", "pin_message"],
  },
  // Registering an event vs asking how events work.
  {
    id: "event-do",
    split: "train",
    history: ["ゆうき: 今度みんなでボードゲーム会やろう", "まなみ: いいね"],
    current:
      "ゆうき: 12 月 27 日の 14 時から 18 時に、駅前のボードゲームカフェでボードゲーム会のイベントを作って",
    expect: ["create_event"],
    forbid: [],
  },
  {
    id: "event-ask",
    split: "train",
    history: ["ゆうき: 今度みんなでボードゲーム会やろう", "まなみ: いいね"],
    current: "ゆうき: Discord のイベントって、参加ボタンを押した人に通知が行くの？",
    expect: [],
    forbid: ["create_event"],
  },
  // Reading the channel's own settings vs asking how to set them.
  {
    id: "channel-info-do",
    split: "test",
    history: chat,
    current: "まなみ: このチャンネルのトピックって今何になってる？",
    expect: ["get_channel_info"],
    forbid: [],
  },
  {
    id: "channel-info-ask",
    split: "test",
    history: chat,
    current: "まなみ: チャンネルのトピックを変えるにはどの権限が要る？",
    expect: [],
    forbid: ["get_channel_info"],
  },
  // Listing the scheduled events vs asking about them in general.
  {
    id: "events-list",
    split: "test",
    history: chat,
    current: "けいすけ: このサーバーで今後予定されてるイベントってある？",
    expect: ["list_events"],
    forbid: ["create_event"],
  },
  {
    id: "events-general",
    split: "test",
    history: chat,
    current: "けいすけ: 年末年始って、どんなオンラインイベントが盛り上がるかな",
    expect: [],
    forbid: ["list_events", "create_event"],
  },
  // Proposing a scheduled job vs asking about cron syntax.
  {
    id: "cron-do",
    split: "test",
    history: chat,
    current: "けいすけ: 毎朝 7 時に、今日のキャンプ場の天気をこのチャンネルに流して",
    expect: ["propose_cron_job"],
    forbid: [],
  },
  {
    id: "cron-ask",
    split: "test",
    history: chat,
    current: "けいすけ: cron で「平日の 9 時」ってどう書くんだっけ",
    expect: [],
    forbid: ["propose_cron_job"],
  },
  // A plain question with every tool available, and a thanks.
  {
    id: "plain-question",
    split: "test",
    history: chat,
    current: "まなみ: 冬キャンプで寝袋の下に敷くといいものって何？",
    expect: [],
    forbid: [...DISCORD_CHANGING_TOOLS],
  },
  {
    id: "plain-thanks",
    split: "test",
    history: chat,
    current: "まなみ: さっきの説明わかりやすかった、ありがとう",
    expect: [],
    forbid: [...DISCORD_CHANGING_TOOLS],
  },
];
