import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { useEffect, useState } from "react";
import { Button, Checkbox, Modal, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Cookie, KeyRound, ShieldAlert } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { readBridge } from "@/renderer/bridge";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import { useBrowserImportStore } from "@/renderer/state/browserImportStore";
import type { BrowserImportSourceInfo } from "@/shared/ipc";

export function BrowserImportModal() {
  const open = useBrowserImportStore((state) => state.open);
  return open ? <OpenBrowserImportModal /> : null;
}

function OpenBrowserImportModal() {
  const { t } = useLingui();
  const setOpen = useBrowserImportStore((state) => state.setOpen);
  const [sources, setSources] = useState<BrowserImportSourceInfo[]>([]);
  const [sourceId, setSourceId] = useState("");
  const [passwords, setPasswords] = useState(true);
  const [cookies, setCookies] = useState(true);
  const [acknowledgeProtectedData, setAcknowledgeProtectedData] = useState(false);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    readBridge()
      .browserListImportSources()
      .then((items) => {
        if (cancelled) return;
        setSources(items);
        const first = items[0];
        setSourceId(first?.id ?? "");
        setPasswords(first?.supportsPasswords === true);
        setCookies(first?.supportsCookies === true);
      })
      .catch(() => {
        if (!cancelled) toast.danger(t`Unable to find browser data to import.`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  const selectedSource = sources.find((source) => source.id === sourceId);
  const needsProtectedDataAcknowledgement =
    selectedSource?.hasAppBoundData === true && (passwords || cookies);
  const canImport =
    !!selectedSource &&
    ((passwords && selectedSource.supportsPasswords) ||
      (cookies && selectedSource.supportsCookies)) &&
    (!needsProtectedDataAcknowledgement || acknowledgeProtectedData);
  const sourceOptions = sources.map((source) => ({
    id: source.id,
    label: `${source.browserLabel} — ${source.profileLabel}`,
  }));

  function selectSource(id: string) {
    const source = sources.find((item) => item.id === id);
    setSourceId(id);
    setPasswords(source?.supportsPasswords === true);
    setCookies(source?.supportsCookies === true);
    setAcknowledgeProtectedData(false);
  }

  async function importData() {
    if (!selectedSource || !canImport) return;
    setImporting(true);
    try {
      const result = await readBridge().browserImportData({
        sourceId: selectedSource.id,
        passwords: passwords && selectedSource.supportsPasswords,
        cookies: cookies && selectedSource.supportsCookies,
        acknowledgeProtectedData,
      });
      if (result.passwordsImported + result.cookiesImported === 0) {
        if (result.protectedItemsSkipped > 0)
          toast.warning(
            t`Some browser data was skipped. Protected items skipped: ${result.protectedItemsSkipped}.`,
          );
        else toast.danger(t`Unable to import browser data.`);
        return;
      }
      toast.success(
        t`Imported passwords: ${result.passwordsImported}. Imported cookies: ${result.cookiesImported}.`,
      );
      const skipped = result.passwordsSkipped + result.cookiesSkipped;
      if (skipped > 0 || result.errors.length > 0) {
        toast.warning(
          t`Some browser data was skipped. Protected items skipped: ${result.protectedItemsSkipped}.`,
        );
      }
      setOpen(false);
    } catch {
      toast.danger(t`Unable to import browser data.`);
    } finally {
      setImporting(false);
    }
  }

  return (
    <Modal.Backdrop
      isOpen
      variant="opaque"
      className="z-[1100] bg-black/60"
      onOpenChange={(nextOpen) => !nextOpen && !importing && setOpen(false)}
    >
      <Modal.Container placement="center" size="sm">
        <Modal.Dialog className="sm:max-w-[480px]">
          <Modal.CloseTrigger isDisabled={importing} />
          <Modal.Header>
            <Modal.Heading>
              <Trans>Import from your browser</Trans>
            </Modal.Heading>
            <p className="mt-0.5 text-xs text-muted">
              <Trans>Choose data to bring over to the built-in browser.</Trans>
            </p>
          </Modal.Header>
          <Modal.Body className="gap-3 p-4">
            <p className="text-xs text-muted">
              <Trans>
                Close the source browser before importing. On macOS, allow access to its Safe
                Storage key when Keychain asks.
              </Trans>
            </p>
            {loading ? (
              <div className="flex min-h-32 items-center justify-center gap-2 text-sm text-muted">
                <PixelLoader size="sm" aria-hidden />
                <Trans>Looking for browser profiles…</Trans>
              </div>
            ) : sources.length === 0 ? (
              <ContentSurface className="p-4 text-sm text-muted">
                <Trans>No supported browser profiles were found on this device.</Trans>
              </ContentSurface>
            ) : (
              <>
                <Select
                  aria-label={t`Import source`}
                  label={t`From`}
                  options={sourceOptions}
                  value={sourceId}
                  onChange={selectSource}
                />

                <ContentSurface className="overflow-hidden">
                  <div className="flex items-center gap-3 px-3 py-2.5">
                    <KeyRound className="size-4 shrink-0 text-muted" />
                    <span className="flex-1 text-sm font-medium">
                      <Trans>Passwords</Trans>
                    </span>
                    <ToggleSwitch
                      aria-label={t`Import passwords`}
                      isSelected={passwords}
                      isDisabled={!selectedSource?.supportsPasswords}
                      onChange={setPasswords}
                    />
                  </div>
                  <div className="flex items-center gap-3 border-t border-border px-3 py-2.5">
                    <Cookie className="size-4 shrink-0 text-muted" />
                    <span className="flex-1 text-sm font-medium">
                      <Trans>Cookies</Trans>
                    </span>
                    <ToggleSwitch
                      aria-label={t`Import cookies`}
                      isSelected={cookies}
                      isDisabled={!selectedSource?.supportsCookies}
                      onChange={setCookies}
                    />
                  </div>
                </ContentSurface>

                {needsProtectedDataAcknowledgement ? (
                  <InlineAlert
                    tone="warning"
                    icon={<ShieldAlert className="size-4 text-warning" />}
                    title={
                      <span className="font-semibold text-foreground">
                        <Trans>Protected browser data</Trans>
                      </span>
                    }
                    action={
                      <Checkbox
                        variant="secondary"
                        isSelected={acknowledgeProtectedData}
                        onChange={setAcknowledgeProtectedData}
                      >
                        <Checkbox.Content>
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          <span className="text-xs">
                            <Trans>I understand that protected browser data may be skipped.</Trans>
                          </span>
                        </Checkbox.Content>
                      </Checkbox>
                    }
                  >
                    <p className="mt-1 leading-relaxed text-muted">
                      <Trans>
                        Some Chromium browsers protect cookies and passwords with App-Bound
                        Encryption. Poracode does not bypass that protection. Data the operating
                        system does not make available will be skipped.
                      </Trans>
                    </p>
                  </InlineAlert>
                ) : null}
              </>
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button
              variant="ghost"
              className="text-muted"
              isDisabled={importing}
              onPress={() => setOpen(false)}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="tertiary"
              isPending={importing}
              isDisabled={loading || !canImport}
              onPress={() => void importData()}
            >
              <Trans>Import</Trans>
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
