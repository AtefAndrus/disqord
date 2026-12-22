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

/** Discord counts nested components and the Container itself (measured 2026-12-22). */
export const MAX_COMPONENTS_PER_MESSAGE = 40;
export const MAX_FILES_PER_MESSAGE = 10;
/** Discord takes 25 MiB per request; the rest is left to the multipart framing and the JSON part. */
export const MAX_FILE_BYTES_PER_MESSAGE = 24 * 1024 * 1024;
/** The warning, the footer with its Separator, and the regenerate button with its ActionRow. */
const TRAILING_COMPONENTS = 5;

export const DISPLAY_FAILED_WARNING = "画像を表示できませんでした";

export interface PlannedMessage {
  container: ContainerBuilder;
  files: AttachmentBuilder[];
  /** The message to write when Discord refuses this one; set only when it carries artifacts. */
  withoutArtifacts?: () => PlannedMessage;
}

export interface ResponseLayoutInput {
  /** The answer, split with `finalPageReserve()` as the footer budget. */
  pages: readonly string[];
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

export function planFinalMessages(input: ResponseLayoutInput): PlannedMessage[] {
  const { pages, modelName, color, metadata, artifacts = [], warnings = [] } = input;
  const reasoning =
    input.reasoning &&
    fitReasoning(
      input.reasoning.text,
      remainingPageBudget(pages[0], modelName, finalPageReserve(input)),
    );
  const reasoningFile =
    reasoning?.needsFile && input.reasoning
      ? Buffer.from(`${input.reasoning.model}\n\n${input.reasoning.text}`, "utf8")
      : undefined;

  const lastPage = pages.length - 1;
  const plan = (
    index: number,
    total: number,
    own: readonly ResponseArtifact[],
    shownWarnings: readonly string[],
  ): PlannedMessage => {
    const isLast = index === total - 1;
    const container = buildFinalContainer({
      text: pages[index] ?? "",
      modelName,
      color,
      isFirst: index === 0,
      isLast,
      metadata,
      pageInfo: { page: index + 1, total },
      artifacts: own,
      warning: buildWarningText(shownWarnings),
      omitEmptyBody: artifacts.length > 0 && index >= lastPage,
      ...(reasoning && { reasoning }),
      regenerateMessageId: input.regenerateMessageId,
    });
    return {
      container,
      files: [
        ...(index === 0 && reasoningFile
          ? [new AttachmentBuilder(reasoningFile, { name: "reasoning.md" })]
          : []),
        ...own.map(
          ({ bytes, filename }) =>
            new AttachmentBuilder(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
              name: filename,
            }),
        ),
      ],
      ...(own.length > 0 && {
        withoutArtifacts: () => plan(index, total, [], [...shownWarnings, DISPLAY_FAILED_WARNING]),
      }),
    };
  };

  const reasoningOnLastPage = lastPage === 0 ? reasoningFile : undefined;
  // Counted on the page as it is built, because thematic breaks and the reasoning vary its size.
  const usedComponents =
    1 +
    buildFinalContainer({
      text: pages[lastPage],
      modelName,
      color,
      isFirst: lastPage === 0,
      isLast: true,
      metadata: { showDetails: false },
      omitEmptyBody: artifacts.length > 0,
      ...(reasoning && { reasoning }),
    }).components.length;
  const [onLastPage, ...following] = groupArtifacts(artifacts, {
    components: MAX_COMPONENTS_PER_MESSAGE - usedComponents - TRAILING_COMPONENTS,
    files: MAX_FILES_PER_MESSAGE - (reasoningOnLastPage ? 1 : 0),
    bytes: MAX_FILE_BYTES_PER_MESSAGE - (reasoningOnLastPage?.byteLength ?? 0),
  });
  const groups = [...pages.map((_, i) => (i === lastPage ? onLastPage : [])), ...following];
  return groups.map((own, index) =>
    plan(index, groups.length, own, index === groups.length - 1 ? warnings : []),
  );
}
