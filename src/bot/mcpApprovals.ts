import { randomUUID } from "node:crypto";
import {
  type ButtonInteraction,
  type Message,
  type MessageCreateOptions,
  SnowflakeUtil,
} from "discord.js";
import type { IReplyResultRepository } from "../db/repositories/replyResult";
import { type IMcpConnection, type McpCallResult, McpClientError } from "../llm/mcpClient";
import type { McpGrant, McpService } from "../services/mcpService";
import type { McpContinuation, McpReplyStep } from "../services/mcpToolSession";
import { abortable } from "../utils/abortable";
import { toComponentsV2EditPayload, toComponentsV2Payload } from "../utils/chatContainerBuilder";
import { errorName } from "../utils/errorName";
import { logger } from "../utils/logger";
import {
  buildMcpApprovalCard,
  buildMcpNotice,
  buildMcpOutcome,
  describeMcpOutcome,
  describeMcpState,
  fitsInCard,
  MCP_CARD_GONE_MESSAGE,
  type McpCancelReason,
  type McpCard,
  type McpCardState,
  type McpNotRunReason,
  parseMcpApprovalId,
  toNotRunReason,
} from "./mcpApprovalCard";
import { deleteOwnMessages } from "./shellResultPublisher";

const EXPIRY_MS = 15 * 60 * 1000;
/** How long a press on a card that is over can still be told how it ended. */
const REMEMBER_MS = 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 60_000;

export interface McpProposal {
  /** The message whose author asked for the reply. */
  trigger: Message;
  grant: McpGrant;
  args: Record<string, unknown>;
  /** Aborts when the reply is stopped or the call of the tool takes too long. */
  signal: AbortSignal;
}

export type McpProposalOutcome =
  "awaiting_approval" | "arguments_too_long" | "cancelled" | "discord_failed";

export interface McpReplySaid extends Omit<McpContinuation, "steps"> {
  answer: string;
  /** The steps before the answer. */
  earlier: readonly McpReplyStep[];
}

export interface IMcpApprovals {
  /** Never rejects. */
  propose(proposal: McpProposal): Promise<McpProposalOutcome>;
  /**
   * Tells that a reply is over. With what it said, the reply goes on once each of its cards is
   * decided and one of them ran.
   */
  replyEnded(triggerId: string, said?: McpReplySaid): void;
  /** Cancels the cards of a reply that still wait, and does not go on with it. Never rejects. */
  cancel(triggerId: string, reason: McpCancelReason): Promise<void>;
  /** Never rejects. */
  press(interaction: ButtonInteraction): Promise<void>;
}

interface Approval {
  readonly id: string;
  readonly trigger: Message;
  readonly grant: McpGrant;
  readonly expiresAt: number;
  /** Gone once the card shows how it ended. */
  args?: Record<string, unknown>;
  /** Gone with `args`. */
  result?: McpCallResult;
  /** What the model is told, and undefined once nothing goes on after the card. */
  next?: {
    args: Record<string, unknown>;
    result?: McpCallResult;
    /** Set when the reply that asked for the call has ended. */
    said?: McpReplySaid;
  };
  /** Whether the card shows how it ended. */
  endShown: boolean;
  state: McpCardState;
  /** Whether the deletion of the trigger will find the card. */
  recorded: boolean;
  /** Unset until Discord tells which message the card is. */
  edit?: (payload: ReturnType<typeof toComponentsV2EditPayload>) => Promise<unknown>;
  /** The last change of the card, so that a slow one cannot replace a later one. */
  drawing: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
}

type McpWriteService = Pick<McpService, "check" | "checkStored" | "connect" | "compareWithCurrent">;

/** The writes that wait for the person who asked for them. In memory only: a restart forgets them. */
export class McpApprovals implements IMcpApprovals {
  private readonly approvals = new Map<string, Approval>();
  private readonly closing = new AbortController();

  constructor(
    private readonly service: McpWriteService,
    private readonly results: IReplyResultRepository,
    private readonly isDeleted: (triggerId: string) => boolean,
    /** What a shutdown waits for. A stopped reply does not wait for its card. */
    private readonly track: (work: Promise<unknown>) => void,
    /** Lets the model go on with the reply to `trigger`. */
    private readonly goOn: (trigger: Message, continuation: McpContinuation) => Promise<void>,
    private readonly expiryMs = EXPIRY_MS,
  ) {}

