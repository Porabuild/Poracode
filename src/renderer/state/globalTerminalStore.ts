import { terminalTabTitle } from "./terminalTabTitle";
import { create } from "zustand";
import { readBridge } from "@/renderer/bridge";
import type { TerminalTab } from "@/renderer/state/devTerminalStore";
import {
  closeThreads,
  startDeferredPanelShell,
  wasShellStartedDeferred,
} from "@/renderer/utils/shellUtils";
import { forgetShellLaunch } from "@/renderer/utils/shellStartRegistry";
import type { ProjectLocation, TerminalSize } from "@/shared/contracts";

interface GlobalTerminalState {
  tabs: TerminalTab[];
  activeTabId: string | null;
  location: ProjectLocation | null;
  open: () => void;
  addTab: () => TerminalTab;
  setActiveTab: (tabId: string) => void;
  cycleTab: (direction: "next" | "previous") => void;
  updateTabTitle: (tabId: string, title: string) => void;
  splitTab: (tabId: string) => void;
  closeSplit: (tabId: string) => void;
  markMainShellExited: (tabId: string) => void;
  removeTab: (tabId: string) => void;
  ensureStarted: (shellId: string, size: TerminalSize) => Promise<void>;
}

export const useGlobalTerminalStore = create<GlobalTerminalState>((set, get) => {
  const starting = new Map<string, Promise<void>>();
  let loadingHome: Promise<ProjectLocation> | null = null;

  function ownsShell(id: string) {
    return get().tabs.some((tab) => (tab.id === id && !tab.mainExited) || tab.splitId === id);
  }

  function closeShell(id: string) {
    forgetShellLaunch(id);
    const pending = starting.get(id);
    // A close racing PTY startup must run after the supervisor creates it.
    if (pending) void pending.catch(() => undefined).then(() => closeThreads([id]));
    else void closeThreads([id]);
  }

  return {
    tabs: [],
    activeTabId: null,
    location: null,
    open: () => {
      if (get().tabs.length === 0) get().addTab();
    },
    addTab: () => {
      const tab: TerminalTab = {
        id: `shell:${crypto.randomUUID()}`,
        title: "~",
        createdAt: new Date().toISOString(),
      };
      set((state) => ({ tabs: [...state.tabs, tab], activeTabId: tab.id }));
      return tab;
    },
    setActiveTab: (tabId) => {
      const owner = get().tabs.find((tab) => tab.id === tabId || tab.splitId === tabId);
      if (owner && get().activeTabId !== owner.id) set({ activeTabId: owner.id });
    },
    cycleTab: (direction) => {
      const { tabs, activeTabId } = get();
      if (tabs.length < 2) return;
      const currentIndex = tabs.findIndex((tab) => tab.id === activeTabId);
      const base = currentIndex === -1 ? tabs.length - 1 : currentIndex;
      const delta = direction === "next" ? 1 : -1;
      const next = tabs[(base + delta + tabs.length) % tabs.length];
      if (next) set({ activeTabId: next.id });
    },
    updateTabTitle: (tabId, rawTitle) => {
      const title = terminalTabTitle(rawTitle);
      const owner = get().tabs.find((tab) => tab.id === tabId || tab.splitId === tabId);
      if (!owner || title === null) return;
      const key = owner.id === tabId ? "title" : "splitTitle";
      if (owner[key] === title) return;
      set((state) => ({
        tabs: state.tabs.map((tab) => (tab === owner ? { ...tab, [key]: title } : tab)),
      }));
    },
    splitTab: (tabId) => {
      const owner = get().tabs.find((tab) => tab.id === tabId);
      if (!owner || owner.splitId || owner.mainExited) return;
      const splitId = `shell:${crypto.randomUUID()}`;
      set((state) => ({
        tabs: state.tabs.map((tab) => (tab === owner ? { ...tab, splitId } : tab)),
        activeTabId: owner.id,
      }));
    },
    markMainShellExited: (tabId) => {
      const owner = get().tabs.find((tab) => tab.id === tabId);
      if (!owner?.splitId || owner.mainExited) return;
      forgetShellLaunch(tabId);
      set((state) => ({
        tabs: state.tabs.map((tab) => (tab === owner ? { ...tab, mainExited: true } : tab)),
      }));
    },
    closeSplit: (tabId) => {
      const owner = get().tabs.find((tab) => tab.id === tabId);
      if (!owner?.splitId || owner.mainExited) return;
      const { splitId, splitTitle: _title, ...main } = owner;
      set((state) => ({ tabs: state.tabs.map((tab) => (tab === owner ? main : tab)) }));
      closeShell(splitId);
    },
    removeTab: (tabId) => {
      const owner = get().tabs.find((tab) => tab.id === tabId);
      if (!owner) return;
      set((state) => {
        const tabs = state.tabs.filter((tab) => tab.id !== tabId);
        return {
          tabs,
          activeTabId: state.activeTabId === tabId ? (tabs.at(-1)?.id ?? null) : state.activeTabId,
        };
      });
      if (!owner.mainExited) closeShell(tabId);
      if (owner.splitId) closeShell(owner.splitId);
    },
    ensureStarted: (shellId, size) => {
      if (!ownsShell(shellId)) return Promise.resolve();
      const pending = starting.get(shellId);
      if (pending) return pending;
      if (wasShellStartedDeferred(shellId)) return Promise.resolve();

      const started = (async () => {
        let location = get().location;
        if (!location) {
          loadingHome ??= readBridge()
            .getHomeScopeLocation()
            .then((homeLocation) => {
              set({ location: homeLocation });
              return homeLocation;
            })
            .finally(() => {
              loadingHome = null;
            });
          location = await loadingHome;
        }
        if (!ownsShell(shellId)) return;
        await startDeferredPanelShell({
          shellId,
          projectLocation: location,
          startInHome: true,
          initialSize: size,
        });
      })().finally(() => {
        starting.delete(shellId);
      });
      starting.set(shellId, started);
      return started;
    },
  };
});
