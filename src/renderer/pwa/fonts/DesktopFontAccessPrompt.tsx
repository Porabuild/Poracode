import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Type, X } from "lucide-react";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PopoverSurface } from "@/renderer/components/common/PopoverSurface";
import { listInstalledFontFamilies } from "@/renderer/components/terminal/terminalFonts";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  declineDesktopFontAccessPrompt,
  hasDesktopFontAccessPromptBeenDeclined,
  queryDesktopFontPermission,
  supportsDesktopFontAccess,
} from "./localFontAccess";

export function DesktopFontAccessPrompt({
  deferred = false,
}: {
  readonly deferred?: boolean;
} = {}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const terminalFontFamily = useSharedSettings((state) => state.terminalFontFamily);
  const sharedSettingsHydrated = useSharedSettings((state) => state.sharedSettingsHydrated);
  // Only thread and experiment views dock a composer along the bottom edge;
  // on desktop draft views the composer is centered and the news line / release
  // note card occupy the lower slack, so lifting by 10rem covers them.
  const viewHasBottomComposer = useAppStore(
    (state) => state.view.kind === "thread" || state.view.kind === "experiment",
  );
  const [permission, setPermission] = useState<PermissionState | null | undefined>(undefined);
  const [permanentlyDeclined] = useState(() => hasDesktopFontAccessPromptBeenDeclined());
  const [dismissed, setDismissed] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const promptRef = useRef<HTMLDivElement>(null);

  const supported = supportsDesktopFontAccess();
  const shouldCheck =
    !compactLayout &&
    supported &&
    sharedSettingsHydrated &&
    !terminalFontFamily &&
    !permanentlyDeclined &&
    !deferred;

  useEffect(() => {
    if (!shouldCheck) return;
    let cancelled = false;
    void queryDesktopFontPermission().then((state) => {
      if (!cancelled) setPermission(state);
    });
    return () => {
      cancelled = true;
    };
  }, [shouldCheck]);

  const open =
    shouldCheck &&
    permission !== undefined &&
    permission !== "granted" &&
    permission !== "denied" &&
    !dismissed;

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (!promptRef.current?.contains(document.activeElement)) return;
      event.preventDefault();
      setDismissed(true);
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open]);

  if (!open) return null;

  async function requestDesktopFonts() {
    setRequesting(true);
    try {
      const families = await listInstalledFontFamilies();
      if (families.length > 0) {
        usePanelStore.getState().openSettingsSection("terminal", "terminal.terminalFontFamily");
      }
    } catch (error) {
      console.warn("[fonts] Desktop font access request failed", error);
    } finally {
      setRequesting(false);
      setDismissed(true);
    }
  }

  return createPortal(
    <PopoverSurface
      ref={promptRef}
      role="dialog"
      aria-labelledby="desktop-font-access-heading"
      aria-describedby="desktop-font-access-description"
      aria-modal="false"
      aria-live="polite"
      className={`m-page-edge-action fixed right-4 ${
        viewHasBottomComposer
          ? "bottom-[calc(10rem+env(safe-area-inset-bottom))]"
          : "bottom-[calc(1rem+env(safe-area-inset-bottom))]"
      } z-40 flex w-[380px] max-w-[calc(100vw-2rem)] flex-col gap-3 p-4`}
    >
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-soft-foreground">
          <Type className="size-4.5" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id="desktop-font-access-heading" className="text-sm font-medium text-foreground">
            <Trans>Use desktop fonts?</Trans>
          </h2>
          <p id="desktop-font-access-description" className="text-xs text-muted">
            <Trans>Poracode can list this computer's fonts in the terminal font picker.</Trans>
          </p>
        </div>
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={t`Close`}
          className="-mt-1 -mr-1 shrink-0"
          onPress={() => setDismissed(true)}
        >
          <X className="size-4" />
        </Button>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          onPress={() => {
            declineDesktopFontAccessPrompt();
            setDismissed(true);
          }}
        >
          <Trans>No thanks</Trans>
        </Button>
        <Button
          size="sm"
          variant="primary"
          isPending={requesting}
          onPress={() => void requestDesktopFonts()}
        >
          <Trans>Use desktop fonts</Trans>
        </Button>
      </div>
    </PopoverSurface>,
    document.body,
  );
}