  propose(proposal: McpProposal): Promise<McpProposalOutcome> {
    const proposing = this.sendCard(proposal);
    this.track(proposing);
    return proposing;
  }

  private async sendCard({
    trigger,
    grant,
    args,
    signal,
  }: McpProposal): Promise<McpProposalOutcome> {
    const card: McpCard = {
      id: randomUUID(),
      grant,
      args,
      expiresAt: Date.now() + this.expiryMs,
    };
    if (!fitsInCard(card)) return "arguments_too_long";
    if (signal.aborted || this.closing.signal.aborted) return "cancelled";
    const approval: Approval = {
      ...card,
      trigger,
      next: { args },
      state: { kind: "waiting" },
      recorded: false,
      endShown: false,
      drawing: Promise.resolve(),
      timer: setTimeout(() => void this.cancelOne(approval, "expired"), this.expiryMs),
    };
    approval.timer.unref();
    // Before the card is sent, because it can be pressed before Discord answers.
    this.approvals.set(card.id, approval);

    let sent: Message;
    try {
      // discord.js sends a request again after a 5xx, which can follow a message that was created.
      sent = await trigger.reply({
        ...(toComponentsV2Payload(
          buildMcpApprovalCard(card, approval.state),
        ) as MessageCreateOptions),
        allowedMentions: { parse: [], repliedUser: false },
        nonce: SnowflakeUtil.generate().toString(),
        enforceNonce: true,
      });
    } catch (error) {
      logger.warn("Failed to send an MCP confirmation card", {
        messageId: trigger.id,
        error: errorName(error),
      });
      // The card can exist all the same, and then it can have been pressed.
      if (this.wasRun(approval)) return "awaiting_approval";
      this.drop(approval, "not_sent");
      return "discord_failed";
    }
    approval.edit ??= (payload) => sent.edit(payload);
    if (this.isDeleted(trigger.id)) {
      this.drop(approval, "deleted");
      await this.removeCard(approval, sent);
      return "cancelled";
    }
    if (!this.record(approval, sent.id) && !this.wasRun(approval)) {
      this.drop(approval, "not_sent");
      await this.removeCard(approval, sent);
      return "discord_failed";
    }
    if (signal.aborted) void this.cancelOne(approval, "too_late");
    if (approval.state.kind !== "cancelled") return "awaiting_approval";
    // Whoever cancelled it could not edit a card that was not there yet.
    await this.draw(approval);
    return "cancelled";
  }

  async cancel(triggerId: string, reason: McpCancelReason): Promise<void> {
    await Promise.all(
      this.cardsOf(triggerId).map((approval) => {
        approval.next = undefined;
        return this.cancelOne(approval, reason);
      }),
    );
  }

  replyEnded(triggerId: string, said?: McpReplySaid): void {
    for (const approval of this.cardsOf(triggerId)) {
      if (!approval.next || approval.next.said) continue;
      if (said) approval.next.said = said;
      else approval.next = undefined;
    }
    this.goOnIfDecided(triggerId);
  }

  /** Goes on once for all the cards of an answer, not once for each. */
  private goOnIfDecided(triggerId: string): void {
    const cards = this.cardsOf(triggerId).flatMap(({ next, ...approval }) =>
      next ? [{ ...approval, next }] : [],
    );
    const [first] = cards;
    const said = first?.next.said;
    if (!said) return;
    if (cards.some(({ state }) => state.kind === "waiting" || state.kind === "running")) return;
    this.endNext(triggerId);
    // Without a result, the card already says all there is.
    if (!cards.some(({ state }) => state.kind === "succeeded" || state.kind === "failed")) return;
    if (this.closing.signal.aborted || this.isDeleted(triggerId)) return;
    const calls = cards.map(({ grant, state, next: { args, result } }) => ({
      tool: `${grant.serverName}/${grant.tool.name}`,
      args,
      outcome: describeMcpOutcome(state),
      result,
    }));
    const { request, answeredTogether, answer, earlier } = said;
    const steps = [...earlier, { answer, calls }];
    this.track(
      this.goOn(first.trigger, { request, answeredTogether, steps }).catch((error: unknown) => {
        logger.error("Failed to go on after an MCP confirmation card", {
          messageId: triggerId,
          error: errorName(error),
        });
      }),
    );
  }

