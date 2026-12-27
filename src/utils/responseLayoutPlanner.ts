import { AttachmentBuilder, type ContainerBuilder } from "discord.js";
import type { MessageId, ResponseArtifact } from "../types";
import {
  buildFinalContainer,
  buildWarningText,
  estimateFinalFooterBudget,
  type FinalMetadata,
  fitReasoning,
  measureTextBudget,
  remainingPageBudget,
  type TextBudget,
  ZERO_TEXT_BUDGET,
} from "./chatContainerBuilder";
import { type MathPagePart, type MathPart, pageTextOf, placeMathImages } from "./mathPaging";

/** Discord counts nested components and the Container itself (measured 2026-12-22). */
export const MAX_COMPONENTS_PER_MESSAGE = 40;
export const MAX_FILES_PER_MESSAGE = 10;
/** Discord takes 25 MiB per request; the rest is left to the multipart framing and the JSON part. */
export const MAX_FILE_BYTES_PER_MESSAGE = 24 * 1024 * 1024;
/** The warning, the footer with its Separator, and the regenerate button with its ActionRow. */
const TRAILING_COMPONENTS = 5;

export const DISPLAY_FAILED_WARNING = "画像を表示できませんでした";
export const REASONING_FILE_FAILED_WARNING = "推論の全文（reasoning.md）を添付できませんでした";

export interface PlannedMessage {
  container: ContainerBuilder;
  files: AttachmentBuilder[];
  /** The message to write when Discord refuses this one; set only when it carries files. */
  withoutFiles?: () => PlannedMessage;
}

export interface ResponseLayoutInput {
  /** The answer, split with `finalPageReserve()` as the footer budget; its math may have images. */
  pages: readonly (readonly MathPagePart[])[];
  modelName: string;
  color: number;
  metadata: FinalMetadata;
  reasoning?: { text: string; model: string };
  artifacts?: readonly ResponseArtifact[];
  warnings?: readonly string[];
  regenerateMessageId?: MessageId;
}

/** Text budget every page keeps free for the footer and the warnings, including the one a refusal adds. */
export function finalPageReserve({
  metadata,
  artifacts = [],
  warnings = [],
}: Pick<ResponseLayoutInput, "metadata" | "artifacts" | "warnings">): TextBudget {
  const footer = estimateFinalFooterBudget(metadata);
  const text = buildWarningText(
    artifacts.length > 0 ? [...warnings, DISPLAY_FAILED_WARNING] : warnings,
  );
  const warning = text ? measureTextBudget(text) : ZERO_TEXT_BUDGET;
  return { chars: footer.chars + warning.chars, bytes: footer.bytes + warning.bytes };
}

interface Room {
  components: number;
  files: number;
  bytes: number;
}

const EMPTY_MESSAGE_ROOM: Room = {
  components: MAX_COMPONENTS_PER_MESSAGE - 1 - TRAILING_COMPONENTS,
  files: MAX_FILES_PER_MESSAGE,
  bytes: MAX_FILE_BYTES_PER_MESSAGE,
};

function fits(group: readonly ResponseArtifact[], room: Room): boolean {
  // At most ten attachments fit a message, so its images always fit one ten-item MediaGallery.
  const fileCount = group.filter(({ kind }) => kind === "file").length;
  const components = fileCount + (fileCount < group.length ? 1 : 0);
  const bytes = group.reduce((sum, artifact) => sum + artifact.bytes.byteLength, 0);
  return components <= room.components && group.length <= room.files && bytes <= room.bytes;
}

/**
 * Groups artifacts, in order, into messages. The first group goes into
 * `firstRoom` and may stay empty; the others each fill a message of their own.
 * An artifact too large for any message still gets one, for Discord to refuse.
 */
export function groupArtifacts(
  artifacts: readonly ResponseArtifact[],
  firstRoom: Room = EMPTY_MESSAGE_ROOM,
): ResponseArtifact[][] {
  const groups: ResponseArtifact[][] = [[]];
  for (const artifact of artifacts) {
    const group = groups[groups.length - 1];
    if (fits([...group, artifact], groups.length === 1 ? firstRoom : EMPTY_MESSAGE_ROOM))
      group.push(artifact);
    else groups.push([artifact]);
  }
  return groups;
}

/**
 * The formulas of a page, from its top, whose images fit `room`. Each image is a gallery of
 * its own and can split the text around it, so the components are counted on the page itself.
 */
function chooseMathImages(
  parts: readonly MathPagePart[],
  room: Room,
): Map<MathPart, ResponseArtifact> {
  const chosen = new Map<MathPart, ResponseArtifact>();
  let { bytes } = room;
  for (const part of parts) {
    if (part.kind !== "math" || !part.image) continue;
    const body = placeMathImages(parts, (other) => other === part || chosen.has(other));
    if (
      chosen.size >= room.files ||
      part.image.bytes.byteLength > bytes ||
      body.length > room.components
    )
      break;
    chosen.set(part, part.image);
    bytes -= part.image.bytes.byteLength;
  }
  return chosen;
}

