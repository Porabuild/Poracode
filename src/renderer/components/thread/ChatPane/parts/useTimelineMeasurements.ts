import { useCallback, useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { useAppStore } from "@/renderer/state/appStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import {
  selectRuntimeItemById,
  selectThreadEmbeddedImageReads,
  selectThreadUserAttachmentImagePaths,
  type ChatTimelineEntry,
} from "../chatPaneSelectors";
import type { EmbeddedImageReads } from "./items/embeddedImageReads";
import { imageViewRendersInline } from "./items/imageViewSource";
import { isToolLikeItem } from "./items/toolCallCategorization";
import {
  getTimelineMeasurementSignature,
  MAX_TIMELINE_SNAPSHOT_ROWS,
  readTimelineMeasurements,
  writeTimelineMeasurements,
} from "./timelineMeasurementCache";

/** Restore once at the first usable viewport; structural transcript changes
 * never need a geometry read. A layout change invalidates snapshot eligibility:
 * offscreen sizes may still belong to the previous width/font, so they cannot
 * be saved under the new signature. A remount establishes fresh provenance. */
export function useTimelineMeasurements({
  threadId,
  hasItems,
  entriesRef,
  listRef,
  scrollElementRef,
  enabled = true,
}: {
  threadId: string;
  hasItems: boolean;
  entriesRef: RefObject<readonly ChatTimelineEntry[]>;
  listRef: RefObject<LegendListRef | null>;
  scrollElementRef: RefObject<HTMLDivElement | null>;
  /** Main transcript only: delegated lists share the parent thread id. */
  enabled?: boolean;
}) {
  const layoutRef = useRef<{
    threadId: string;
    signature: string | null;
    restored: boolean;
    invalidated: boolean;
  }>({ threadId, signature: null, restored: false, invalidated: false });
  const fontSize = useSharedSettings((state) => state.guiChatFontSize);
  const chatWidth = useSharedSettings((state) => state.chatWidth);
  const resetAndObserveTimeline = useEffectEvent(
    (
      _enabled: boolean,
      _threadId: string,
      _hasItems: boolean,
      _fontSize: unknown,
      _chatWidth: unknown,
    ) => {
      if (!enabled) return undefined;
      if (layoutRef.current.threadId !== threadId) {
        layoutRef.current = { threadId, signature: null, restored: false, invalidated: false };
      }
      const scrollElement = scrollElementRef.current;
      if (!scrollElement || !hasItems) return undefined;
      const observeLayout = () => {
        const instance = listRef.current;
        if (!instance) return;
        const signature = getTimelineMeasurementSignature(scrollElement, chatWidth);
        if (!signature) return;
        const layout = layoutRef.current;
        if (layout.signature !== null && layout.signature !== signature) {
          layout.invalidated = true;
          layout.signature = null;
        }
        if (layout.invalidated) return;
        layout.signature = signature;
        if (layout.restored) return;
        layout.restored = true;
        const measurements = readTimelineMeasurements(threadId, signature);
        if (measurements.length === 0) return;
        const entryIds = new Set(entriesRef.current.map((entry) => entry.id));
        const width = scrollElement.clientWidth;
        const currentSizes = instance.getState().sizes;
        for (const measurement of measurements) {
          const key = String(measurement.key);
          // A late restore can run after the new list measured its rows. Using
          // an old height then moves the scroll end away from the rendered tail.
          if (!entryIds.has(key) || currentSizes.has(key)) continue;
          instance.setItemSize(key, { height: measurement.size, width });
        }
      };
      observeLayout();
      let previousWidth: number | undefined;
      const observer = new ResizeObserver((observations) => {
        const observation = observations?.find((entry) => entry.target === scrollElement);
        if (!observation) return;
        const width = observation.contentRect?.width;
        if (width !== undefined && width === previousWidth) return;
        previousWidth = width;
        observeLayout();
      });
      observer.observe(scrollElement);
      return () => observer.disconnect();
    },
  );
  useLayoutEffect(
    // Font and chat-width settings change computed CSS geometry without
    // changing viewport width, so restart the layout check when either moves.
    () => resetAndObserveTimeline(enabled, threadId, hasItems, fontSize, chatWidth),
    [enabled, threadId, hasItems, fontSize, chatWidth],
  );

  // This is the existing imperative ref's callback escape, moved with its
  // cache lifecycle. It remains stable across transcript/font updates.
  return useCallback(
    (instance: LegendListRef, scrollElement: HTMLDivElement) => {
      // A delegated list shares its parent thread id but must never restore or
      // replace the main transcript's measurements.
      if (!enabled) return;
      const state = useAppStore.getState();
      // Project/catalog retirement can leave runtime items resident until their
      // own eviction. A later pane detach must not re-admit a missing owner.
      // Only definitive lifecycle actions retire snapshots; absence alone does not.
      if (!state.threads.some((thread) => thread.id === threadId)) return;
      const layout = layoutRef.current;
      const signature = layout.signature;
      if (
        layout.threadId !== threadId ||
        layout.invalidated ||
        !signature ||
        getTimelineMeasurementSignature(scrollElement, useSharedSettings.getState().chatWidth) !==
          signature
      )
        return;
      const sizes = instance.getState().sizes;
      const measurements = [];
      const entries = entriesRef.current;
      const userAttachmentPaths = selectThreadUserAttachmentImagePaths(state, threadId);
      const embeddedReads = selectThreadEmbeddedImageReads(state, threadId);
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!;
        const isStable =
          entry.kind === "item"
            ? isRemountStableSnapshotItem(
                selectRuntimeItemById(state, threadId, entry.id),
                userAttachmentPaths,
                embeddedReads,
              )
            : entry.kind === "image_group" &&
              entry.itemIds.length > 0 &&
              entry.itemIds.every((id) =>
                isRemountStableSnapshotItem(
                  selectRuntimeItemById(state, threadId, id),
                  userAttachmentPaths,
                  embeddedReads,
                ),
              );
        if (!isStable) continue;
        const size = sizes.get(entry.id);
        if (size === undefined) continue;
        measurements.push({ key: entry.id, index, size });
        // One over-limit record lets the cache reject the whole snapshot without
        // allocating all measurements in a very large loaded transcript.
        if (measurements.length > MAX_TIMELINE_SNAPSHOT_ROWS) break;
      }
      writeTimelineMeasurements(threadId, signature, measurements);
    },
    [enabled, threadId, entriesRef],
  );
}

