import { useEffect, useState } from "react";
import type { ThreadStickyPrompt } from "@/renderer/state/threadStickyPromptStore";

const SWAP_SETTLE_MS = 220;

export type SwapDirection = "up" | "down";

export type HeaderSnapshot =
  | {
      readonly kind: "title";
      readonly key: "title";
      readonly threadId: string;
      readonly title: string;
    }
  | {
      readonly kind: "prompt";
      readonly key: string;
      readonly threadId: string;
      readonly prompt: ThreadStickyPrompt;
    };

function buildHeaderSnapshot(
  threadId: string,
  threadTitle: string,
  activePrompt: ThreadStickyPrompt | null,
  disabled: boolean,
): HeaderSnapshot {
  if (disabled || activePrompt === null) {
    return { kind: "title", key: "title", threadId, title: threadTitle };
  }
  return {
    kind: "prompt",
    key: `prompt:${activePrompt.itemId}`,
    threadId,
    prompt: activePrompt,
  };
}

function isSameHeaderContent(a: HeaderSnapshot, b: HeaderSnapshot): boolean {
  if (a.kind !== b.kind || a.threadId !== b.threadId || a.key !== b.key) return false;
  if (a.kind === "title" && b.kind === "title") return a.title === b.title;
  if (a.kind === "prompt" && b.kind === "prompt") return a.prompt === b.prompt;
  return false;
}

function resolveSwapDirection(prev: HeaderSnapshot, next: HeaderSnapshot): SwapDirection {
  if (prev.kind === "title" && next.kind === "prompt") return "up";
  if (prev.kind === "prompt" && next.kind === "title") return "down";
  if (prev.kind === "prompt" && next.kind === "prompt") {
    const prevOrder = prev.prompt.promptNumber ?? 0;
    const nextOrder = next.prompt.promptNumber ?? 0;
    return nextOrder < prevOrder ? "down" : "up";
  }
  return "up";
}

export function swapEnterClass(direction: SwapDirection | null): string {
  if (direction === "up") return "poracode-header-swap-in-up";
  if (direction === "down") return "poracode-header-swap-in-down";
  return "";
}

export function swapExitClass(direction: SwapDirection | null): string {
  if (direction === "up") return "poracode-header-swap-out-up";
  if (direction === "down") return "poracode-header-swap-out-down";
  return "";
}

/** Tracks directional enter/exit state across thread title and prompt swaps. */
export function useHeaderSwapTransition(
  threadId: string,
  threadTitle: string,
  activePrompt: ThreadStickyPrompt | null,
  disabled = false,
  animate = true,
) {
  const current = buildHeaderSnapshot(threadId, threadTitle, activePrompt, disabled);
  const [transition, setTransition] = useState<{
    last: HeaderSnapshot;
    outgoing: HeaderSnapshot | null;
    direction: SwapDirection | null;
    step: number;
  }>({
    last: current,
    outgoing: null,
    direction: null,
    step: 0,
  });

  if (transition.last.threadId !== current.threadId || disabled || !animate) {
    if (
      transition.outgoing !== null ||
      transition.direction !== null ||
      !isSameHeaderContent(transition.last, current)
    ) {
      setTransition({
        last: current,
        outgoing: null,
        direction: null,
        step: transition.step,
      });
    }
  } else if (transition.last.key !== current.key) {
    const direction = resolveSwapDirection(transition.last, current);
    setTransition({
      last: current,
      outgoing: transition.last,
      direction,
      step: transition.step + 1,
    });
  } else if (!isSameHeaderContent(transition.last, current)) {
    setTransition({
      ...transition,
      last: current,
    });
  }

  useEffect(() => {
    if (transition.outgoing === null && transition.direction === null) return;
    const timer = window.setTimeout(() => {
      setTransition((state) =>
        state.outgoing === null && state.direction === null
          ? state
          : { ...state, outgoing: null, direction: null },
      );
    }, SWAP_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [transition.outgoing, transition.direction]);

  return {
    outgoing: transition.outgoing,
    direction: transition.direction,
    step: transition.step,
  };
}
