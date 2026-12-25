import { useRef } from "react";
import { Button, Modal, SearchField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight, CornerLeftUp, File, Folder, House } from "lucide-react";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { StartTruncatedText } from "@/renderer/components/common/StartTruncatedText";
import { useHostFolderBrowser } from "@/renderer/hooks/useHostFolderBrowser";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";

const ROW_CLASS = "flex h-7 w-full shrink-0 items-center gap-2 rounded-3xl px-2 text-left text-xs";

export function RemoteHostFolderPicker(props: {
  readonly desktopId: string;
  readonly title: string;
  readonly initialPath?: string;
  readonly onClose: () => void;
  readonly onSelect: (absolutePath: string) => void;
}) {
  const { t } = useLingui();
  const browser = useHostFolderBrowser(props.desktopId, props.initialPath);
  const { listing, loading, error, isDriveList, directories, files, selectablePath } = browser;
  const listRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({
    contentRef: rowsRef,
    maxFadePx: 16,
  });

  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && props.onClose()}>
      <Modal.Container scroll="inside">
        <Modal.Dialog className="h-[min(36rem,85vh)] sm:max-w-[520px]">
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>{props.title}</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-2">
            <div className="-ml-1.5 flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                isIconOnly
                aria-label={t`Up one level`}
                isDisabled={!browser.canGoUp}
                onPress={browser.goUp}
              >
                <CornerLeftUp className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                isIconOnly
                aria-label={t`Home folder`}
                onPress={browser.goHome}
              >
                <House className="size-3.5" />
              </Button>
              <span
                className="flex min-w-0 flex-1 px-1 font-mono text-xs text-muted"
                {...(!isDriveList && listing?.path ? { title: listing.path } : {})}
              >
                {isDriveList ? (
                  t`Drives`
                ) : (
                  <StartTruncatedText className="min-w-0">
                    {listing?.path ?? t`…`}
                  </StartTruncatedText>
                )}
              </span>
              {loading && listing ? <PixelLoader size="xs" className="mr-1 text-muted" /> : null}
            </div>

            <SearchField
              aria-label={t`Search this folder`}
              value={browser.query}
              onChange={browser.setQuery}
              className="shrink-0"
            >
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input
                  placeholder={t`Search this folder`}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    browser.openFirstMatch();
                  }}
                />
                <SearchField.ClearButton aria-label={t`Clear search`} />
              </SearchField.Group>
            </SearchField>

            <ContentSurface
              ref={listRef}
              tabIndex={-1}
              className="flex min-h-40 flex-1 flex-col overflow-hidden outline-none"
            >
              {error ? (
                <div
                  role="alert"
                  className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-xs text-danger"
                >
                  <p className="line-clamp-4 break-words">{error}</p>
                  <Button size="sm" variant="tertiary" onPress={browser.retry}>
                    <Trans>Retry</Trans>
                  </Button>
                </div>
              ) : !listing ? (
                <div
                  role="status"
                  aria-label={t`Loading…`}
                  className="flex flex-1 items-center justify-center"
                >
                  <PixelLoader size="md" className="text-muted" />
                </div>
              ) : directories.length === 0 && files.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1 text-xs text-muted">
                  <p>
                    {listing.entries.length === 0 ? (
                      <Trans>This folder is empty.</Trans>
                    ) : (
                      <Trans>No matches.</Trans>
                    )}
                  </p>
                  {listing.truncated ? (
                    <p>
                      <Trans>Showing the first 4,000 entries.</Trans>
                    </p>
                  ) : null}
                </div>
              ) : (
                <div
                  // A new folder starts at the top instead of the last scroll offset.
                  key={listing.path}
                  ref={setScrollContainer}
                  style={scrollFadeStyle}
                  aria-busy={loading}
                  className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1"
                >
                  <div ref={rowsRef} className="flex flex-col gap-px">
                    {directories.map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        disabled={loading}
                        className={`${ROW_CLASS} group text-foreground transition-colors hover:bg-[var(--row-hover)]`}
                        onClick={() => {
                          // This row is about to go away; keep focus in the dialog
                          // so Escape works and Tab reaches the new rows.
                          listRef.current?.focus();
                          browser.browse(entry.path);
                        }}
                      >
                        <Folder className="size-3.5 shrink-0 text-muted" />
                        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                        <ChevronRight className="size-3.5 shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                      </button>
                    ))}
                    {files.map((entry) => (
                      <div key={entry.path} className={`${ROW_CLASS} text-muted/70`}>
                        <File className="size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      </div>
                    ))}
                    {listing.truncated ? (
                      <p className="px-2 py-1.5 text-xs text-muted">
                        <Trans>Showing the first 4,000 entries.</Trans>
                      </p>
                    ) : null}
                  </div>
                </div>
              )}
            </ContentSurface>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="ghost" className="text-muted" onPress={props.onClose}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="tertiary"
              isDisabled={selectablePath === null}
              onPress={() => {
                if (selectablePath === null) return;
                props.onSelect(selectablePath);
                props.onClose();
              }}
            >
              <Trans>Use this folder</Trans>
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
