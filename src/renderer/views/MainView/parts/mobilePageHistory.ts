import { useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { AppView } from "@/shared/contracts";
import { isBrowserClientRuntime } from "@/renderer/clientRuntime";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { usePanelStore, type MobileUtilityPage } from "@/renderer/state/panelStore";
import {
  consumeTopMobileBackHandler,
  readMobileBackStackDepth,
  useMobileBackStackDepth,
} from "@/renderer/components/common/mobileSheetStack";
import { parsePushThreadPath } from "@/renderer/pwa/push/pushThreadDeepLink";

const LEGACY_HISTORY_KEY = "__poracodeMobilePage";
const NAV_HISTORY_KEY = "__poracodeMobileNav";

interface MobileNavHistoryMarker {
  readonly sessionId: string;
  readonly depth: number;
  readonly seq: number;
}

type CompactViewEntry =
  | { readonly kind: "home" }
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "draft"; readonly projectId: string }
  | { readonly kind: "experiment"; readonly experimentId: string; readonly projectId: string }
  | { readonly kind: "pullRequests" }
  | { readonly kind: "schedules" };

function createSessionId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `mnav-${Math.random().toString(36).slice(2)}`;
}

function readHistoryObject(): Record<string, unknown> {
  const state: unknown = window.history.state;
  return state !== null && typeof state === "object" ? (state as Record<string, unknown>) : {};
}

function cleanHistoryObject(): Record<string, unknown> {
  const next = { ...readHistoryObject() };
  delete next[LEGACY_HISTORY_KEY];
  delete next[NAV_HISTORY_KEY];
  return next;
}

function readNavMarker(): MobileNavHistoryMarker | null {
  const candidate = readHistoryObject()[NAV_HISTORY_KEY];
  if (candidate === null || typeof candidate !== "object") return null;
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    typeof record.depth !== "number" ||
    !Number.isFinite(record.depth) ||
    record.depth < 0 ||
    typeof record.seq !== "number"
  ) {
    return null;
  }
  return {
    sessionId: record.sessionId,
    depth: Math.floor(record.depth),
    seq: record.seq,
  };
}

function compactViewFromAppState(view: AppView, focusedPaneId: string | null): CompactViewEntry {
  if (view.kind === "thread") {
    const threadId =
      focusedPaneId && view.panes.includes(focusedPaneId) ? focusedPaneId : view.panes[0];
    if (threadId) return { kind: "thread", threadId };
    return { kind: "home" };
  }
  if (view.kind === "draft") return { kind: "draft", projectId: view.projectId };
  if (view.kind === "experiment") {
    return { kind: "experiment", experimentId: view.experimentId, projectId: view.projectId };
  }
  if (view.kind === "pullRequests") return { kind: "pullRequests" };
  if (view.kind === "schedules") return { kind: "schedules" };
  return { kind: "home" };
}

function computeCanonicalStateFromInputs(input: {
  readonly view: AppView;
  readonly focusedPaneId: string | null;
  readonly page: MobileUtilityPage | null;
  readonly subagentStackLen: number;
  readonly subagentThreadId: string | undefined;
  readonly subagentParentItemId: string | undefined;
  readonly backStackDepth: number;
}): {
  readonly logicalDepth: number;
  readonly routeKey: string;
} {
  const compactView = compactViewFromAppState(input.view, input.focusedPaneId);
  const { page, subagentStackLen, subagentThreadId, subagentParentItemId, backStackDepth } = input;
  const baseDepth = compactView.kind === "home" ? 0 : 1;
  const pageDepth = page !== null ? 1 : 0;
  const subagentStackDepth = page === "subagent" ? subagentStackLen : 0;
  const logicalDepth = baseDepth + pageDepth + subagentStackDepth + backStackDepth;

  let viewKey = "home";
  if (compactView.kind === "thread") viewKey = `thread:${compactView.threadId}`;
  else if (compactView.kind === "draft") viewKey = `draft:${compactView.projectId}`;
  else if (compactView.kind === "experiment") viewKey = `experiment:${compactView.experimentId}`;
  else if (compactView.kind === "pullRequests") viewKey = "view:pullRequests";
  else if (compactView.kind === "schedules") viewKey = "view:schedules";

  const pageKey =
    page === "subagent" && subagentThreadId && subagentParentItemId
      ? `page:subagent:${subagentThreadId}:${subagentParentItemId}:${subagentStackDepth}`
      : page !== null
        ? `page:${page}`
        : "";

  return {
    logicalDepth,
    routeKey: `${viewKey}|${pageKey}|s:${backStackDepth}|d:${logicalDepth}`,
  };
}

