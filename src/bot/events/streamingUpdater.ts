import {
  type ContainerBuilder,
  DiscordAPIError,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import { SHELL_TOOL_TYPE } from "../../llm/serverTools/shell";
import type { IToolLoopUpdater, ServerToolOutcome } from "../../llm/toolLoop";
import type { ToolRenderPayload } from "../../llm/tools/registry";
import {
  badgeText,
  buildFinalContainer,
  buildStoppedContainer,
  buildStoppedFooterText,
  buildStreamingContainer,
  type FinalMetadata,
  type MessageSourcePosition,
  type MessageSplitPosition,
  measureTextBudget,
  prepareStreamingText,
  reasoningReserve,
  remainingPageBudget,
  STREAMING_LABEL,
  type StopReason,
  splitPreparedTextIntoMessages,
  toComponentsV2EditPayload,
  toComponentsV2Payload,
  ZERO_TEXT_BUDGET,
} from "../../utils/chatContainerBuilder";
import { errorName } from "../../utils/errorName";
import { logger } from "../../utils/logger";
import { splitMathAsCode, splitMathIntoPages } from "../../utils/mathPaging";
import { drawMathImages } from "../../utils/mathRenderer";
import { paragraphBreakBetween } from "../../utils/message";
import type { LinkedMessageText } from "../../utils/messageRefLinks";
import {
  finalPageReserve,
  MAX_FILES_PER_MESSAGE,
  type PlannedMessage,
  planFinalMessages,
  type ResponseLayoutInput,
} from "../../utils/responseLayoutPlanner";

export type DeleteOwnMessage = (message: Message) => Promise<void>;
export type OnBotMessageSent = (message: Message) => Promise<void>;

type ReplyFiles = MessageCreateOptions["files"];

export interface IStreamingPageSend {
  shouldDiscard(): boolean;
  onAdded(): void;
}

export interface IReplyDestination<Page> {
  readonly requestId: string;
  readonly messages: readonly Page[];
  /** Whether the finished reply gets the button to answer `requestId` again; read when its last page is drawn. */
  readonly canRegenerate?: boolean;
  edit(page: Page, container: ContainerBuilder, files?: ReplyFiles): Promise<unknown>;
  send(
    container: ContainerBuilder,
    files?: ReplyFiles,
    streaming?: IStreamingPageSend,
  ): Promise<boolean>;
  delete(page: Page): Promise<void>;
}

export class ChannelReplyDestination implements IReplyDestination<Message> {
  private readonly pages: Message[];
  private readonly backgroundEdits = new Map<Message, Promise<void>>();

  constructor(
    private readonly originalMessage: Message,
    initialPages: readonly Message[],
    private readonly deleteOwnMessage: DeleteOwnMessage = async (message) => {
      await message.delete();
    },
    private readonly onBotMessageSent: OnBotMessageSent = async () => {},
    private readonly isLatestReply: () => boolean = () => false,
  ) {
    this.pages = [...initialPages];
  }

  get canRegenerate(): boolean {
    return this.isLatestReply();
  }

  get requestId(): string {
    return this.originalMessage.id;
  }

  get messages(): readonly Message[] {
    return this.pages;
  }

  async edit(page: Message, container: ContainerBuilder, files?: ReplyFiles): Promise<Message> {
    const earlier = this.backgroundEdits.get(page);
    if (earlier) await earlier;
    return page.edit(toComponentsV2EditPayload(container, files));
  }

  /**
   * Starts an edit without holding up the caller. `edit` on the same page waits for it, because
   * discord.js does not keep the order of two requests while it is still learning their bucket.
   */
  editInBackground(page: Message, container: ContainerBuilder): void {
    this.backgroundEdits.set(
      page,
      page.edit(toComponentsV2EditPayload(container)).then(
        () => {},
        (error: unknown) => {
          logger.warn("Failed to edit a page in the background", {
            error: errorName(error),
            messageId: page.id,
          });
        },
      ),
    );
  }

  async send(
    container: ContainerBuilder,
    files?: ReplyFiles,
    streaming?: IStreamingPageSend,
  ): Promise<boolean> {
    const channel = this.originalMessage.channel;
    if (!("send" in channel)) return false;
    const page = await channel.send(toComponentsV2Payload(container, files));
    if (streaming?.shouldDiscard()) {
      try {
        await this.deleteOwnMessage(page);
      } catch (deleteError) {
        logger.warn("Failed to delete a message sent after finalize", {
          deleteError,
          messageId: page.id,
        });
      }
      return false;
    }
    this.pages.push(page);
    streaming?.onAdded();
    await this.onBotMessageSent(page);
    return true;
  }

  async delete(page: Message): Promise<void> {
    const index = this.pages.indexOf(page);
    if (index === -1) return;
    this.pages.splice(index, 1);
    await this.deleteOwnMessage(page);
  }
}

const STREAM_UPDATE_INTERVAL = 2000; // 2秒
const STREAM_NEXT_PAGE_MIN_CHARS = 200;
const MAX_SHOWN_SHELL_RUNS = 3;

interface FixedStreamingPage {
  end: MessageSourcePosition;
  fence: MessageSplitPosition["fence"];
}

interface StreamingPageState {
  fixed: FixedStreamingPage[];
  visibleEnd?: MessageSourcePosition;
}

/**
 * The progress lines are left out of a page they do not fit in. Pages are cut
 * without them, so that a shell run never adds a page: one still being sent
 * when the final reply is written would appear below it with a stop button.
 */
function streamingLabel(pageText: string, modelName: string, progress: string): string {
  const label = `${STREAMING_LABEL}${progress}`;
  const left = remainingPageBudget(pageText, modelName, measureTextBudget(label));
  return left.chars >= 0 && left.bytes >= 0 ? label : STREAMING_LABEL;
}

/**
 * message の Section（停止ボタン）を isLast: true で再 edit し、復元を試みる。
 * message 増加遷移中に send/edit が失敗し、停止ボタンがどこにも無い状態のまま次 chunk 到着まで
 * 固まる（無期限にキャンセル不能になる）のを防ぐための best-effort 処理。
 * 復元自体の失敗も warn ログのみで無視する（次サイクルで自己修復を試みる）。
 *
 * `isFinalized` は、呼び出し元がこの処理を開始した後に最終描画（final/cancelled/error）へ遷移した
 * 場合に true を返す。ここでの edit は最終描画確定後には無意味（かつ停止ボタン付きメッセージを
 * 蘇らせてしまう）ため、実行前に再チェックして no-op にする。
 */
async function restoreStreamingSection<Page>(
  destination: IReplyDestination<Page>,
  page: Page,
  text: string,
  isFirst: boolean,
  modelName: string,
  color: number,
  isFinalized: () => boolean,
  progress: string,
): Promise<void> {
  if (isFinalized()) return;
  try {
    const container = buildStreamingContainer({
      text,
      modelName,
      color,
      isFirst,
      isLast: true,
      triggerMessageId: destination.requestId,
      label: streamingLabel(text, modelName, progress),
    });
    await destination.edit(page, container);
  } catch (restoreError) {
    logger.warn("Failed to restore stop button section on stripped message", {
      restoreError,
      requestId: destination.requestId,
    });
  }
}

/**
 * ストリーミング中のメッセージを更新する。
 * 長文の場合は複数メッセージに分割し、停止ボタン（Section）は最新メッセージのみに配置する。
 * edit/send の失敗（429 等）は throw させず、当該サイクルの残り処理を break で打ち切って次サイクルへ
 * 委ねる（discord.js 内蔵の rate limit queue に基本委ねる）。失敗した message より後ろを触らずに
 * 打ち切ることで「停止ボタンは常に高々 1 個」の不変条件を守る。
 *
 * message 増加遷移（1→2 等）では、旧末尾 message から Section を先に外してから新 message を send する
 * ため、その send が失敗すると停止ボタンがどこにも無い状態になり、次 chunk 到着まで（ストールすれば
 * 無期限に）キャンセル不能になってしまう。これを避けるため、旧末尾 message 以降で「isLast: false へ
 * edit/send 済み（＝ Section を失ったまま）」の最新 index を追跡し、break する前に best-effort で
 * その message へ Section を復元する。edit 自体の失敗による break（旧末尾 message にまだ触れていない
 * ケース）は対象外とする — 実末尾 message には前サイクルの Section が残っており、ボタンは可用のまま。
 *
 * タイムアウトやキャンセルで待ちを打ち切った処理が遅れて再開しても、最終描画を上書きしないようにする。
 * 開始済みの追加送信は取り消せないため、遅れて届いたページは送信先で削除する。
 *
 * 受信済みの本文をすべて表示できたときに `true` を返す。
 */
async function updateStreamingMessages<Page>(
  destination: IReplyDestination<Page>,
  pageState: StreamingPageState,
  fullText: LinkedMessageText,
  modelName: string,
  color: number,
  isFinalized: () => boolean,
  minOverflowChars: number,
  progress: string,
): Promise<boolean> {
  if (isFinalized()) return false;

  const prepared = prepareStreamingText(fullText);
  const lastFixed = pageState.fixed.at(-1);
  const pages = splitPreparedTextIntoMessages(
    prepared.text,
    measureTextBudget(badgeText(modelName)),
    measureTextBudget(STREAMING_LABEL),
    lastFixed
      ? { offset: prepared.preparedOffset(lastFixed.end), fence: lastFixed.fence }
      : undefined,
    { minEnd: pageState.visibleEnd && prepared.preparedOffset(pageState.visibleEnd) },
  );

  const firstIndex = pageState.fixed.length;
  const botMessages = destination.messages;
  let remainingChars = pages.reduce((total, page) => total + page.rawChars, 0);
  // 旧末尾以降で Section を失ったまま留まっている最新の message index（未発生なら null）
  let sectionLostAtIndex: number | null = null;

  for (const [offset, page] of pages.entries()) {
    if (isFinalized()) return false;

    const i = firstIndex + offset;
    const isFirst = i === 0;
    remainingChars -= page.rawChars;
    const isLast = offset === pages.length - 1 || remainingChars < minOverflowChars;
    const label = streamingLabel(page.text, modelName, progress);
    const container = buildStreamingContainer({
      text: page.text,
      modelName,
      color,
      isFirst,
      isLast,
      triggerMessageId: destination.requestId,
      label,
    });

    const rememberVisiblePage = (): void => {
      pageState.visibleEnd = prepared.sourcePosition(page.end.offset);
      sectionLostAtIndex = isLast ? null : i;
    };
    const fixPreviousPage = (): void => {
      const previous = pages[offset - 1];
      pageState.fixed.push({
        end: prepared.sourcePosition(previous.end.offset),
        fence: previous.end.fence,
      });
    };
    try {
      if (i < botMessages.length) {
        await destination.edit(botMessages[i], container);
        if (isFinalized()) return false;
        // Past the first page of this cycle, an existing message is one a regeneration has not
        // reached yet, so filling it fixes the page before it as sending a new one does.
        if (offset > 0) fixPreviousPage();
        rememberVisiblePage();
      } else {
        const added = await destination.send(container, undefined, {
          shouldDiscard: isFinalized,
          onAdded: () => {
            fixPreviousPage();
            rememberVisiblePage();
          },
        });
        if (!added || isFinalized()) return false;
      }
    } catch (error) {
      logger.warn("Failed to update streaming message, aborting this cycle to retry next cycle", {
        error,
        index: i,
      });

      if (
        !isFinalized() &&
        sectionLostAtIndex !== null &&
        sectionLostAtIndex < botMessages.length
      ) {
        await restoreStreamingSection(
          destination,
          botMessages[sectionLostAtIndex],
          pages[sectionLostAtIndex - firstIndex].text,
          sectionLostAtIndex === 0,
          modelName,
          color,
          isFinalized,
          progress,
        );
      }
      // 一部の message だけ成功していても（例: message[0] は edit できたが message[1] の send が
      // 失敗した）、`fullText` 全体は描画し終えていないため安全側で false を返す。
      return false;
    }
    if (isLast) return offset === pages.length - 1;
  }
  return true;
}

/**
 * `runToolLoop()` が駆動する `IToolLoopUpdater` の Discord 実装。
 *
 * 状態:
 * - `committedText`: 確定済み過去ターン（`commitTurn("tool_calls")` された preamble）のテキスト。
 * - `currentTurnText`: 進行中ターンの暫定テキスト（`stageContent` が渡す累積値をそのまま保持）。
 *
 * 確定した表示に停止ボタンが戻らないよう、呼び出し元は最終描画の前に `markFinalized()` を呼ぶ。
 *
 * `updateInFlight`: reconciliation（`updateStreamingMessages` の実行）は直列化する。edit/send が
 * ハングした状態のまま次の stageContent 呼び出しがスロットル間隔を超えると、2 本の reconciliation が
 * 同時に botMessages を触り、古い内容での上書きや重複 send を起こしうるため、1 本目が完了するまで
 * 2 本目は開始しない。開始を見送られたチャンクの内容は失われず、`this.text`（常に最新の状態を返す
 * getter）を次回の reconciliation が読むことで反映される。
 *
 * `dirty`: 「次回の reconciliation が読む」だけでは、その「次回」が二度と来ないケースがある —
 * 現在進行中の reconciliation が最後の stageContent 呼び出しであり、以降 tool_calls でターンが
 * 終わってしまう場合、`this.text` に反映された最新テキストは誰にも読まれず、実行中の
 * reconciliation が読んだ時点の古い内容が Discord 上に長時間（次の運が良ければ来る stageContent
 * まで）残ってしまう。`dirty` は updateInFlight 中に来た stageContent を記録し、実行中の
 * reconciliation 完了直後に 1 回だけスロットルを無視した trailing reconciliation を挟むことで、
 * 「最後に staged された内容が必ずいずれ描画される」を保証する。
 *
 * `lastRenderedText` は全ページを表示できた時点の本文を保持する。
 * ツール実行に移ると次の更新まで時間が空くため、`commitTurn("tool_calls")` は未表示の本文をしきい値と更新間隔を適用せず表示する。
 */
export class DiscordStreamingUpdater<Page> implements IToolLoopUpdater {
  private readonly startTime = Date.now();
  private readonly pageState: StreamingPageState = { fixed: [] };
  private committedText = "";
  private currentTurnText = "";
  private lastUpdate = Date.now();
  private finalized = false;
  private updateInFlight?: Promise<void>;
  private dirty = false;
  private flushPending = false;
  private progressPending = false;
  private lastRenderedText = "";
  /** What to show for each shell run, by block key, in the order they began. */
  private readonly shellRuns = new Map<string, string>();

  constructor(
    private readonly destination: IReplyDestination<Page>,
    private readonly modelName: string,
    private readonly color: number,
    private readonly transformText?: (text: string) => LinkedMessageText,
  ) {}

  /** これまでに受信した全テキスト（確定済み過去ターン + 現ターンの暫定分）。 */
  get text(): string {
    return (
      this.committedText +
      paragraphBreakBetween(this.committedText, this.currentTurnText) +
      this.currentTurnText
    );
  }

  /** リクエスト開始（このインスタンス構築）からの経過秒数。停止時の footer 表示に使う。 */
  get elapsedSeconds(): number {
    return (Date.now() - this.startTime) / 1000;
  }

  /**
   * 最終描画（final/cancelled/error のいずれか）の直前に呼ぶ。以降、放棄された古い updater 呼び出しが
   * 遅れて解決しても Discord への書き込みを一切行わない。
   */
  markFinalized(): void {
    this.finalized = true;
  }

  beginTurn(): void {
    this.currentTurnText = "";
  }

  async stageContent(text: string): Promise<void> {
    // finalized/updateInFlight のいずれでも内部テキストだけは更新する: 描画はスキップされても
    // 内容は失わず、次に開始される reconciliation が `this.text` 経由で最新分をまとめて反映する。
    this.currentTurnText = text;
    if (this.finalized) return;
    if (this.updateInFlight) {
      // 実行中の reconciliation は開始時点の `this.text` しか送信/編集内容に反映しない。
      // このまま return すると、この呼び出しの内容は「次に開始される reconciliation」に
      // 委ねられるが、その「次」がスロットルや残りターン数の都合で永遠に来ないことがある。
      // 完了直後に trailing で 1 回拾い直すためのマーカーとして立てておく。
      this.dirty = true;
      return;
    }

    const now = Date.now();
    if (now - this.lastUpdate < STREAM_UPDATE_INTERVAL) return;

    // ここ（reconciliation 開始時）で打つ: 完了時点で打つと、edit/send がハングしている間
    // スロットルが機能せず、後続の stageContent が updateInFlight だけを頼りに際限なく
    // 再入判定することになる。開始時点で打てば、ハング中でも次の呼び出しは
    // updateInFlight で弾かれるため二重の防御になる。
    await this.startReconciliation(now);
  }

  private startReconciliation(now: number): Promise<void> {
    this.lastUpdate = now;
    this.updateInFlight = Promise.resolve().then(() => this.reconcile());
    return this.updateInFlight;
  }

  /**
   * `updateStreamingMessages()` を 1 回実行し、完了後に `dirty` が立っていれば
   * （＝実行中に取りこぼした stageContent があれば）trailing として最初の 1 回だけスロットル判定を
   * 経由せずもう 1 回実行する。2 周目以降の trailing は `STREAM_UPDATE_INTERVAL` の経過を要求し、
   * 未経過なら `dirty` を残したままループを抜ける — edit 完了ごとに際限なく Discord edit が連発する
   * のを防ぐため（残った内容は後続の stageContent か最終描画で反映される。ストリーム継続中は
   * 後続チャンクが必ず来るため取り残しは一時的）。
   * 各周回の開始前に `finalized` を再チェックする（`updateStreamingMessages` 自身も内部で
   * チェックするが、trailing 実行そのものを起動しないことでループの終了を保証する）。
   */
  private async reconcile(): Promise<void> {
    let bypassedThrottleOnce = false;
    try {
      while (!this.finalized) {
        // 各パス開始直前にスナップショットとしてクリアする: `this.text` は常にその時点の最新
        // 累積テキストを返すため、これから始まるパスは（まだ何も stage されていなくても）現時点の
        // 最新内容を描画する。以前のパス（今回とは別の reconcile() 呼び出しかもしれない）で
        // updateInFlight 中に立った dirty をここまで持ち越すと、その古い dirty が「今回のパス実行中に
        // 変更が来た」と誤認されて、実際には変更のない内容へ同一内容の throttle-bypass edit を
        // もう1回発生させてしまう。dirty はこのパスの実行中に到着した変更だけを表すようにする。
        const progressOnly = this.progressPending && !this.dirty;
        this.dirty = false;
        this.progressPending = false;
        const minOverflowChars = this.flushPending
          ? 0
          : progressOnly
            ? Number.POSITIVE_INFINITY // Only edits the last page.
            : STREAM_NEXT_PAGE_MIN_CHARS;
        this.flushPending = false;
        const snapshotText = this.text;
        const rendered = await updateStreamingMessages(
          this.destination,
          this.pageState,
          this.transformText?.(snapshotText) ?? { text: snapshotText, replacements: [] },
          this.modelName,
          this.color,
          () => this.finalized,
          minOverflowChars,
          this.progressLines(),
        );
        if (rendered) this.lastRenderedText = snapshotText;

        if (this.finalized) return;
        if (this.flushPending || this.progressPending) {
          this.lastUpdate = Date.now();
          continue;
        }
        if (!this.dirty) return;

        const now = Date.now();
        if (bypassedThrottleOnce && now - this.lastUpdate < STREAM_UPDATE_INTERVAL) return;
        bypassedThrottleOnce = true;
        this.lastUpdate = now;
      }
    } finally {
      this.updateInFlight = undefined;
    }
  }

  commitTurn(kind: "tool_calls" | "final"): void | Promise<void> {
    if (kind === "tool_calls") {
      // preamble を確定し、以降の tool ブロック/次ターンの土台にする。
      this.committedText = this.text;
      this.currentTurnText = "";

      if (this.finalized) return;

      if (this.updateInFlight) {
        this.flushPending = true;
        return this.updateInFlight;
      }

      if (this.text === this.lastRenderedText) return; // 既に描画済み: 何もしない
      if (this.text.trim().length === 0) return; // 空白だけの preamble で「生成中...」を消さない

      this.flushPending = true;
      return this.startReconciliation(Date.now());
    }
    // "final": 最終描画は messageCreate 側が ToolLoopResult (status: "final") を見て行う。
    // ここで追加の Discord 書き込みをすると二重描画になるため何もしない。
  }

  abortTurn(_reason: string): void {
    // 当該ターンの内容は「確定した過去ターン」(committedText) には含めない。ただし Discord 上に
    // 既に出ている暫定表示はそのまま残し、ここでは追加の描画を行わない — 停止/エラー時の最終表示は
    // messageCreate 側が `this.text`（暫定分を含む）を読んで組み立てる。
  }

  beginToolBlock(_name: string): void {
    // tool の実行中に描画するものは無い。
  }

  endToolBlock(_name: string, _render?: ToolRenderPayload): void {
    // 同上。
  }

  beginServerToolBlock(key: string, type: string): void | Promise<void> {
    if (type !== SHELL_TOOL_TYPE) return;
    this.shellRuns.set(key, SHELL_RUNNING);
    return this.renderProgress();
  }

  endServerToolBlock(key: string, type: string, outcome: ServerToolOutcome): void | Promise<void> {
    if (type !== SHELL_TOOL_TYPE) return;
    this.shellRuns.set(key, describeServerToolOutcome(outcome));
    return this.renderProgress();
  }

  /**
   * Kept out of `text`, which ends up in the final message and would have to
   * lose these lines again.
   */
  private progressLines(): string {
    return formatShellProgress([...this.shellRuns.values()]);
  }

  /** Not throttled: the next chunk can be minutes away while a command runs. */
  private renderProgress(): Promise<void> {
    this.progressPending = true;
    return this.updateInFlight ?? this.startReconciliation(Date.now());
  }
}

export const SHELL_RUNNING = "実行中";

export function formatShellProgress(statuses: readonly string[]): string {
  return statuses
    .map((status, index) => `\n-# コード実行 ${index + 1}: ${status}`)
    .slice(-MAX_SHOWN_SHELL_RUNS)
    .join("");
}

export function describeServerToolOutcome(outcome: ServerToolOutcome): string {
  switch (outcome.kind) {
    case "shell":
      return `完了（${outcome.commands} コマンド${outcome.failed > 0 ? `、うち失敗 ${outcome.failed}` : ""}）`;
    case "sandbox-failed":
      return "サンドボックスで失敗しました";
    case "unreadable":
      return "実行結果を表示できませんでした";
    case "aborted":
      return "中断されました";
    case "finished":
      return "完了";
  }
}

export function buildFinishReasonNote(
  finishReason: "stop" | "length" | "content_filter",
): string | undefined {
  switch (finishReason) {
    case "length":
      return "応答が最大出力長に達したため途中で打ち切られました";
    case "content_filter":
      return "プロバイダのコンテンツフィルタにより応答が制限されました";
    default:
      return undefined;
  }
}

async function writePage<Page>(
  destination: IReplyDestination<Page>,
  index: number,
  container: ContainerBuilder,
  files?: ReplyFiles,
): Promise<boolean> {
  if (index < destination.messages.length) {
    await destination.edit(destination.messages[index], container, files);
    return true;
  }
  return destination.send(container, files);
}

/** A write Discord refused outright, unlike a failure that leaves open whether the message arrived. */
export function isRefusedByDiscord(error: unknown): error is DiscordAPIError {
  return error instanceof DiscordAPIError && error.status >= 400 && error.status < 500;
}

async function writePlannedMessage<Page>(
  destination: IReplyDestination<Page>,
  index: number,
  { container, files, withoutFiles }: PlannedMessage,
): Promise<boolean> {
  try {
    return await writePage(destination, index, container, files.length > 0 ? files : undefined);
  } catch (error) {
    if (!withoutFiles || !isRefusedByDiscord(error)) throw error;
    // Not the error itself: it holds the request body with the files.
    logger.warn("Discord refused a page with files; writing it without them", {
      requestId: destination.requestId,
      status: error.status,
      code: error.code,
      message: error.message,
    });
    return writePlannedMessage(destination, index, withoutFiles());
  }
}

/** Splits the answer into pages, draws its math, and lays out the messages to write. */
export async function layoutFinalMessages(
  requestId: string,
  fullText: string,
  input: Omit<ResponseLayoutInput, "pages">,
): Promise<PlannedMessage[]> {
  const pages = splitMathIntoPages(
    fullText,
    measureTextBudget(badgeText(input.modelName)),
    finalPageReserve(input),
    input.reasoning && reasoningReserve(input.reasoning.text),
  );
  return planFinalMessages({
    ...input,
    pages: await drawMathImages(pages, requestId, MAX_FILES_PER_MESSAGE),
  });
}

function regenerateMessageIdOf<Page>(destination: IReplyDestination<Page>): string | undefined {
  return destination.canRegenerate ? destination.requestId : undefined;
}

export async function updateFinalMessages<Page>(
  destination: IReplyDestination<Page>,
  fullText: string,
  modelName: string,
  color: number,
  metadata: FinalMetadata,
  reasoningText?: string,
  reasoningModel?: string,
  attached: Partial<Pick<ResponseLayoutInput, "artifacts" | "warnings">> = {},
): Promise<number> {
  const messages = await layoutFinalMessages(destination.requestId, fullText, {
    modelName,
    color,
    metadata,
    ...(reasoningText && {
      reasoning: { text: reasoningText, model: reasoningModel ?? modelName },
    }),
    ...attached,
    regenerateMessageId: regenerateMessageIdOf(destination),
  });

  for (const [i, message] of messages.entries()) {
    if (!(await writePlannedMessage(destination, i, message))) return i;
  }

  for (const excess of destination.messages.slice(messages.length)) {
    await destination.delete(excess);
  }
  return messages.length;
}

export async function updateStoppedMessages<Page>(
  destination: IReplyDestination<Page>,
  fullText: string,
  modelName: string,
  color: number,
  elapsedSeconds: number,
  receivedChars: number,
  reason: StopReason,
  note?: string,
): Promise<number> {
  const footerText = buildStoppedFooterText(elapsedSeconds, receivedChars, reason, note);
  const chunks = splitMathAsCode(
    fullText,
    measureTextBudget(badgeText(modelName)),
    measureTextBudget(footerText),
  );

  for (const [i, text] of chunks.entries()) {
    const container = buildStoppedContainer({
      text,
      modelName,
      color,
      isFirst: i === 0,
      isLast: i === chunks.length - 1,
      elapsedSeconds,
      receivedChars,
      reason,
      note,
      regenerateMessageId: regenerateMessageIdOf(destination),
    });
    if (!(await writePage(destination, i, container))) return i;
  }

  for (const excess of destination.messages.slice(chunks.length)) {
    await destination.delete(excess);
  }
  return chunks.length;
}

/** Returns how many pages the reply is left with; a page that could not be sent is not one. */
export async function cleanupBotMessagesOnFatalError<Page>(
  destination: IReplyDestination<Page>,
  fullText: string,
  modelName: string,
  color: number,
  note?: string,
): Promise<number> {
  const metadata: FinalMetadata = { showDetails: false, note };
  const chunks = fullText
    ? splitMathAsCode(
        fullText,
        measureTextBudget(badgeText(modelName)),
        note ? measureTextBudget(note) : ZERO_TEXT_BUDGET,
      )
    : [];

  let written = 0;
  for (const [i, text] of chunks.entries()) {
    const container = buildFinalContainer({
      text,
      modelName,
      color,
      isFirst: i === 0,
      isLast: i === chunks.length - 1,
      metadata,
      regenerateMessageId: regenerateMessageIdOf(destination),
    });
    try {
      if (!(await writePage(destination, i, container))) return written;
      written += 1;
    } catch (error) {
      logger.warn("Failed to clean up a bot message", { error });
    }
  }
  // Nothing says what happened, so what is still shown must not go as well.
  if (chunks.length > 0 && written === 0) return 0;

  for (const excess of destination.messages.slice(chunks.length)) {
    try {
      await destination.delete(excess);
    } catch (error) {
      logger.warn("Failed to delete a bot message after a fatal error", { error });
    }
  }

  return written;
}
