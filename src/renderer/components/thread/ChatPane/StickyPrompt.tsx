import { useLayoutEffect, useRef, useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/react/shallow";
import type { MessageItemPayload } from "@/shared/contracts";
import { isAutomaticUserMessage } from "@/shared/runtimeItemVisibility";
import {
  compactInlinePieces,
  inlinePiecesFromContent,
  inlinePiecesFromText,
  type PromptInlinePiece,
} from "@/renderer/components/promptChips/promptInlinePieces";
import { useAppStore } from "@/renderer/state/appStore";
import { useChatFindStore } from "@/renderer/state/chatFindStore";
import { getRuntimeItemPayload } from "@/renderer/state/slices/runtimeEventSlice";
import {
  areInlinePiecesEqual,
  useThreadStickyPromptStore,
} from "@/renderer/state/threadStickyPromptStore";
import type { ChatTimelineEntry } from "./chatPaneSelectors";
import { buildUserPromptPreview } from "./parts/items/userPromptText";
import { buildRailPrompts, selectUserPromptIndexes } from "./promptRailTarget";
import { findStickyPromptIndex, type VisibleRowRange } from "./stickyPromptTarget";
import { useThreadPromptIndex } from "./useThreadPromptIndex";

const NO_PROMPT_INDEXES: number[] = [];

interface StickyPromptProps {
  threadId: string;
  entries: readonly ChatTimelineEntry[];
  /** False while the transcript is still hidden for its initial scroll. */
  isEnabled: boolean;
  /** False in headerless `chatOnly` panes (e.g. PR Ask, SideChat) that must not own the thread header. */
  publishStickyPrompt?: boolean;
  /** Rows overlapping the transcript viewport, measured once by the overlays. */
  visibleRange: VisibleRowRange | null;
  onScrollToEntry: (index: number) => void;
  onJumpToPrompt: (itemId: string) => void;
}

/**
 * Tracks the user prompt that the visible transcript content answers once that
 * prompt has scrolled out of view, and publishes it to `useThreadStickyPromptStore`
 * so the thread header can swap to it without covering any chat lines. Hidden
 * while Find in chat is open or before initial scroll settles.
 */
export function StickyPrompt({
  threadId,
  entries,
  isEnabled,
  publishStickyPrompt = true,
  visibleRange,
  onScrollToEntry,
  onJumpToPrompt,
}: StickyPromptProps) {
  const { t } = useLingui();
  const [owner] = useState(() => Symbol("sticky-prompt"));
  const scrollActionRef = useRef<(() => void) | null>(null);
  const [stableScrollToPrompt] = useState(() => () => {
    scrollActionRef.current?.();
  });

  const isFindOpen = useChatFindStore((state) => state.activeThreadId === threadId);
  const isActive = isEnabled && publishStickyPrompt && !isFindOpen;
  const firstVisibleIndex = visibleRange?.first ?? null;
  const promptItemId = useAppStore((state) => {
    if (firstVisibleIndex === null) return null;
    const itemsById = state.runtimeItemsByIdByThread[threadId];
    const promptIndex = findStickyPromptIndex(firstVisibleIndex, (index) => {
      const entry = entries[index];
      const item = entry?.kind === "item" ? itemsById?.[entry.id] : undefined;
      return item?.type === "user_message" && !isAutomaticUserMessage(item);
    });
    return promptIndex === null ? null : (entries[promptIndex]?.id ?? null);
  });
  const needsIndexedPrompt = isActive && firstVisibleIndex !== null && !promptItemId;
  const wantsPromptIndex = isActive && firstVisibleIndex !== null;
  const hostPromptIndex = useThreadPromptIndex(threadId, wantsPromptIndex);
  const loadedPromptIndexes = useAppStore(
    useShallow((state) =>
      wantsPromptIndex ? selectUserPromptIndexes(state, threadId, entries) : NO_PROMPT_INDEXES,
    ),
  );
  const railPrompts = wantsPromptIndex
    ? buildRailPrompts(hostPromptIndex ?? null, entries, loadedPromptIndexes)
    : [];
  const indexedPrompt =
    needsIndexedPrompt && hostPromptIndex
      ? railPrompts.findLast((prompt) => prompt.loadedIndex === null)
      : undefined;
  const stickyItemId = promptItemId ?? indexedPrompt?.id ?? null;
  const promptItem = useAppStore((state) =>
    promptItemId === null ? undefined : state.runtimeItemsByIdByThread[threadId]?.[promptItemId],
  );
  const payload = promptItem
    ? getRuntimeItemPayload<MessageItemPayload>(promptItem, "user_message")
    : undefined;
  const freshPreview = payload
    ? buildUserPromptPreview(payload.content)
    : indexedPrompt
      ? buildUserPromptPreview([{ kind: "text", text: indexedPrompt.text }])
      : null;
  const freshPieces = payload
    ? compactInlinePieces(inlinePiecesFromContent(payload.content))
    : indexedPrompt
      ? compactInlinePieces(inlinePiecesFromText(indexedPrompt.text))
      : [];

  // A warm thread first shows the loaded preview; a remote snapshot can then
  // drop the prompt from the loaded tail, leaving only the host index — whose
  // older form has no text for chip-led prompts. Keep the last real preview
  // per prompt instead of switching to the placeholder. Keyed by thread and
  // item: a reused component must not show another thread's preview, and
  // scrolling away and back must not lose it.
  const [lastPreviews, setLastPreviews] = useState<
    ReadonlyMap<string, { preview: string; pieces: PromptInlinePiece[] }>
  >(new Map());
  const retentionKey = stickyItemId === null ? null : `${threadId}:${stickyItemId}`;
  if (retentionKey !== null && freshPreview !== null) {
    const current = lastPreviews.get(retentionKey);
    if (
      !current ||
      current.preview !== freshPreview ||
      !areInlinePiecesEqual(current.pieces, freshPieces)
    ) {
      const next = new Map(lastPreviews);
      next.set(retentionKey, { preview: freshPreview, pieces: freshPieces });
      while (next.size > 32) {
        const oldest = next.keys().next().value;
        if (oldest === undefined) break;
        next.delete(oldest);
      }
      setLastPreviews(next);
    }
  }
  const retained = freshPreview === null ? lastPreviews.get(retentionKey ?? "") : undefined;
  const preview = freshPreview ?? retained?.preview ?? (indexedPrompt ? t`Prompt` : null);
  const previewPieces = retained ? retained.pieces : freshPieces;

  const activePosition =
    stickyItemId !== null ? railPrompts.findIndex((prompt) => prompt.id === stickyItemId) : -1;
  const promptNumber = railPrompts.length >= 2 && activePosition >= 0 ? activePosition + 1 : null;
  const totalPrompts = railPrompts.length >= 2 && activePosition >= 0 ? railPrompts.length : null;

  useLayoutEffect(() => {
    if (!isActive || stickyItemId === null || preview === null) {
      scrollActionRef.current = null;
      useThreadStickyPromptStore.getState().clearPrompt(threadId, owner);
      return;
    }
    scrollActionRef.current = () => {
      const index = entries.findIndex((entry) => entry.id === stickyItemId);
      if (index >= 0) onScrollToEntry(index);
      else onJumpToPrompt(stickyItemId);
    };
    useThreadStickyPromptStore.getState().setPrompt(threadId, owner, {
      itemId: stickyItemId,
      preview,
      pieces: previewPieces,
      promptNumber,
      totalPrompts,
      onScrollToPrompt: stableScrollToPrompt,
    });
  }, [
    entries,
    isActive,
    onJumpToPrompt,
    onScrollToEntry,
    owner,
    preview,
    previewPieces,
    promptNumber,
    stableScrollToPrompt,
    stickyItemId,
    threadId,
    totalPrompts,
  ]);

  useLayoutEffect(() => {
    return () => {
      scrollActionRef.current = null;
      useThreadStickyPromptStore.getState().clearPrompt(threadId, owner);
    };
  }, [owner, threadId]);

  return null;
}
