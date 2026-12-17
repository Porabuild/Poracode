import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type { AnchoredEndSpaceConfig, LegendListRef } from "@legendapp/list/react";
import { isVisibleUserPromptItem } from "@/shared/runtimeItemVisibility";
import { useAppStore } from "@/renderer/state/appStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import type { ChatScrollToPromptRequest } from "@/renderer/state/slices/viewSlice";
import type { ChatTimelineEntry } from "../chatPaneSelectors";
import { readCompactOverlayHeaderOffsetPx, writeChatEndSpaceSize } from "../chatScrollGeometry";

const PROMPT_SCROLL_DURATION_MS = 180;
const PROMPT_TOP_OFFSET_PX = 0;

function cancelAnimationFrameRef(frameRef: { current: number | null }): void {
  if (frameRef.current !== null) {
    cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }
}

function resolvePendingPromptId(
  entries: readonly ChatTimelineEntry[],
  items: Record<string, RuntimeChatItem> | undefined,
  request: ChatScrollToPromptRequest,
): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "item" && isVisibleUserPromptItem(items?.[entry.id])) {
      return request.existingPromptIds.has(entry.id) ? null : entry.id;
    }
  }
  return null;
}

function collectUnseenPromptIds(
  entries: readonly ChatTimelineEntry[],
  items: Record<string, RuntimeChatItem> | undefined,
  existingPromptIds: ReadonlySet<string>,
): string[] {
  const unseen: string[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "item" && isVisibleUserPromptItem(items?.[entry.id])) {
      if (existingPromptIds.has(entry.id)) break;
      unseen.push(entry.id);
    }
  }
  return unseen;
}