/**
 * Whether a completed row's measured height survives a remount unchanged, so its
 * cached measurement may be restored (see `writeTimelineMeasurements`, applied
 * via LegendList's `setItemSize`). A row type with local expand/collapse state
 * remounts collapsed (its `useState` dies with the fiber), so restoring an
 * expanded-state size would anchor the list to a stale height on first revisit
 * — the jump the snapshot cache exists to prevent. Tool-call groups, reasoning
 * ("Thought" toggle), user messages (clamped "Show more"), and every tool/
 * command/file/search accordion are therefore unstable; non-completed rows are
 * dropped too since their height keeps changing while the thread works in the
 * background.
 */
function isRemountStableSnapshotItem(
  item: RuntimeChatItem | undefined,
  userAttachmentPaths: ReadonlySet<string>,
  embeddedReads: EmbeddedImageReads,
): boolean {
  if (!item || item.state !== "completed") return false;
  switch (item.type) {
    case "assistant_message":
    case "plan":
    case "question_answer":
    case "provider_handoff":
    case "model_switch":
    case "error":
      return true;
    default:
      // Inline image cards have no disclosure; every other tool-like row renders
      // the collapsible accordion and remounts collapsed.
      return (
        isToolLikeItem(item) &&
        !embeddedReads.has(item.id) &&
        imageViewRendersInline(item.payload, userAttachmentPaths)
      );
  }
}