  private endNext(triggerId: string): void {
    for (const approval of this.cardsOf(triggerId)) approval.next = undefined;
  }

  private cardsOf(triggerId: string): Approval[] {
    return [...this.approvals.values()].filter(({ trigger }) => trigger.id === triggerId);
  }

  async press(interaction: ButtonInteraction): Promise<void> {
    try {
      await this.handlePress(interaction);
    } catch (error) {
      logger.warn("Failed to answer a press on an MCP confirmation card", {
        error: errorName(error),
      });
    }
    const pressed = this.approvals.get(parseMcpApprovalId(interaction.customId)?.id ?? "");
    if (pressed) this.goOnIfDecided(pressed.trigger.id);
  }

  /**
   * Refuses further writes, and marks those under way as unknown at once: the
   * process may not live to see their result.
   */
  close(): void {
    this.closing.abort();
    for (const approval of this.approvals.values())
      if (approval.state.kind === "running") void this.draw(approval);
  }

  private async handlePress(interaction: ButtonInteraction): Promise<void> {
    const tell = async (text: string): Promise<void> => {
      await interaction.reply(buildMcpNotice(text));
    };
    const parsed = parseMcpApprovalId(interaction.customId);
    const approval = parsed && this.approvals.get(parsed.id);
    if (!approval || approval.grant.guildId !== interaction.guildId)
      return tell(MCP_CARD_GONE_MESSAGE);
    if (approval.grant.userId !== interaction.user.id)
      return tell("このカードは、頼んだ本人だけが操作できます。");
    // A press shows which message the card is, also when sending it seemed to fail.
    this.record(approval, interaction.message.id);
    approval.edit ??= (payload) => interaction.message.edit(payload);
    // The timer can be late, for example when the host was suspended.
    if (Date.now() >= approval.expiresAt) await this.cancelOne(approval, "expired");
    if (approval.state.kind !== "waiting") {
      try {
        return await tell(describeMcpState(approval.state));
      } finally {
        // Its deletion did not know of a card whose sending seemed to fail.
        if (this.isDeleted(approval.trigger.id))
          await this.removeCard(approval, interaction.message);
      }
    }
    if (parsed.action === "stop") {
      const { edit } = approval;
      approval.edit = (payload) => interaction.update(payload).catch(() => edit(payload));
      return this.cancelOne(approval, "declined");
    }
    if (this.closing.signal.aborted)
      return tell("Bot が再起動するため、実行しませんでした。起動した後にもう一度頼んでください。");

    const { args, grant } = approval;
    if (!args) return tell(MCP_CARD_GONE_MESSAGE);
    // Without a wait before it, so that a second press finds it.
    this.setState(approval, { kind: "running" });
    const accepting = approval.drawing.then(() => interaction.update(this.render(approval, args)));
    approval.drawing = accepting.then(
      () => {},
      () => {},
    );
    try {
      await accepting;
    } catch (error) {
      logger.warn("Failed to accept a press on an MCP confirmation card", {
        messageId: approval.trigger.id,
        error: errorName(error),
      });
      this.setState(approval, { kind: "not_run", reason: "no_response" });
      return this.draw(approval);
    }
    approval.edit = (payload) => interaction.editReply(payload);
    const { state, result } = await this.run(grant, args, approval.trigger.id);
    approval.result = result;
    if (approval.next) approval.next.result = result;
    this.setState(approval, state);
    await this.draw(approval);
    // The card can be gone by now, and what was written still has to be told.
    if (!approval.endShown) await interaction.followUp(buildMcpOutcome(state, result));
  }

