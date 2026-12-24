import { assistantDisplayText } from "@/shared/assistantMessageText";
import type { CommandExecutionPayload, FileChangePayload } from "@/shared/contracts";
import {
  extractToolCallTargetPaths,
  normalizeAttachmentImagePath,
  readImageTargetPaths,
} from "@/shared/inlineImagePayload";
import { fileNameFromPath } from "@/shared/promptContent";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeChatItem";
import { imageViewRendersInline } from "./imageViewSource";
import { extractMarkdownGalleryImages } from "./threadGalleryMarkdownImages";

export interface EmbeddedImageRead {
  /** Normalized path of the image file. */
  readonly path: string;
  /** Messages that embed this version of the file. */
  readonly messageIds: readonly string[];
}

/** Reads a later answer embeds, by tool item id, newest first. */
export type EmbeddedImageReads = ReadonlyMap<string, EmbeddedImageRead>;

export interface EmbeddedImageRoots {
  readonly projectRoot?: string | undefined;
  readonly extraRoots?: readonly string[] | undefined;
}

export const EMPTY_EMBEDDED_IMAGE_READS: EmbeddedImageReads = new Map();
const NO_PATHS: readonly string[] = [];

/** Items are immutable, so unchanged messages are parsed once per set of roots. */
const embeddedPathsCache = new WeakMap<
  RuntimeChatItem,
  { readonly rootsKey: string; readonly paths: readonly string[] }
>();

function embeddedImagePaths(item: RuntimeChatItem, roots: EmbeddedImageRoots): readonly string[] {
  const rootsKey = [roots.projectRoot ?? "", ...(roots.extraRoots ?? [])].join("\0");
  const cached = embeddedPathsCache.get(item);
  if (cached?.rootsKey === rootsKey) return cached.paths;
  const paths: string[] = [];
  for (const image of extractMarkdownGalleryImages(assistantDisplayText(item), {
    projectRoot: roots.projectRoot,
    extraRoots: roots.extraRoots,
    // Keep the canonical local URL: matching needs the path, not a display URL.
    remoteLocalImageUrl: (url) => url,
  })) {
    const path = normalizeAttachmentImagePath(image.src);
    if (path) paths.push(path);
  }
  const result = paths.length > 0 ? paths : NO_PATHS;
  embeddedPathsCache.set(item, { rootsKey, paths: result });
  return result;
}

/** Normalized embedded path -> ids of the messages that embed it. */
type AwaitedPaths = Map<string, string[]>;

/** Text through which a non-read item names the files it touches. */
function touchedFilesText(item: RuntimeChatItem): string {
  if (item.type === "file_change") {
    return (item.payload as FileChangePayload | undefined)?.path ?? "";
  }
  const payload = item.payload as (CommandExecutionPayload & { args?: unknown }) | undefined;
  const args = payload?.args as { command?: unknown } | undefined;
  return [payload?.command, args?.command, ...extractToolCallTargetPaths(payload)]
    .filter((value) => typeof value === "string")
    .join("\n");
}

/**
 * Find image reads whose picture the agent then embeds in its answer. Agents
 * usually open a screenshot to check it and then show it, which would paint the
 * same picture twice in a row.
 *
 * A read only matches while it still shows what the answer shows: it must be the
 * last read before the message, in the same turn, with nothing in between that
 * names the file and so may have rewritten it. A message counts once completed,
 * when its markdown can no longer change.
 */
export function collectEmbeddedImageReads(
  items: readonly (RuntimeChatItem | undefined)[],
  roots: EmbeddedImageRoots = {},
): EmbeddedImageReads {
  const reads = new Map<string, EmbeddedImageRead>();
  // Sub-agent transcripts are separate surfaces, so each parent has its own scope.
  const awaitedByScope = new Map<string, AwaitedPaths>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    const scope = item.parentItemId ?? "";
    if (item.type === "user_message") {
      awaitedByScope.delete(scope);
      continue;
    }
    if (item.type === "assistant_message") {
      if (item.state !== "completed") continue;
      for (const path of embeddedImagePaths(item, roots)) {
        const awaited = awaitedByScope.get(scope) ?? new Map<string, string[]>();
        awaited.set(path, [...(awaited.get(path) ?? []), item.id]);
        awaitedByScope.set(scope, awaited);
      }
      continue;
    }
    if (item.type === "reasoning" || awaitedByScope.size === 0) continue;
    const targets = readImageTargetPaths(item.payload);
    if (!targets) {
      dropRewrittenPaths(awaitedByScope, touchedFilesText(item));
      continue;
    }
    // Every target must be the same file, so a multi-image read never loses
    // pictures the answer does not show.
    const path = targets[0]!;
    const awaited = awaitedByScope.get(scope);
    const messageIds = awaited?.get(path);
    if (
      !messageIds ||
      !targets.every((target) => target === path) ||
      !imageViewRendersInline(item.payload)
    ) {
      continue;
    }
    reads.set(item.id, { path, messageIds });
    awaited?.delete(path);
  }
  return reads.size > 0 ? reads : EMPTY_EMBEDDED_IMAGE_READS;
}

function dropRewrittenPaths(awaitedByScope: Map<string, AwaitedPaths>, text: string): void {
  if (!text) return;
  // Windows paths are normalized to lower case, so compare names that way.
  const haystack = text.toLowerCase();
  for (const awaited of awaitedByScope.values()) {
    for (const path of awaited.keys()) {
      if (haystack.includes(fileNameFromPath(path).toLowerCase())) awaited.delete(path);
    }
  }
}

/** Reads whose embedded file failed to load in this window. */
const unloadableReads = new Set<string>();

export function isEmbeddedFileUnloadable(readItemId: string): boolean {
  return unloadableReads.has(readItemId);
}

/** Returns whether this is news, so the caller can refresh what depends on it. */
export function markEmbeddedFileUnloadable(readItemId: string): boolean {
  if (unloadableReads.has(readItemId)) return false;
  unloadableReads.add(readItemId);
  return true;
}
