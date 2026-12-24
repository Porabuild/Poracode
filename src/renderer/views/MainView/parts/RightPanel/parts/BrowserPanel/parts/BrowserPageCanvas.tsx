import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { useReturningComposerImageTarget } from "@/renderer/components/composer/composerImageTargets";
import { ImageCanvasEditor } from "@/renderer/components/composer/ImageCanvasEditor";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";
import { useBrowserCanvasStore, type BrowserCanvas } from "@/renderer/state/browserCanvasStore";
import { usePanelStore } from "@/renderer/state/panelStore";

/** Takes Escape before everything that was mounted earlier. */
function EscapeLayer(props: { onEscape: () => boolean }) {
  const onEscape = useEffectEvent(props.onEscape);
  useEffect(() => pushEscapeHandler(() => onEscape()), []);
  return null;
}

/** Draws on a still of the page, in the page's own place. The page goes on underneath. */
export function BrowserPageCanvas(props: { tabId: string; canvas: BrowserCanvas }) {
  const { t } = useLingui();
  const { tabId, canvas } = props;
  const compact = useCompactLayout();
  const returningComposer = useReturningComposerImageTarget();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const setHistory = useBrowserCanvasStore((state) => state.setHistory);
  const requestClose = useBrowserCanvasStore((state) => state.requestClose);
  const cancelClose = useBrowserCanvasStore((state) => state.cancelClose);
  const close = useBrowserCanvasStore((state) => state.close);

  const closeOnEscape = () => {
    const focused = document.activeElement;
    const isTyping =
      focused instanceof HTMLTextAreaElement && surfaceRef.current?.contains(focused);
    // The open field closes itself; a composer or terminal beside the browser keeps its Escape.
    if (isTyping) return false;
    if (focused && focused !== document.body && !focused.closest("[data-poracode-browser]"))
      return false;
    requestClose(tabId);
    return true;
  };
  const overlayOpen = usePanelStore((state) => state.browserOverlayOpen);
  const overlayMaximized = usePanelStore((state) => state.browserOverlayMaximized);

  return (
    <div
      ref={surfaceRef}
      tabIndex={-1}
      role="group"
      aria-label={t`Draw on page`}
      className="poracode-page-canvas"
      data-picture={canvas.displayScale === undefined ? "fitted" : "in-place"}
    >
      <EscapeLayer
        // Enlarging the browser adds a handler that closes the overlay; this one goes back on top.
        key={overlayOpen ? (overlayMaximized ? "fullscreen" : "drawer") : "docked"}
        onEscape={closeOnEscape}
      />
      <ImageCanvasEditor
        image={canvas.image}
        page={{ scale: canvas.displayScale, onClose: () => requestClose(tabId) }}
        // On a phone the browser is shown instead of the thread.
        awayComposer={compact ? returningComposer : undefined}
        history={canvas.history}
        onHistoryChange={(history) => setHistory(tabId, history)}
        onExit={() => close(tabId)}
        onAttached={() => {
          close(tabId);
          const panels = usePanelStore.getState();
          if (compact) panels.closeMobileUtilityPage();
          // The enlarged browser covers the composer, so nothing else would show it worked.
          else if (panels.browserOverlayOpen) toast.success(t`Attached browser selection.`);
        }}
      />
      <ConfirmDialog
        isOpen={canvas.isDiscardOpen}
        title={t`Discard drawing?`}
        body={t`What you drew on this page will be lost.`}
        confirmLabel={t`Discard drawing`}
        cancelLabel={t`Keep drawing`}
        onConfirm={() => close(tabId)}
        onClose={() => cancelClose(tabId)}
      />
    </div>
  );
}