  private async run(
    grant: McpGrant,
    args: Record<string, unknown>,
    messageId: string,
  ): Promise<{ state: McpCardState; result?: McpCallResult }> {
    const notRun = (reason: McpNotRunReason): { state: McpCardState } => ({
      state: { kind: "not_run", reason },
    });
    let connection: IMcpConnection | undefined;
    let sent = false;
    const { signal } = this.closing;
    try {
      if (signal.aborted) return notRun("closing");
      const refusal = await abortable(this.service.check(grant), signal);
      if (refusal) return notRun(toNotRunReason(refusal));
      connection = await this.service.connect(grant, signal);
      const changed =
        this.service.compareWithCurrent(grant, connection.tools) ?? this.service.checkStored(grant);
      if (changed) return notRun(toNotRunReason(changed));
      if (signal.aborted) return notRun("closing");
      sent = true;
      const result = await connection.callTool(grant.tool, args, { timeoutMs: CALL_TIMEOUT_MS });
      return { state: { kind: result.isError ? "failed" : "succeeded" }, result };
    } catch (error) {
      const failure = error instanceof McpClientError ? error.failure : "failed";
      logger.warn("Writing to an MCP server failed", {
        messageId,
        serverId: grant.serverId,
        sent,
        failure,
        status: error instanceof McpClientError ? error.status : undefined,
      });
      // Whatever went wrong after the request went out, the server can have run the tool.
      if (sent) return { state: { kind: "unknown" } };
      return notRun(signal.aborted ? "closing" : toNotRunReason(failure));
    } finally {
      void connection?.close();
    }
  }

  private removeCard({ trigger }: Approval, { id, channel }: Message): Promise<void> {
    return deleteOwnMessages(
      trigger.id,
      () => [id],
      () => channel.messages,
    );
  }

  private wasRun({ state }: Approval): boolean {
    return state.kind !== "waiting" && state.kind !== "cancelled";
  }

  private async cancelOne(approval: Approval, reason: McpCancelReason): Promise<void> {
    if (approval.state.kind !== "waiting") return;
    this.setState(approval, { kind: "cancelled", reason });
    // The model was not told of a card that was sent too late.
    if (reason === "too_late") approval.next = undefined;
    // Nobody waits for an answer that would come this late.
    const isDecided = this.cardsOf(approval.trigger.id).every(
      ({ state }) => state.kind !== "waiting" && state.kind !== "running",
    );
    if (reason === "expired" && isDecided) this.endNext(approval.trigger.id);
    await this.draw(approval);
  }

  /** Cancels a card that is not there to be changed. */
  private drop(approval: Approval, reason: McpCancelReason): void {
    if (this.wasRun(approval)) return;
    this.setState(approval, { kind: "cancelled", reason });
    // The model was told that there is no card.
    approval.next = undefined;
    approval.args = undefined;
  }

  private setState(approval: Approval, state: McpCardState): void {
    approval.state = state;
    clearTimeout(approval.timer);
    if (state.kind === "running") return;
    approval.timer = setTimeout(() => this.approvals.delete(approval.id), REMEMBER_MS);
    approval.timer.unref();
  }

  private record(approval: Approval, cardId: string): boolean {
    if (approval.recorded) return true;
    try {
      approval.recorded = this.results.append(approval.trigger.id, cardId, "mcp_card");
    } catch (error) {
      logger.warn("Failed to record an MCP confirmation card", {
        messageId: cardId,
        error: errorName(error),
      });
    }
    return approval.recorded;
  }

  private render(
    approval: Approval,
    args: Record<string, unknown>,
  ): ReturnType<typeof toComponentsV2EditPayload> {
    const { state } = approval;
    const shown: McpCardState =
      state.kind === "running" && this.closing.signal.aborted ? { kind: "unknown" } : state;
    return toComponentsV2EditPayload(
      buildMcpApprovalCard({ ...approval, args }, shown, approval.result),
    );
  }

  /** Shows the state that the card has when its turn comes. */
  private draw(approval: Approval): Promise<void> {
    approval.drawing = approval.drawing.then(async () => {
      const { args, edit, state } = approval;
      if (!args || !edit) return;
      const over = state.kind !== "waiting" && state.kind !== "running";
      try {
        // A deleted card needs no change, and its arguments no longer have to be kept for one.
        if (!this.isDeleted(approval.trigger.id)) {
          await edit(this.render(approval, args));
          approval.endShown = over;
        }
      } catch (error) {
        logger.warn("Failed to update an MCP confirmation card", {
          messageId: approval.trigger.id,
          error: errorName(error),
        });
      }
      if (over) {
        approval.args = undefined;
        approval.result = undefined;
      }
    });
    return approval.drawing;
  }
}