function computeCanonicalState(backStackDepth = readMobileBackStackDepth()): {
  readonly logicalDepth: number;
  readonly routeKey: string;
} {
  const app = useAppStore.getState();
  const panel = usePanelStore.getState();
  return computeCanonicalStateFromInputs({
    view: app.view,
    focusedPaneId: app.focusedPaneId,
    page: panel.mobileUtilityPage,
    subagentStackLen: panel.subAgentHistoryStack.length,
    subagentThreadId: panel.subAgentPanelContext?.threadId,
    subagentParentItemId: panel.subAgentPanelContext?.parentItemId,
    backStackDepth,
  });
}

function writeHistoryMarker(
  sessionIdRef: { current: string | null },
  seqRef: { current: number },
  browserDepthRef: { current: number },
  mode: "replace" | "push",
  depth: number,
): void {
  if (!sessionIdRef.current) sessionIdRef.current = createSessionId();
  seqRef.current += 1;
  const marker: MobileNavHistoryMarker = {
    sessionId: sessionIdRef.current,
    depth,
    seq: seqRef.current,
  };
  const nextState = { ...cleanHistoryObject(), [NAV_HISTORY_KEY]: marker };
  if (mode === "replace") {
    window.history.replaceState(nextState, "");
  } else {
    window.history.pushState(nextState, "");
  }
  browserDepthRef.current = depth;
}

/**
 * Deterministic one-step app-level Back navigation for compact mobile layouts.
 * Returns `false` only when already at root `Home` with no open overlays/pages.
 */
export function navigateBackMobilePage(): boolean {
  if (consumeTopMobileBackHandler()) return true;

  const panel = usePanelStore.getState();
  if (panel.mobileUtilityPage === "subagent" && panel.popSubAgentPanelContext()) {
    return true;
  }

  if (panel.mobileUtilityPage !== null) {
    const leavingPage = panel.mobileUtilityPage;
    if (leavingPage === "terminal") {
      useDevTerminalStore.getState().closePanel();
    }
    panel.closeMobileUtilityPage();
    if (leavingPage === "workspace") {
      usePanelStore.setState({
        gitOverlayOpen: false,
        gitReviewContext: null,
        filesPanelContext: null,
      });
    } else if (leavingPage === "githubActions") {
      usePanelStore.setState({ githubActionsContext: null });
    }
    return true;
  }

  const app = useAppStore.getState();
  if (app.view.kind !== "home") {
    app.openHome();
    return true;
  }

  return false;
}

function clearCompactTransientOverlays(): void {
  const panel = usePanelStore.getState();
  if (panel.mobileUtilityPage === "terminal") {
    useDevTerminalStore.getState().closePanel();
  }
  usePanelStore.setState({
    mobileUtilityPage: null,
    settingsOpen: false,
    settingsSection: null,
    gitOverlayOpen: false,
    pullRequestsOverlayOpen: false,
    automationsOverlayOpen: false,
    prReviewContext: null,
    subAgentPanelOpen: false,
    subAgentPanelContext: null,
    subAgentHistoryStack: [],
    projectSettingsId: null,
    projectSettingsSection: null,
    githubActionsContext: null,
  });
}

