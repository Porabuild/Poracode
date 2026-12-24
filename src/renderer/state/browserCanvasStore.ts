import { create } from "zustand";
import {
  EMPTY_CANVAS_HISTORY,
  type CanvasHistory,
} from "@/renderer/components/composer/imageCanvasHistory";
import type { LightboxImage } from "@/renderer/components/composer/lightboxTypes";
import { useBrowserPanelStore } from "./browserPanelStore";

/** A still of a page that is being drawn on, in the place of the page itself. */
export interface BrowserCanvas {
  readonly image: LightboxImage;
  /**
   * Screen size of one picture pixel in the page it was taken from, so the still
   * covers the page exactly. Left out where the page is shown fitted instead.
   */
  readonly displayScale?: number;
  readonly history: CanvasHistory;
  /** Whether the user is being asked about losing the drawing. */
  readonly isDiscardOpen: boolean;
}

interface BrowserCanvasState {
  /** By tab, so another tab can be used while a drawing waits on its own. */
  canvases: Readonly<Record<string, BrowserCanvas>>;
  open: (tabId: string, canvas: Pick<BrowserCanvas, "image" | "displayScale">) => void;
  setHistory: (tabId: string, history: CanvasHistory) => void;
  /** Leaves an untouched page at once, and asks first when a drawing would be lost. */
  requestClose: (tabId: string) => void;
  cancelClose: (tabId: string) => void;
  close: (tabId: string) => void;
}

/**
 * Drawings on browser pages. Only this window's memory holds them: a page can
 * show private data, so nothing is stored until the user attaches or saves it.
 */
export const useBrowserCanvasStore = create<BrowserCanvasState>((set, get) => {
  const update = (tabId: string, changes: Partial<BrowserCanvas>) =>
    set((state) => {
      const canvas = state.canvases[tabId];
      return canvas ? { canvases: { ...state.canvases, [tabId]: { ...canvas, ...changes } } } : {};
    });
  return {
    canvases: {},
    open: (tabId, canvas) =>
      set((state) => ({
        canvases: {
          ...state.canvases,
          [tabId]: { ...canvas, history: EMPTY_CANVAS_HISTORY, isDiscardOpen: false },
        },
      })),
    setHistory: (tabId, history) => update(tabId, { history }),
    requestClose: (tabId) => {
      const history = get().canvases[tabId]?.history;
      if (!history) return;
      if (history.marks.length === 0 && history.areas.length === 0) get().close(tabId);
      else update(tabId, { isDiscardOpen: true });
    },
    cancelClose: (tabId) => update(tabId, { isDiscardOpen: false }),
    close: (tabId) =>
      set((state) => {
        if (!state.canvases[tabId]) return {};
        const { [tabId]: _closed, ...canvases } = state.canvases;
        return { canvases };
      }),
  };
});

// A closed tab takes its drawing along. An owner that is only reconnecting has
// not reported its tabs yet (`initialized`), so its drawings are kept.
useBrowserPanelStore.subscribe(({ initialized, tabs, residentTabs }) => {
  const { canvases, close } = useBrowserCanvasStore.getState();
  if (!initialized) return;
  for (const tabId of Object.keys(canvases)) {
    if (![...tabs, ...residentTabs].some((tab) => tab.tabId === tabId)) close(tabId);
  }
});
