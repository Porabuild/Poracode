import { create } from "zustand";

interface ThreadSubAgentDockStore {
  dismissedByThread: Record<string, Record<string, true>>;
  dismiss: (threadId: string, itemId: string) => void;
  reset: (threadId: string) => void;
}

export const useThreadSubAgentDockStore = create<ThreadSubAgentDockStore>((set) => ({
  dismissedByThread: {},
  dismiss: (threadId, itemId) =>
    set((state) => {
      const current = state.dismissedByThread[threadId];
      if (current?.[itemId]) return state;
      return {
        dismissedByThread: {
          ...state.dismissedByThread,
          [threadId]: { ...(current ?? {}), [itemId]: true },
        },
      };
    }),
  reset: (threadId) =>
    set((state) => {
      if (!state.dismissedByThread[threadId]) return state;
      const next = { ...state.dismissedByThread };
      delete next[threadId];
      return { dismissedByThread: next };
    }),
}));
