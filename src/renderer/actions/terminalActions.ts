import { getBasename } from "@/shared/pathUtils";
import { buildWorktreeLocation } from "@/shared/worktree";
import { useAppStore } from "@/renderer/state/appStore";
import {
  isTerminalTabInScope,
  useDevTerminalStore,
  type DevTerminalTab,
} from "@/renderer/state/devTerminalStore";
import { useGlobalTerminalStore } from "@/renderer/state/globalTerminalStore";
import { isRightPanelHiddenForFocus, revealRightPanelTab } from "@/renderer/state/panelFocusScope";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  useSharedSettings,
  whenSharedSettingsHydrated,
} from "@/renderer/state/sharedSettingsStore";
import { useThreadOutputStore } from "@/renderer/state/threadOutputStore";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import {
  closeThreads,
  startShellWithToast,
  writeScriptToShellThenExitOnSuccess,
} from "@/renderer/utils/shellUtils";
import { closeAllPanels } from "./panelActions";

const actionRunTokens = new Map<string, symbol>();

/** Add and activate a new shell tab for the given project/worktree scope. */
export function createScopedTerminalTab(
  project: { id: string; name: string },
  worktreePath?: string,
): DevTerminalTab {
  const store = useDevTerminalStore.getState();
  const label = worktreePath ? getBasename(worktreePath) || project.name : project.name;
  const tab = store.addTab(project.id, label, worktreePath);
  store.setActiveTab(tab.id);
  return tab;
}

function applyTerminalPanel(
  projectId: string,
  worktreePath: string | undefined,
  options: { toggleCloseIfActive: boolean; newTab?: boolean; tabId?: string },
): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;

  const store = useDevTerminalStore.getState();
  const panelStore = usePanelStore.getState();
  const compactLayout = isCompactLayoutViewport();
  const isBottom = useSharedSettings.getState().terminalPosition === "bottom";

  if (options.toggleCloseIfActive) {
    const rightPanelTab = panelStore.rightPanelTab;
    const isSameTerminal =
      store.isOpen &&
      store.source === "project" &&
      store.activeProjectId === projectId &&
      (store.activeWorktreePath ?? undefined) === worktreePath;
    const terminalIsVisible = compactLayout
      ? panelStore.mobileUtilityPage === "terminal"
      : isBottom || (rightPanelTab === "terminal" && !isRightPanelHiddenForFocus());
    if (isSameTerminal && terminalIsVisible) {
      if (compactLayout) panelStore.closeMobileUtilityPage();
      else if (!isBottom) closeAllPanels();
      store.closePanel();
      return;
    }
  }

  if (worktreePath) {
    store.openWorktreePanel(projectId, worktreePath);
  } else {
    store.openPanel(projectId);
  }
  if (compactLayout) panelStore.openMobileUtilityPage("terminal");
  else if (!isBottom) panelStore.setRightPanelTab("terminal");
  revealRightPanelTab("terminal");

  if (options.tabId) {
    const targetTab = store.tabs.find(
      (t) => t.id === options.tabId && isTerminalTabInScope(t, projectId, worktreePath),
    );
    if (targetTab) {
      store.setActiveTab(targetTab.id);
      return;
    }
  }

  if (!options.newTab) {
    const existingTab = store.tabs.find((t) => isTerminalTabInScope(t, projectId, worktreePath));
    if (existingTab) {
      store.setActiveTab(existingTab.id);
      return;
    }
  }

  createScopedTerminalTab(project, worktreePath);
}

export function openTerminal(projectId: string): void {
  applyTerminalPanel(projectId, undefined, { toggleCloseIfActive: true });
}

export function openWorktreeTerminal(projectId: string, worktreePath: string): void {
  applyTerminalPanel(projectId, worktreePath, { toggleCloseIfActive: true });
}

export function showTerminalPanel(projectId: string, worktreePath?: string, tabId?: string): void {
  applyTerminalPanel(projectId, worktreePath, {
    toggleCloseIfActive: false,
    ...(tabId ? { tabId } : {}),
  });
}

/**
 * Show this scope's terminal panel on a new shell tab, like the panel's own
 * new-tab button. A scope without tabs gets its first tab from showing the
 * panel, so no second tab is added then.
 */
export function openNewTerminalTab(projectId: string, worktreePath?: string): void {
  applyTerminalPanel(projectId, worktreePath, { toggleCloseIfActive: false, newTab: true });
}