export function useNewPromptScroll({
  threadId,
  entries,
  listRef,
  onNewPrompt,
  onScrollWrite,
}: {
  threadId: string;
  entries: readonly ChatTimelineEntry[];
  listRef: RefObject<LegendListRef | null>;
  onNewPrompt: (() => void) | undefined;
  onScrollWrite: ((top: number) => void) | undefined;
}) {
  const request = useAppStore((state) => state.chatScrollToPromptRequests[threadId]);
  const bottomToken = useAppStore((state) => state.chatScrollToBottomTokens[threadId] ?? 0);
  const anchorId = useAppStore((state) => state.chatPromptAnchorIds[threadId] ?? null);
  const pendingPromptId = useAppStore((state) => {
    // Streaming updates still notify this selector. A settled transcript has
    // no prompt jump to resolve, so do not rescan its history for every delta.
    const activeRequest = state.chatScrollToPromptRequests[threadId];
    return activeRequest
      ? resolvePendingPromptId(entries, state.runtimeItemsByIdByThread[threadId], activeRequest)
      : null;
  });
  const seenRequestToken = useRef<number | undefined>(request?.token);
  const seenBottomToken = useRef(bottomToken);
  const pendingRequest = useRef(request);
  const pendingAnimation = useRef<string | null>(anchorId);
  const restoringAnchor = useRef(anchorId !== null);
  const animationFrame = useRef<number | null>(null);
  const anchorIndex = anchorId === null ? -1 : entries.findIndex((entry) => entry.id === anchorId);

  const cancelAnimation = useCallback(() => {
    pendingRequest.current = undefined;
    pendingAnimation.current = null;
    restoringAnchor.current = false;
    cancelAnimationFrameRef(animationFrame);
  }, []);

  // Run before request promotion so clearing/missing-anchor resets never wipe
  // a `pendingAnimation` that the request effect below sets in the same commit.
  useLayoutEffect(() => {
    if (anchorIndex >= 0) return;
    const hadActiveAnimation = animationFrame.current !== null;
    cancelAnimationFrameRef(animationFrame);
    if (anchorId === null) {
      pendingAnimation.current = null;
      restoringAnchor.current = false;
    } else if (hadActiveAnimation || pendingAnimation.current === anchorId) {
      pendingAnimation.current = anchorId;
    }
    writeChatEndSpaceSize(listRef.current?.getScrollableNode(), null);
  }, [anchorId, anchorIndex, listRef]);

  useLayoutEffect(() => {
    if (bottomToken !== seenBottomToken.current) {
      seenBottomToken.current = bottomToken;
      cancelAnimation();
    }
    if (request?.token !== seenRequestToken.current) {
      seenRequestToken.current = request?.token;
      cancelAnimation();
      pendingRequest.current = request;
    } else if (pendingRequest.current) {
      pendingRequest.current = request;
    }
    const activeRequest = pendingRequest.current;
    if (!activeRequest || !pendingPromptId) return;
    cancelAnimationFrameRef(animationFrame);
    restoringAnchor.current = false;
    pendingAnimation.current = pendingPromptId;
    let nextRequest: ChatScrollToPromptRequest | undefined;
    if (activeRequest.remaining > 1) {
      const unseenIds = collectUnseenPromptIds(
        entries,
        useAppStore.getState().runtimeItemsByIdByThread[threadId],
        activeRequest.existingPromptIds,
      );
      const remainingAfter = activeRequest.remaining - Math.max(1, unseenIds.length);
      if (remainingAfter > 0) {
        const existingPromptIds = new Set(activeRequest.existingPromptIds);
        for (const id of unseenIds) existingPromptIds.add(id);
        nextRequest = {
          token: activeRequest.token,
          existingPromptIds,
          remaining: remainingAfter,
        };
      }
    }
    seenRequestToken.current = nextRequest?.token;
    pendingRequest.current = nextRequest;
    useAppStore.setState((state) => {
      if (state.chatScrollToPromptRequests[threadId] !== request) return {};
      const requests = { ...state.chatScrollToPromptRequests };
      if (nextRequest) requests[threadId] = nextRequest;
      else delete requests[threadId];
      return {
        chatScrollToPromptRequests: requests,
        chatPromptAnchorIds: { ...state.chatPromptAnchorIds, [threadId]: pendingPromptId },
      };
    });
    writeChatEndSpaceSize(listRef.current?.getScrollableNode(), null);
    onNewPrompt?.();
  }, [
    request,
    bottomToken,
    pendingPromptId,
    entries,
    listRef,
    onNewPrompt,
    cancelAnimation,
    threadId,
  ]);

  useLayoutEffect(() => cancelAnimation, [cancelAnimation]);

  const anchoredEndSpace: AnchoredEndSpaceConfig | undefined =
    anchorIndex < 0
      ? undefined
      : {
          anchorIndex,
          anchorOffset: PROMPT_TOP_OFFSET_PX,
          onSizeChanged: (size) => {
            writeChatEndSpaceSize(listRef.current?.getScrollableNode(), size);
          },
          onReady: ({ anchorKey, size }) => {
            const element = listRef.current?.getScrollableNode();
            writeChatEndSpaceSize(element, size);
            if (!anchorKey || pendingAnimation.current !== anchorKey) return;
            pendingAnimation.current = null;
            if (restoringAnchor.current && size <= 0) {
              // The reply filled its space while the pane was away; show its tail.
              restoringAnchor.current = false;
              useAppStore.getState().clearChatPromptAnchor(threadId);
              return;
            }
            if (!element) return;
            onNewPrompt?.();
            const from = element.scrollTop;
            const topOffset = readCompactOverlayHeaderOffsetPx(element);
            const listHeaderHeight = Math.round(
              element
                .querySelector<HTMLElement>("[data-chat-compact-header]")
                ?.getBoundingClientRect().height ?? 0,
            );
            const reducedMotion =
              restoringAnchor.current ||
              window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            restoringAnchor.current = false;
            let startedAt: number | undefined;
            const step = (now: number) => {
              const position = listRef.current?.getState().positionByKey(anchorKey);
              if (position === undefined || !Number.isFinite(position)) {
                animationFrame.current = null;
                return;
              }
              if (startedAt === undefined) onNewPrompt?.();
              startedAt ??= now;
              const progress = reducedMotion
                ? 1
                : Math.min(1, (now - startedAt) / PROMPT_SCROLL_DURATION_MS);
              const target = Math.max(0, position + listHeaderHeight - topOffset);
              const top = from + (target - from) * (1 - (1 - progress) ** 3);
              element.scrollTop = top;
              onScrollWrite?.(element.scrollTop);
              animationFrame.current = progress < 1 ? requestAnimationFrame(step) : null;
            };
            cancelAnimationFrameRef(animationFrame);
            // The ready signal precedes the trailing-space DOM commit.
            animationFrame.current = requestAnimationFrame(step);
          },
        };

  return {
    anchoredEndSpace,
    anchorKey: anchorIndex >= 0 ? anchorId : null,
    newPromptReady: pendingPromptId !== null,
    cancelAnimation: () => {
      cancelAnimation();
      useAppStore.setState((state) => {
        if (!state.chatScrollToPromptRequests[threadId]) return state;
        const requests = { ...state.chatScrollToPromptRequests };
        delete requests[threadId];
        return { chatScrollToPromptRequests: requests };
      });
    },
  };
}
