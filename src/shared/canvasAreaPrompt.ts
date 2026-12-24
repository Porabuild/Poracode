import type { CanonicalContentBlock, PromptSegment } from "./contracts";

/** The instruction written for one area of a picture, sent right after its cropped image. */
export interface CanvasAreaPrompt {
  readonly prompt: string;
  /** Page the picture was captured from. */
  readonly sourceUrl?: string;
}

// Sent messages keep this text, so a new wording must go on matching the old one.
const HEADER = String.raw`Canvas area \d+ of \d+ \((?:the last attached image|image \d+ of the last \d+ attached)\)(?:, from (\S+))?:`;
const AREA_TEXT_RE = new RegExp(String.raw`^\s*${HEADER}\n([\s\S]*\S)\s*$`);
const AREA_HEADER_RE = new RegExp(String.raw`${HEADER}\s`, "g");

/**
 * The text an agent reads for one area. It is plain English for every thread
 * kind: a CLI agent, a chat provider and a client that does not fold it back
 * into the image (see {@link foldCanvasAreas}) all show it as is. The image is
 * named by its position because providers may move images away from their text,
 * counted from the end because some also turn a mentioned file into an image.
 */
export function canvasAreaText(
  area: CanvasAreaPrompt,
  position: { index: number; total: number },
): string {
  const source = area.sourceUrl ? `, from ${area.sourceUrl}` : "";
  const { index, total } = position;
  const image =
    total === 1 ? "the last attached image" : `image ${index} of the last ${total} attached`;
  return `\n\nCanvas area ${index} of ${total} (${image})${source}:\n${area.prompt}\n`;
}

/** Drops the generated headers, leaving the prompts the user wrote. */
export function stripCanvasAreaHeaders(text: string): string {
  return text.replace(AREA_HEADER_RE, "");
}

function isAttachedImage(block: CanonicalContentBlock | undefined): boolean {
  return (block?.kind === "image" || block?.kind === "file") && block.source === "attachment";
}

/**
 * Takes the area texts out of a sent message and returns each one with the
 * image block it belongs to, the one right before it.
 */
export function foldCanvasAreas(content: readonly CanonicalContentBlock[]): {
  content: CanonicalContentBlock[];
  areas: ReadonlyMap<CanonicalContentBlock, CanvasAreaPrompt>;
} {
  const areas = new Map<CanonicalContentBlock, CanvasAreaPrompt>();
  const rest = content.filter((block, index) => {
    const image = content[index - 1];
    if (block.kind !== "text" || !image || !isAttachedImage(image)) return true;
    const match = AREA_TEXT_RE.exec(block.text);
    if (!match) return true;
    const [, sourceUrl, prompt = ""] = match;
    areas.set(image, { prompt, ...(sourceUrl ? { sourceUrl } : {}) });
    return false;
  });
  return { content: rest, areas };
}

type AttachmentSegment = Extract<PromptSegment, { kind: "attachment" }>;

interface SendableAttachment {
  readonly segment: AttachmentSegment;
  readonly prompt?: string | undefined;
  readonly sourceUrl?: string | undefined;
}

/**
 * Orders a message: attachments, then what the user typed, then every canvas
 * area as its image followed by its prompt. Areas go last so that a typed
 * `/command` still opens the message's text.
 */
export function attachmentPromptSegments(
  attachments: readonly SendableAttachment[],
  typed: readonly PromptSegment[],
): PromptSegment[] {
  const plain = attachments.filter((attachment) => !attachment.prompt);
  const areas = attachments.filter((attachment) => attachment.prompt);
  return [
    ...plain.map((attachment) => attachment.segment),
    ...typed,
    ...areas.flatMap(({ segment, prompt = "", sourceUrl }, index): PromptSegment[] => [
      segment,
      {
        kind: "text",
        content: canvasAreaText(
          { prompt, ...(sourceUrl ? { sourceUrl } : {}) },
          { index: index + 1, total: areas.length },
        ),
      },
    ]),
  ];
}