export function toggleGlobalTerminal(): void {
  const store = useDevTerminalStore.getState();
  const panel = usePanelStore.getState();
  const isBottom = useSharedSettings.getState().terminalPosition === "bottom";
  if (
    store.isOpen &&
    store.source === "global" &&
    (isBottom ||
      panel.rightPanelTab === "terminal" ||
      (panel.rightPanelSplit?.tab === "terminal" && !isRightPanelHiddenForFocus()))
  ) {
    hideGlobalTerminal();
    return;
  }
  useGlobalTerminalStore.getState().open();
  store.openGlobalPanel();
  if (!isBottom) panel.setRightPanelTab("terminal");
}

export function hideGlobalTerminal(): void {
  if (useSharedSettings.getState().terminalPosition === "right") {
    const panel = usePanelStore.getState();
    if (panel.rightPanelSplit?.tab === "terminal") {
      panel.setRightPanelSplit(null);
    } else if (panel.rightPanelTab === "terminal") {
      if (panel.rightPanelSplit) {
        panel.setRightPanelTab(panel.rightPanelSplit.tab);
        panel.setRightPanelSplit(null);
      } else {
        closeAllPanels();
      }
    }
  }
  useDevTerminalStore.getState().closePanel();
}

export function closeGlobalTerminalTab(tabId: string): void {
  const store = useGlobalTerminalStore.getState();
  if (!store.tabs.some((tab) => tab.id === tabId)) return;
  store.removeTab(tabId);
  if (
    useGlobalTerminalStore.getState().tabs.length === 0 &&
    useDevTerminalStore.getState().source === "global"
  ) {
    hideGlobalTerminal();
  }
}

export function runProjectAction(projectId: string, actionId: string, worktreePath?: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const action = project.scripts?.actions?.find((a) => a.id === actionId);
  if (!action) return;

  const location = worktreePath
    ? buildWorktreeLocation(project.location, worktreePath)
    : project.location;

  const store = useDevTerminalStore.getState();
  const tabLabel = action.name;
  const tab =
    store.tabs.find(
      (candidate) =>
        isTerminalTabInScope(candidate, projectId, worktreePath) &&
        candidate.runActionId === actionId,
    ) ?? store.addTab(projectId, tabLabel, worktreePath, actionId);
  store.setActiveTab(tab.id);
  store.markShellRunning(tab.id);
  useThreadOutputStore.getState().clearOutput(tab.id);
  const runToken = Symbol(tab.id);
  actionRunTokens.set(tab.id, runToken);

  // Decide panel visibility only once the authoritative settings are loaded —
  // right after launch the store still holds defaults (autoShowTerminalPanel:
  // true), which would open the panel for users who keep it hidden.
  void whenSharedSettingsHydrated().then(() => {
    if (!useSharedSettings.getState().autoShowTerminalPanel) return;
    if (worktreePath) {
      store.openWorktreePanel(projectId, worktreePath);
    } else {
      store.openPanel(projectId);
    }
    revealRightPanelTab("terminal");
    if (isCompactLayoutViewport()) {
      usePanelStore.getState().openMobileUtilityPage("terminal");
    }
  });

  void startShellWithToast(
    {
      shellId: tab.id,
      projectLocation: location,
      ...(worktreePath ? { worktreePath } : {}),
    },
    tabLabel,
  ).then((started) => {
    if (actionRunTokens.get(tab.id) !== runToken || started) return;
    actionRunTokens.delete(tab.id);
    useDevTerminalStore.getState().markShellExited(tab.id);
  });
  const markActionComplete = () => {
    if (actionRunTokens.get(tab.id) !== runToken) return;
    actionRunTokens.delete(tab.id);
    useDevTerminalStore.getState().markShellExited(tab.id);
    void closeThreads([tab.id]);
  };
  writeScriptToShellThenExitOnSuccess(
    tab.id,
    action.command,
    location.kind,
    markActionComplete,
    markActionComplete,
    project.remoteServerId,
    {
      onOutput: (output) => useThreadOutputStore.getState().appendOutput(tab.id, output),
      onReset: () => useThreadOutputStore.getState().clearOutput(tab.id),
    },
  );
}

export function stopProjectAction(
  projectId: string,
  actionId: string,
  worktreePath?: string,
): void {
  const store = useDevTerminalStore.getState();
  const tab = store.tabs.find(
    (candidate) =>
      isTerminalTabInScope(candidate, projectId, worktreePath) &&
      candidate.runActionId === actionId,
  );
  if (!tab) return;

  actionRunTokens.delete(tab.id);
  store.removeTab(tab.id);
  useThreadOutputStore.getState().clearOutput(tab.id);
  void closeThreads([tab.id]);
}