export function planFinalMessages(input: ResponseLayoutInput): PlannedMessage[] {
  const { pages, modelName, color, metadata, artifacts = [], warnings = [] } = input;
  const reasoningRoom = remainingPageBudget(
    pageTextOf(pages[0] ?? []),
    modelName,
    finalPageReserve(input),
  );
  const reasoning = input.reasoning && fitReasoning(input.reasoning.text, reasoningRoom);
  const reasoningFile =
    reasoning?.needsFile && input.reasoning
      ? Buffer.from(`${input.reasoning.model}\n\n${input.reasoning.text}`, "utf8")
      : undefined;

  // `finalPageReserve()` leaves no room for this warning, so the reasoning gives it up.
  const fileWarning = measureTextBudget(`${buildWarningText([REASONING_FILE_FAILED_WARNING])}\n`);
  const reasoningRoomBesideWarning: TextBudget = {
    chars: reasoningRoom.chars - fileWarning.chars,
    bytes: reasoningRoom.bytes - fileWarning.bytes,
  };

  // The Collapsible with what is inside it; Discord does not count the item between them
  // (measured 2026-12-24).
  const reasoningComponents = reasoning
    ? 1 + (reasoning.text ? 1 : 0) + (reasoning.needsFile ? 1 : 0)
    : 0;

  const lastPage = pages.length - 1;
  const bodies = pages.map((parts, index) => {
    const isFirst = index === 0;
    const file = isFirst ? reasoningFile : undefined;
    const room: Room = {
      components: EMPTY_MESSAGE_ROOM.components - (isFirst ? 1 + reasoningComponents : 0),
      files: EMPTY_MESSAGE_ROOM.files - (file ? 1 : 0),
      bytes: EMPTY_MESSAGE_ROOM.bytes - (file?.byteLength ?? 0),
    };
    const chosen = chooseMathImages(parts, room);
    const images = [...chosen.values()];
    const body = placeMathImages(parts, (part) => chosen.has(part));
    return {
      body,
      images,
      left: {
        components: room.components - body.length,
        files: room.files - images.length,
        bytes: images.reduce((left, { bytes }) => left - bytes.byteLength, room.bytes),
      },
    };
  });

  const plan = (
    index: number,
    total: number,
    own: readonly ResponseArtifact[],
    shownWarnings: readonly string[],
    withFiles = true,
  ): PlannedMessage => {
    const page = bodies[index];
    const math = withFiles ? (page?.images ?? []) : [];
    const attachedReasoning = index === 0 && withFiles ? reasoningFile : undefined;
    const refusedReasoning =
      index === 0 && !withFiles && reasoningFile ? input.reasoning : undefined;
    const ownWarnings = [
      ...shownWarnings,
      ...(own.length > 0 && !withFiles ? [DISPLAY_FAILED_WARNING] : []),
      ...(refusedReasoning ? [REASONING_FILE_FAILED_WARNING] : []),
    ];
    const shownReasoning = refusedReasoning
      ? fitReasoning(refusedReasoning.text, reasoningRoomBesideWarning, false)
      : reasoning;
    const container = buildFinalContainer({
      text: "",
      body: withFiles ? page?.body : placeMathImages(pages[index] ?? [], () => false),
      modelName,
      color,
      isFirst: index === 0,
      isLast: index === total - 1,
      metadata,
      pageInfo: { page: index + 1, total },
      artifacts: withFiles ? own : [],
      warning: buildWarningText(ownWarnings),
      omitEmptyBody: artifacts.length > 0 && index >= lastPage,
      ...(shownReasoning && { reasoning: shownReasoning }),
      regenerateMessageId: input.regenerateMessageId,
    });
    const files = [
      ...(attachedReasoning
        ? [new AttachmentBuilder(attachedReasoning, { name: "reasoning.md" })]
        : []),
      ...[...math, ...(withFiles ? own : [])].map(
        ({ bytes, filename }) =>
          new AttachmentBuilder(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
            name: filename,
          }),
      ),
    ];
    return {
      container,
      files,
      ...(files.length > 0 && {
        withoutFiles: () => plan(index, total, own, shownWarnings, false),
      }),
    };
  };

  const [onLastPage, ...following] = groupArtifacts(artifacts, bodies[lastPage]?.left);
  const groups = [...pages.map((_, i) => (i === lastPage ? onLastPage : [])), ...following];
  return groups.map((own, index) =>
    plan(index, groups.length, own, index === groups.length - 1 ? warnings : []),
  );
}
