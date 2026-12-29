import { AttachmentBuilder, type ContainerBuilder } from "discord.js";
import type { MessageId, ResponseArtifact } from "../types";
import {
  badgeText,
  buildFinalContainer,
  buildWarningText,
  estimateFinalFooterBudget,
  type FinalMetadata,
  fitReasoning,
  measureTextBudget,
  reasoningReserve,
  remainingPageBudget,
  searchLinksBudget,
  type TextBudget,
  ZERO_TEXT_BUDGET,
} from "./chatContainerBuilder";
import {
  type MathPagePart,
  type MathPart,
  pageTextOf,
  placeMathImages,
  splitMathIntoPages,
} from "./mathPaging";
import {
  buildUsedToolItems,
  type UsedToolCall,
  usedToolsBudget,
  usedToolsReserve,
} from "./usedToolItems";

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
  /** The answer as `splitFinalPages()` split it; its math may have images. */
  pages: readonly (readonly MathPagePart[])[];
  modelName: string;
  color: number;
  metadata: FinalMetadata;
  reasoning?: { text: string; model: string };
  /** Shown below the reasoning, also when there is none. */
  usedTools?: readonly UsedToolCall[];
  /** Shown on the last page of the answer, before the artifacts. */
  searchLinks?: readonly string[];
  artifacts?: readonly ResponseArtifact[];
  warnings?: readonly string[];
  regenerateMessageId?: MessageId;
  /** As in `FinalContainerParams`. */
  omitBadge?: boolean;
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

/**
 * Splits the answer into the pages `planFinalMessages` takes. Search links that do not fit below
 * the last page get an empty page after it: which page is the last is known only after the split,
 * so making room for them would shorten every page.
 */
export function splitFinalPages(
  text: string,
  input: Omit<ResponseLayoutInput, "pages">,
): MathPagePart[][] {
  const { modelName, searchLinks = [] } = input;
  const reserve = finalPageReserve(input);
  const reasoning = input.reasoning ? reasoningReserve(input.reasoning.text) : ZERO_TEXT_BUDGET;
  const tools = usedToolsReserve(input.usedTools ?? []);
  const folded: TextBudget = {
    chars: reasoning.chars + tools.chars,
    bytes: reasoning.bytes + tools.bytes,
  };
  const pages = splitMathIntoPages(text, measureTextBudget(badgeText(modelName)), reserve, folded);
  if (searchLinks.length === 0) return pages;
  const room = remainingPageBudget(pageTextOf(pages.at(-1) ?? []), modelName, reserve);
  const links = searchLinksBudget(searchLinks);
  const beside = pages.length === 1 ? folded : ZERO_TEXT_BUDGET;
  const fitsLastPage =
    links.chars + beside.chars <= room.chars && links.bytes + beside.bytes <= room.bytes;
  return fitsLastPage ? pages : [...pages, []];
}

/** The leading links that fit `room`. Only near-maximal links beside a long footer exceed an empty page. */
function fitSearchLinks(links: readonly string[], room: TextBudget): readonly string[] {
  return links.filter((_, index) => {
    const { chars, bytes } = searchLinksBudget(links.slice(0, index + 1));
    return chars <= room.chars && bytes <= room.bytes;
  });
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
  const lastPage = pages.length - 1;
  const roomOf = (page: readonly MathPagePart[] = []): TextBudget =>
    remainingPageBudget(pageTextOf(page), modelName, finalPageReserve(input));
  const searchLinks = fitSearchLinks(input.searchLinks ?? [], roomOf(pages[lastPage]));
  const firstPageRoom = roomOf(pages[0]);
  const linksBeside = lastPage === 0 ? searchLinksBudget(searchLinks) : ZERO_TEXT_BUDGET;
  const foldedRoom: TextBudget = {
    chars: firstPageRoom.chars - linksBeside.chars,
    bytes: firstPageRoom.bytes - linksBeside.bytes,
  };
  // The calls get what a whole reasoning leaves, and at least the room kept for them: the rest of a
  // cut reasoning is in reasoning.md, and that of a call is nowhere.
  const usedTools = input.usedTools ?? [];
  const wholeReasoning = measureTextBudget(input.reasoning?.text ?? "");
  const toolsReserve = usedToolsReserve(usedTools);
  const toolItems = buildUsedToolItems(usedTools, {
    chars: Math.min(
      foldedRoom.chars,
      Math.max(foldedRoom.chars - wholeReasoning.chars, toolsReserve.chars),
    ),
    bytes: Math.min(
      foldedRoom.bytes,
      Math.max(foldedRoom.bytes - wholeReasoning.bytes, toolsReserve.bytes),
    ),
  });
  const toolsShown = usedToolsBudget(toolItems);
  const reasoningRoom: TextBudget = {
    chars: foldedRoom.chars - toolsShown.chars,
    bytes: foldedRoom.bytes - toolsShown.bytes,
  };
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

  // A Collapsible with what is inside it; Discord does not count the item between them
  // (measured 2026-12-24).
  const foldedComponents =
    (reasoning || toolItems.length > 0 ? 1 : 0) +
    (reasoning?.text ? 1 : 0) +
    (reasoning?.needsFile ? 1 : 0) +
    toolItems.length;
  const linksComponents = searchLinks.length > 0 ? 2 : 0;

  const bodies = pages.map((parts, index) => {
    const isFirst = index === 0;
    const file = isFirst ? reasoningFile : undefined;
    const room: Room = {
      components:
        EMPTY_MESSAGE_ROOM.components -
        (isFirst ? 1 + foldedComponents : 0) -
        (index === lastPage ? linksComponents : 0),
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
      omitEmptyBody: (artifacts.length > 0 || searchLinks.length > 0) && index >= lastPage,
      searchLinks: index === lastPage ? searchLinks : [],
      ...(shownReasoning && { reasoning: shownReasoning }),
      toolItems: index === 0 ? toolItems : [],
      regenerateMessageId: input.regenerateMessageId,
      omitBadge: input.omitBadge,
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
