import { useCallback } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/shallow";
import type { PromptSegment } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { isDraftPaneId, parseDraftProjectId } from "@/shared/paneId";
import { materializePickerAttachment } from "@/renderer/actions/browserAttachmentActions";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { buildSelectorPlainText, useBrowserAttachInbox } from "@/renderer/state/browserAttachInbox";
import {
  resolvePickDestination,
  resolveTerminalRouting,
  type PickDestination,
} from "@/renderer/state/pickDestination";
import {
  useBrowserPanelStore,
  type PendingPickerAttachment,
} from "@/renderer/state/browserPanelStore";

export interface PickerThreadTarget {
  threadId: string;
  title: string;
  /** True for a launched terminal-native thread the pick can be typed into. */
  canRouteToTerminal: boolean;
}

interface PickerOutcome {
  ok: boolean;
  cancelled: boolean;
  error?: string;
  needsThreadChoice?: boolean;
}

const PICKER_TEMP_THREAD_PREFIX = "picker-";

function draftTargetId(projectId: string): string {
  return `draft:${projectId}`;
}

function findActiveWebviewRect(tabId: string): DOMRect | null {
  const direct = document.querySelector<HTMLElement>(`webview[data-tab-id="${tabId}"]`);
  if (direct) {
    const r = direct.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return r;
  }
  for (const wv of document.querySelectorAll<HTMLElement>("webview")) {
    if (wv.getAttribute("data-tab-id") !== tabId) continue;
    const r = wv.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return r;
  }
  for (const wv of document.querySelectorAll<HTMLElement>("webview")) {
    const r = wv.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return r;
  }
  return null;
}

function anchorFromSelectedRect(
  tabId: string,
  selected: { x: number; y: number; width: number; height: number },
): { x: number; y: number } | null {
  const wvRect = findActiveWebviewRect(tabId);
  if (!wvRect) return null;
  return {
    x: wvRect.left + selected.x,
    y: wvRect.top + selected.y + selected.height,
  };
}

function resolveTargetThreadIds(): string[] {
  const state = useAppStore.getState();
  if (state.view.kind === "draft") return [draftTargetId(state.view.projectId)];
  if (state.view.kind !== "thread") return [];
  return [...state.view.panes];
}

function buildSelectionSegments(attachment: PendingPickerAttachment): {
  prompt: string;
  segments: PromptSegment[];
} {
  const selectorText = buildSelectorPlainText({
    selector: attachment.selector,
    sourceUrl: attachment.sourceUrl,
  });
  return {
    prompt: selectorText,
    segments: [
      {
        kind: "attachment",
        path: attachment.attachmentPath,
        mimeType: attachment.mimeType,
      },
      { kind: "text", content: selectorText },
    ],
  };
}

