import { Button } from "@heroui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/react/shallow";
import type { MessageItemPayload } from "@/shared/contracts";
import { isAutomaticUserMessage } from "@/shared/runtimeItemVisibility";
import {
  floatingGlassBubbleClass,
  floatingGlassSurfaceClass,
} from "@/renderer/components/layout/floatingGlass";
import { InlinePromptPieces } from "@/renderer/components/promptChips/PromptChips";
import {
  compactInlinePieces,
  hasChipPiece,
  inlinePiecesFromContent,
  inlinePiecesFromText,
  type PromptInlinePiece,
} from "@/renderer/components/promptChips/promptInlinePieces";
import { useAppStore } from "@/renderer/state/appStore";
import { useChatFindStore } from "@/renderer/state/chatFindStore";
import { getRuntimeItemPayload } from "@/renderer/state/slices/runtimeEventSlice";
import type { ChatTimelineEntry } from "./chatPaneSelectors";
import { buildUserPromptPreview } from "./parts/items/userPromptText";
import { buildRailPrompts, selectUserPromptIndexes } from "./promptRailTarget";
import { findStickyPromptIndex, type VisibleRowRange } from "./stickyPromptTarget";
import { useThreadPromptIndex } from "./useThreadPromptIndex";

const PROMPT_HANDOFF_GAP_PX = 8;
const NO_PROMPT_INDEXES: number[] = [];

interface StickyPromptProps {
  threadId: string;
  entries: readonly ChatTimelineEntry[];
  scrollElement: HTMLDivElement | null;
  /** False while the transcript is still hidden for its initial scroll. */
  isEnabled: boolean;
  /** Rows overlapping the transcript viewport, measured once by the overlays. */
  visibleRange: VisibleRowRange | null;
  onScrollToEntry: (index: number) => void;
  onJumpToPrompt: (itemId: string) => void;
}

/**
 * One-line bar pinned over the top of the transcript that names the prompt the
 * visible content answers, once that prompt has scrolled out of view. Pressing
 * it scrolls back to the prompt. Hidden while Find in chat is open, since both
 * sit at the top of the pane.
 */
