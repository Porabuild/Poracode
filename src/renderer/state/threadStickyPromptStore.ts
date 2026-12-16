import { create } from "zustand";
import type {
  PromptChipSpec,
  PromptInlinePiece,
} from "@/renderer/components/promptChips/promptInlinePieces";

/** Active scrolled-past prompt published by a ChatPane for the thread header. */
export interface ThreadStickyPrompt {
  readonly itemId: string;
  readonly preview: string;
  /** Raw un-collapsed prompt text for copying, or null when nothing copyable exists. */
  readonly copyText?: string | null;
  readonly pieces: readonly PromptInlinePiece[];
  /** 1-based position when the thread has at least two prompts; otherwise null. */
  readonly promptNumber: number | null;
  /** Total prompt count when the thread has at least two prompts; otherwise null. */
  readonly totalPrompts: number | null;
  /** Scrolls the owning ChatPane back to this prompt. */
  readonly onScrollToPrompt: () => void;
}

export interface StoredStickyPrompt {
  readonly owner: symbol;
  readonly prompt: ThreadStickyPrompt;
  readonly animate: boolean;
}

interface ThreadStickyPromptState {
  entries: Readonly<Record<string, StoredStickyPrompt>>;
  setPrompt: (
    threadId: string,
    owner: symbol,
    prompt: ThreadStickyPrompt,
    options?: { animate?: boolean },
  ) => void;
  clearPrompt: (threadId: string, owner: symbol) => void;
}

function areChipSpecsEqual(a: PromptChipSpec, b: PromptChipSpec): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "command":
      return b.kind === "command" && a.command === b.command && a.skillName === b.skillName;
    case "skill":
      return (
        b.kind === "skill" &&
        a.name === b.name &&
        a.pluginId === b.pluginId &&
        a.pluginName === b.pluginName
      );
    case "diff_comment":
      return (
        b.kind === "diff_comment" &&
        a.block.path === b.block.path &&
        a.block.lineNumber === b.block.lineNumber &&
        a.block.side === b.block.side &&
        a.block.staged === b.block.staged &&
        a.block.body === b.block.body
      );
    case "mcp":
      return b.kind === "mcp" && a.name === b.name;
    case "thread":
      return b.kind === "thread" && a.threadId === b.threadId && a.title === b.title;
    case "file":
      return b.kind === "file" && a.path === b.path;
  }
}

export function areInlinePiecesEqual(
  a: readonly PromptInlinePiece[],
  b: readonly PromptInlinePiece[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left.kind !== right.kind || left.key !== right.key) return false;
    if (left.kind === "text" && right.kind === "text") {
      if (left.text !== right.text) return false;
    } else if (left.kind === "chip" && right.kind === "chip") {
      if (!areChipSpecsEqual(left.chip, right.chip)) return false;
    }
  }
  return true;
}

function arePromptsEqual(a: ThreadStickyPrompt, b: ThreadStickyPrompt): boolean {
  return (
    a.itemId === b.itemId &&
    a.preview === b.preview &&
    a.copyText === b.copyText &&
    a.promptNumber === b.promptNumber &&
    a.totalPrompts === b.totalPrompts &&
    a.onScrollToPrompt === b.onScrollToPrompt &&
    areInlinePiecesEqual(a.pieces, b.pieces)
  );
}

/**
 * Per-thread active scrolled-past prompt mirrored from `StickyPrompt` in
 * `ChatPane` to the thread pane header (`ThreadView` / `CompactThreadHeader`).
 */
export const useThreadStickyPromptStore = create<ThreadStickyPromptState>((set) => ({
  entries: {},
  setPrompt: (threadId, owner, prompt, options) => {
    const animate = options?.animate ?? true;
    set((state) => {
      const current = state.entries[threadId];
      if (
        current &&
        current.owner === owner &&
        current.animate === animate &&
        arePromptsEqual(current.prompt, prompt)
      ) {
        return {};
      }
      return {
        entries: {
          ...state.entries,
          [threadId]: { owner, prompt, animate },
        },
      };
    });
  },
  clearPrompt: (threadId, owner) =>
    set((state) => {
      const current = state.entries[threadId];
      if (!current || current.owner !== owner) return {};
      const entries = { ...state.entries };
      delete entries[threadId];
      return { entries };
    }),
}));

export function useThreadStickyPromptEntry(threadId: string): StoredStickyPrompt | null {
  return useThreadStickyPromptStore((state) => state.entries[threadId] ?? null);
}

export function useThreadStickyPrompt(threadId: string): ThreadStickyPrompt | null {
  return useThreadStickyPromptStore((state) => state.entries[threadId]?.prompt ?? null);
}