export function useElementPicker() {
  const { t } = useLingui();
  const activeTabId = useBrowserPanelStore((s) => s.activeTabId);
  const pickerActive = useBrowserPanelStore((s) => s.pickerActive);
  const setPickerActive = useBrowserPanelStore((s) => s.setPickerActive);
  const pendingPickerAttachment = useBrowserPanelStore((s) => s.pendingPickerAttachment);
  const setPendingPickerAttachment = useBrowserPanelStore((s) => s.setPendingPickerAttachment);
  const enqueueAttach = useBrowserAttachInbox((s) => s.enqueue);
  const targetThreadIds = useAppStore(
    useShallow((state) => {
      if (state.view.kind === "draft") return [draftTargetId(state.view.projectId)];
      if (state.view.kind !== "thread") return [];
      return [...state.view.panes];
    }),
  );
  const threads = useAppStore((s) => s.threads);
  const projects = useAppStore((s) => s.projects);
  const threadTargets: PickerThreadTarget[] = targetThreadIds.map((paneId) => {
    // `resolveTerminalRouting` is the single source for the presentation/draft
    // rule; it reads the live composer state on demand, so no subscription here.
    const canRouteToTerminal = resolveTerminalRouting(paneId).isCli;
    if (isDraftPaneId(paneId)) {
      const projectId = parseDraftProjectId(paneId);
      const projectName = projects.find((p) => p.id === projectId)?.name;
      return {
        threadId: paneId,
        title: projectName ? t`New thread — ${projectName}` : t`New thread`,
        canRouteToTerminal,
      };
    }
    const targetThread = threads.find((thread) => thread.id === paneId);
    return { threadId: paneId, title: targetThread?.title ?? t`Thread`, canRouteToTerminal };
  });

  const cancelPicker = useCallback(async (): Promise<PickerOutcome> => {
    try {
      await readBridge().browserCancelPicker();
    } catch {}
    setPickerActive(false);
    return { ok: true, cancelled: true };
  }, [setPickerActive]);

  const deliverPick = useCallback(
    async (threadId: string, destination: PickDestination, attachment: PendingPickerAttachment) => {
      let routedAttachment: PendingPickerAttachment;
      try {
        routedAttachment = await materializePickerAttachment(threadId, attachment);
      } catch (error) {
        const message = friendlyError(error);
        toast.danger(message);
        return message;
      }
      if (destination === "terminal") {
        const { prompt, segments } = buildSelectionSegments(routedAttachment);
        try {
          await readBridge().stageThreadInput({ threadId, prompt, segments });
          toast.success(t`Sent selection to terminal.`);
          return null;
        } catch (error) {
          // The PTY may not be ready (still launching, exited). Don't lose the
          // pick — drop it into the composer instead.
          console.error("[picker] failed to stage terminal input", error);
          enqueueAttach({ threadId, ...routedAttachment });
          toast.warning(t`Terminal not ready — added selection to composer.`);
          return null;
        }
      }
      enqueueAttach({ threadId, ...routedAttachment });
      toast.success(t`Attached browser selection.`);
      return null;
    },
    [enqueueAttach, t],
  );

  // Plain callback (no manual memo): the React Compiler owns memoization in
  // this repo, and hand-listing `deliverPick` here trips memo-dependencies
  // while omitting it trips exhaustive-deps. Always closes over the latest
  // `deliverPick`; only invoked from the toolbar's event handler.
  async function startPicker(): Promise<PickerOutcome> {
    if (pickerActive) {
      return await cancelPicker();
    }
    if (!activeTabId) {
      const error = t`No active browser tab`;
      toast.danger(error);
      return { ok: false, cancelled: false, error };
    }
    const targetIds = resolveTargetThreadIds();
    if (targetIds.length === 0) {
      const error = t`Open a thread first to attach to it.`;
      toast.danger(error);
      return { ok: false, cancelled: false, error };
    }
    setPendingPickerAttachment(null);
    setPickerActive(true);
    try {
      const tempThreadId = PICKER_TEMP_THREAD_PREFIX + crypto.randomUUID();
      const result = await readBridge().browserStartPicker({
        threadId: tempThreadId,
        tabId: activeTabId,
      });
      if (!result.ok) {
        const error = result.error ?? t`Picker failed`;
        toast.danger(error);
        return { ok: false, cancelled: false, error };
      }
      if (result.cancelled) {
        return { ok: true, cancelled: true };
      }
      if (
        !(result.attachmentPath && result.attachmentName && result.selector && result.sourceUrl)
      ) {
        const error = t`Picker returned no attachment`;
        toast.danger(error);
        return { ok: false, cancelled: false, error };
      }
      const anchor = result.rect ? anchorFromSelectedRect(activeTabId, result.rect) : null;
      const attachment: PendingPickerAttachment = {
        attachmentPath: result.attachmentPath,
        attachmentName: result.attachmentName,
        mimeType: result.mimeType ?? "image/png",
        selector: result.selector,
        sourceUrl: result.sourceUrl,
        ...(anchor ? { anchorX: anchor.x, anchorY: anchor.y } : {}),
      };
      if (targetIds.length === 1) {
        const threadId = targetIds[0]!;
        const destination = resolvePickDestination(threadId);
        if (destination !== "ask") {
          const error = await deliverPick(threadId, destination, attachment);
          if (error) return { ok: false, cancelled: false, error };
          return { ok: true, cancelled: false };
        }
      }
      setPendingPickerAttachment(attachment);
      return { ok: true, cancelled: false, needsThreadChoice: true };
    } finally {
      setPickerActive(false);
    }
  }

  const chooseTargetForPendingPick = useCallback(
    (threadId: string, destination: PickDestination) => {
      const pending = useBrowserPanelStore.getState().pendingPickerAttachment;
      if (!pending) return;
      setPendingPickerAttachment(null);
      void deliverPick(threadId, destination, pending);
    },
    [deliverPick, setPendingPickerAttachment],
  );

  const cancelPendingPick = useCallback(() => {
    setPendingPickerAttachment(null);
  }, [setPendingPickerAttachment]);

  return {
    pickerActive,
    startPicker,
    threadTargets,
    pendingPickerAttachment,
    chooseTargetForPendingPick,
    cancelPendingPick,
  };
}