export function StickyPrompt({
  threadId,
  entries,
  scrollElement,
  isEnabled,
  visibleRange,
  onScrollToEntry,
  onJumpToPrompt,
}: StickyPromptProps) {
  const { t } = useLingui();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const isFindOpen = useChatFindStore((state) => state.activeThreadId === threadId);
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
  const firstVisibleIsPrompt = useAppStore((state) => {
    const entry = firstVisibleIndex === null ? undefined : entries[firstVisibleIndex];
    const item =
      entry?.kind === "item" ? state.runtimeItemsByIdByThread[threadId]?.[entry.id] : undefined;
    return item?.type === "user_message" && !isAutomaticUserMessage(item);
  });
  const needsIndexedPrompt =
    isEnabled &&
    !isFindOpen &&
    firstVisibleIndex !== null &&
    !firstVisibleIsPrompt &&
    !promptItemId;
  const hostPromptIndex = useThreadPromptIndex(threadId, needsIndexedPrompt);
  const loadedPromptIndexes = useAppStore(
    useShallow((state) =>
      needsIndexedPrompt ? selectUserPromptIndexes(state, threadId, entries) : NO_PROMPT_INDEXES,
    ),
  );
  const indexedPrompt =
    needsIndexedPrompt && hostPromptIndex
      ? buildRailPrompts(hostPromptIndex, entries, loadedPromptIndexes).findLast(
          (prompt) => prompt.loadedIndex === null,
        )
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
  // per prompt instead of switching the bar to the placeholder. Keyed by
  // thread and item: a reused component must not show another thread's
  // preview, and scrolling away and back must not lose it.
  const [lastPreviews, setLastPreviews] = useState<
    ReadonlyMap<string, { preview: string; pieces: PromptInlinePiece[] }>
  >(new Map());
  const retentionKey = stickyItemId === null ? null : `${threadId}:${stickyItemId}`;
  if (retentionKey !== null && freshPreview !== null) {
    const current = lastPreviews.get(retentionKey);
    if (
      !current ||
      current.preview !== freshPreview ||
      JSON.stringify(current.pieces) !== JSON.stringify(freshPieces)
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

  useLayoutEffect(() => {
    if (!scrollElement || stickyItemId === null || preview === null || !isEnabled || isFindOpen)
      return;
    const wrapper = wrapperRef.current;
    const bar = barRef.current;
    if (!wrapper || !bar) return;
    const promptIndex = entries.findIndex((entry) => entry.id === stickyItemId);
    let observedRows = new Map<HTMLElement, HTMLElement | null>();
    let rowsChanged = true;
    const updatePosition = () => {
      // Scrolling changes geometry, not row membership. Rediscover prompts
      // only when virtual rows or prompt markers change.
      if (rowsChanged) {
        rowsChanged = false;
        const rows = new Map(
          [...scrollElement.querySelectorAll<HTMLElement>("[data-chat-virtual-row]")].map(
            (row) => [row, row.querySelector<HTMLElement>("[data-user-message]")] as const,
          ),
        );
        for (const row of observedRows.keys()) {
          if (!rows.has(row)) observer.unobserve(row);
        }
        for (const row of rows.keys()) {
          if (!observedRows.has(row)) observer.observe(row);
        }
        observedRows = rows;
      }
      const stickyBottom =
        wrapper.getBoundingClientRect().top +
        Number.parseFloat(getComputedStyle(wrapper).paddingTop || "0") +
        bar.offsetHeight;
      let nextPromptTop = Number.POSITIVE_INFINITY;
      for (const [row, prompt] of observedRows) {
        const index = Number(row.dataset.index);
        if (index <= promptIndex || entries[index]?.id !== row.dataset.itemId) continue;
        if (prompt) nextPromptTop = Math.min(nextPromptTop, prompt.getBoundingClientRect().top);
      }
      bar.style.transform = `translateY(${Math.min(0, nextPromptTop - stickyBottom - PROMPT_HANDOFF_GAP_PX)}px)`;
    };
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        updatePosition();
      });
    };
    const observer = new ResizeObserver(schedule);
    const markers = "[data-chat-virtual-row], [data-user-message]";
    const containsMarker = (node: Node) =>
      node instanceof Element && (node.matches(markers) || node.querySelector(markers) !== null);
    const mutationObserver = new MutationObserver((records) => {
      if (
        !records.some(
          (record) =>
            record.type === "attributes" ||
            [...record.addedNodes, ...record.removedNodes].some(containsMarker),
        )
      )
        return;
      rowsChanged = true;
      schedule();
    });
    mutationObserver.observe(scrollElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-chat-virtual-row", "data-user-message", "data-index", "data-item-id"],
    });
    observer.observe(scrollElement);
    updatePosition();
    scrollElement.addEventListener("scroll", schedule, { passive: true });
    return () => {
      scrollElement.removeEventListener("scroll", schedule);
      observer.disconnect();
      mutationObserver.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollElement, entries, stickyItemId, preview, isEnabled, isFindOpen]);

  if (!isEnabled || isFindOpen || stickyItemId === null || preview === null) return null;

  // The wrapper reserves the same scrollbar gutter as the transcript scroller,
  // so the bar spans exactly the rows' 920px column and covers the text below.
  return (
    <div
      ref={wrapperRef}
      className="poracode-sticky-prompt pointer-events-none absolute inset-x-0 top-0 z-10 overflow-hidden pb-3 pt-2 [scrollbar-gutter:stable]"
    >
      <div ref={barRef} className="mx-auto flex w-full max-w-[920px]">
        <Button
          variant="tertiary"
          size="sm"
          aria-label={t`Scroll to prompt: ${preview}`}
          onPress={() => {
            const index = entries.findIndex((entry) => entry.id === stickyItemId);
            if (index >= 0) onScrollToEntry(index);
            else onJumpToPrompt(stickyItemId);
          }}
          className={`poracode-sticky-prompt__button ${floatingGlassSurfaceClass} ${floatingGlassBubbleClass} pointer-events-auto h-7 w-full min-w-0 justify-start rounded-full px-3 text-muted transition-colors hover:text-foreground`}
        >
          <span className="min-w-0 truncate text-[length:var(--lc-chat-font-size-meta)]">
            {hasChipPiece(previewPieces) ? <InlinePromptPieces pieces={previewPieces} /> : preview}
          </span>
        </Button>
      </div>
    </div>
  );
}