/**
 * Canonical mobile PWA navigation and browser swipe-back controller.
 *
 * 1. Cold start / reload / SW update on compact mobile browser runtimes
 *    returns cleanly to Home (preserving only explicit push `/thread/<id>`
 *    deep links and `?pair=` onboarding) instead of replaying stale history.
 * 2. Lateral switches (`Thread A -> Thread B`) replace the active depth level
 *    instead of accumulating thread breadcrumbs.
 * 3. Browser edge swipe-back (`popstate`) executes deterministic `navigateBackMobilePage()`
 *    steps through sheets, dialogs, nested settings/PR/subagent levels, utility
 *    pages, and threads back to Home, preventing browser Forward from resurrecting
 *    dismissed state.
 */
export function useMobilePageHistory(compactLayout: boolean): void {
  const page = usePanelStore((state) => state.mobileUtilityPage);
  const subagentStackLen = usePanelStore((state) => state.subAgentHistoryStack.length);
  const subagentThreadId = usePanelStore((state) => state.subAgentPanelContext?.threadId);
  const subagentParentItemId = usePanelStore((state) => state.subAgentPanelContext?.parentItemId);
  const appView = useAppStore((state) => state.view);
  const focusedPaneId = useAppStore((state) => state.focusedPaneId);
  const backStackDepth = useMobileBackStackDepth();

  const sessionIdRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const browserDepthRef = useRef(0);
  const canonicalDepthRef = useRef(0);
  const lastRouteKeyRef = useRef<string>("");
  const stalePreResetRouteKeyRef = useRef<string | null>(null);
  const programmaticBackRef = useRef<{
    targetDepth: number;
    displacedByPush: boolean;
    timer: number | null;
  } | null>(null);
  const initializedRef = useRef(false);
  const sawNonCompactMountRef = useRef(false);

  const { logicalDepth: currentLogicalDepth, routeKey: currentRouteKey } =
    computeCanonicalStateFromInputs({
      view: appView,
      focusedPaneId,
      page,
      subagentStackLen,
      subagentThreadId,
      subagentParentItemId,
      backStackDepth,
    });

  useLayoutEffect(() => {
    if (!compactLayout) {
      sawNonCompactMountRef.current = true;
      initializedRef.current = false;
      return;
    }

    const beforeResetRouteKey = computeCanonicalState().routeKey;
    const isPushDeepLink = parsePushThreadPath(window.location.pathname) !== null;
    if (!sawNonCompactMountRef.current && !isPushDeepLink) {
      clearCompactTransientOverlays();
      if (isBrowserClientRuntime() && useAppStore.getState().view.kind !== "home") {
        useAppStore.getState().openHome();
      }
    }

    sessionIdRef.current = createSessionId();
    const { logicalDepth, routeKey } = computeCanonicalState();
    canonicalDepthRef.current = logicalDepth;
    lastRouteKeyRef.current = routeKey;
    stalePreResetRouteKeyRef.current =
      routeKey !== beforeResetRouteKey ? beforeResetRouteKey : null;
    initializedRef.current = true;

    // Seed clean root at depth 0, then build canonical entries up to
    // logicalDepth (for example when resizing from an open desktop thread).
    writeHistoryMarker(sessionIdRef, seqRef, browserDepthRef, "replace", 0);
    for (let depth = 1; depth <= logicalDepth; depth += 1) {
      writeHistoryMarker(sessionIdRef, seqRef, browserDepthRef, "push", depth);
    }
  }, [compactLayout]);

  useEffect(() => {
    if (!compactLayout) return;
    const onPopState = () => {
      if (!initializedRef.current) return;
      const sessionId = sessionIdRef.current;
      const marker = readNavMarker();
      const incomingDepth = marker !== null && marker.sessionId === sessionId ? marker.depth : 0;
      const currentCanonicalDepth = canonicalDepthRef.current;
      browserDepthRef.current = incomingDepth;

      const pendingBack = programmaticBackRef.current;
      if (pendingBack) {
        if (pendingBack.timer !== null) window.clearTimeout(pendingBack.timer);
        programmaticBackRef.current = null;
        if (pendingBack.displacedByPush && incomingDepth === pendingBack.targetDepth) {
          for (let d = incomingDepth + 1; d <= currentCanonicalDepth; d += 1) {
            writeHistoryMarker(sessionIdRef, seqRef, browserDepthRef, "push", d);
          }
          return;
        }
      }

      // Programmatic depth sync calls history.back()/go(delta) after React has
      // already reduced canonicalDepth. When that popstate arrives, depths match.
      if (incomingDepth === currentCanonicalDepth) return;

      // Disallow browser Forward past canonical app state: snap history back.
      if (incomingDepth > currentCanonicalDepth) {
        const delta = currentCanonicalDepth - incomingDepth;
        browserDepthRef.current = currentCanonicalDepth;
        if (delta !== 0) window.history.go(delta);
        return;
      }

      // User swiped / tapped browser Back from currentCanonicalDepth down to
      // incomingDepth: step app state back deterministically step-by-step.
      const steps = currentCanonicalDepth - incomingDepth;
      let stoppedEarly = false;
      for (let i = 0; i < steps; i += 1) {
        let stepped = false;
        flushSync(() => {
          stepped = navigateBackMobilePage();
        });
        if (!stepped) {
          stoppedEarly = true;
          break;
        }
      }

      const nextCanonical = computeCanonicalState();
      canonicalDepthRef.current = nextCanonical.logicalDepth;
      lastRouteKeyRef.current = nextCanonical.routeKey;

      if (stoppedEarly || nextCanonical.logicalDepth > incomingDepth) {
        // A vetoed Back (e.g. cancelled dirty-buffer confirmation prompt) or
        // depth mismatch restores protective history entries up to logicalDepth.
        for (let d = incomingDepth + 1; d <= nextCanonical.logicalDepth; d += 1) {
          writeHistoryMarker(sessionIdRef, seqRef, browserDepthRef, "push", d);
        }
      }
    };

    window.addEventListener("popstate", onPopState);
    return () => {
      if (programmaticBackRef.current?.timer != null) {
        window.clearTimeout(programmaticBackRef.current.timer);
      }
      programmaticBackRef.current = null;
      window.removeEventListener("popstate", onPopState);
    };
  }, [compactLayout]);

  useEffect(() => {
    if (!compactLayout) {
      if (page !== null) usePanelStore.setState({ mobileUtilityPage: null });
      return;
    }
    if (!initializedRef.current) return;
    if (stalePreResetRouteKeyRef.current !== null) {
      if (currentRouteKey === stalePreResetRouteKeyRef.current) return;
      stalePreResetRouteKeyRef.current = null;
    }

    canonicalDepthRef.current = currentLogicalDepth;
    const browserDepth = browserDepthRef.current;

    if (currentLogicalDepth > browserDepth) {
      if (programmaticBackRef.current) {
        programmaticBackRef.current.displacedByPush = true;
      }
      lastRouteKeyRef.current = currentRouteKey;
      for (let d = browserDepth + 1; d <= currentLogicalDepth; d += 1) {
        writeHistoryMarker(sessionIdRef, seqRef, browserDepthRef, "push", d);
      }
      return;
    }

    if (currentLogicalDepth < browserDepth) {
      lastRouteKeyRef.current = currentRouteKey;
      const delta = currentLogicalDepth - browserDepth;
      browserDepthRef.current = currentLogicalDepth;
      if (programmaticBackRef.current?.timer != null) {
        window.clearTimeout(programmaticBackRef.current.timer);
      }
      const timer = window.setTimeout(() => {
        programmaticBackRef.current = null;
      }, 250);
      programmaticBackRef.current = {
        targetDepth: currentLogicalDepth,
        displacedByPush: false,
        timer,
      };
      if (delta === -1) {
        window.history.back();
      } else {
        window.history.go(delta);
      }
      return;
    }

    // Same depth (`currentLogicalDepth === browserDepth`): replace current slot
    // only when the canonical route changed (e.g. Thread A -> Thread B), leaving
    // root history untouched beyond its initial marker.
    if (currentRouteKey !== lastRouteKeyRef.current) {
      lastRouteKeyRef.current = currentRouteKey;
      writeHistoryMarker(sessionIdRef, seqRef, browserDepthRef, "replace", currentLogicalDepth);
    }
  }, [compactLayout, currentLogicalDepth, currentRouteKey, page]);
}
