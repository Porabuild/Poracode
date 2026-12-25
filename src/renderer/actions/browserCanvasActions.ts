import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { readBridge } from "@/renderer/bridge";
import { useBrowserMirrorStore } from "@/renderer/browser/browserMirror";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { i18n } from "@/renderer/i18n/i18n";
import { useBrowserCanvasStore } from "@/renderer/state/browserCanvasStore";
import { useBrowserFindStore } from "@/renderer/state/browserFindStore";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { runRendererAction } from "@/renderer/state/rendererActionStore";

export const BROWSER_CANVAS_ACTION_KEY = "browser:canvas";

/** The visible part of a tab. A client without the native view has its last mirrored frame. */
async function captureTab(tabId: string): Promise<string | null> {
  if (hasClientCapability("nativeBrowserWebContents"))
    return (await readBridge().browserCapturePreview({ tabId })).dataUrl;
  const { frame } = useBrowserMirrorStore.getState();
  return frame?.tabId === tabId ? frame.dataUrl : null;
}

/**
 * Freezes the active browser tab to draw on it in place. The still stays in this
 * window's memory until the user copies, saves or attaches it.
 */
export async function openBrowserCanvas(): Promise<void> {
  const { activeTabId } = useBrowserPanelStore.getState();
  const findTab = () =>
    useBrowserPanelStore.getState().tabs.find(({ tabId }) => tabId === activeTabId);
  const captured = findTab();
  if (!captured || captured.internalPage) return;
  const src = await runRendererAction(BROWSER_CANVAS_ACTION_KEY, () =>
    captureTab(captured.tabId),
  ).catch(() => null);
  // The page may have changed, or the tab closed, during the capture.
  const tab = findTab();
  if (!tab || tab.internalPage) return;
  if (!src) {
    toast.danger(i18n._(msg`Unable to capture this page.`));
    return;
  }
  const host = URL.canParse(tab.url) ? new URL(tab.url).hostname : "";
  // The native view fills the panel at device pixels. An emulated device and a
  // mirrored page are shown scaled to fit.
  const fillsPanel = hasClientCapability("nativeBrowserWebContents") && !tab.deviceEmulation;
  useBrowserFindStore.getState().close();
  useBrowserCanvasStore.getState().open(tab.tabId, {
    image: {
      src,
      alt: tab.title || tab.url,
      fileName: `${host || "page"}.png`,
      ...(host ? { sourceUrl: tab.url } : {}),
    },
    ...(fillsPanel ? { displayScale: 1 / window.devicePixelRatio } : {}),
  });
}
