import { Button, SearchField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight, CornerLeftUp, File, Folder, House } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { useHostFolderBrowser } from "@/renderer/hooks/useHostFolderBrowser";

export function MobileHostFolderPicker(props: {
  readonly desktopId: string;
  readonly title: string;
  readonly initialPath?: string;
  readonly onClose: () => void;
  readonly onSelect: (absolutePath: string) => void;
}) {
  const { t } = useLingui();
  const browser = useHostFolderBrowser(props.desktopId, props.initialPath);
  const { listing, loading, error, isDriveList, directories, files, selectablePath } = browser;

  return (
    <BottomSheet label={props.title} onClose={props.onClose}>
      <div className="m-sheet-head">
        <span className="truncate">{props.title}</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex items-center gap-1 rounded-2xl bg-default-50 p-1">
          <button
            type="button"
            className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted disabled:opacity-40"
            aria-label={t`Up one level`}
            disabled={!browser.canGoUp}
            onClick={browser.goUp}
          >
            <CornerLeftUp className="size-4" />
          </button>
          <button
            type="button"
            className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted"
            aria-label={t`Home folder`}
            onClick={browser.goHome}
          >
            <House className="size-4" />
          </button>
          <span className="min-w-0 flex-1 truncate px-2 text-xs text-muted">
            {isDriveList ? t`Drives` : (listing?.path ?? t`…`)}
          </span>
        </div>

        <SearchField
          aria-label={t`Search this folder`}
          value={browser.query}
          onChange={browser.setQuery}
          className="shrink-0"
        >
          <SearchField.Group>
            <SearchField.SearchIcon />
            <SearchField.Input placeholder={t`Search this folder`} />
            <SearchField.ClearButton aria-label={t`Clear search`} />
          </SearchField.Group>
        </SearchField>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex min-h-40 items-center justify-center gap-2 text-xs text-muted">
              <PixelLoader size="sm" aria-hidden />
              <Trans>Loading…</Trans>
            </div>
          ) : error ? (
            <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-4 text-center text-xs text-danger">
              <p>{error}</p>
              <Button size="sm" variant="secondary" onPress={browser.retry}>
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : directories.length === 0 && files.length === 0 ? (
            <div className="flex min-h-40 flex-col items-center justify-center gap-1 text-xs text-muted">
              <p>
                {listing?.entries.length ? (
                  <Trans>No matches.</Trans>
                ) : (
                  <Trans>This folder is empty.</Trans>
                )}
              </p>
              {listing?.truncated ? (
                <p>
                  <Trans>Showing the first 4,000 entries.</Trans>
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {directories.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="m-sheet-action"
                  onClick={() => browser.browse(entry.path)}
                >
                  <Folder className="size-4 shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  <ChevronRight className="size-4 shrink-0 text-muted" />
                </button>
              ))}
              {files.map((entry) => (
                <div key={entry.path} className="m-sheet-action text-muted" data-static="true">
                  <File className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                </div>
              ))}
              {listing?.truncated ? (
                <p className="px-3 py-2 text-xs text-muted">
                  <Trans>Showing the first 4,000 entries.</Trans>
                </p>
              ) : null}
            </div>
          )}
        </div>

        <Button
          fullWidth
          variant="tertiary"
          className="!rounded-2xl"
          isDisabled={selectablePath === null}
          onPress={() => {
            if (selectablePath === null) return;
            props.onSelect(selectablePath);
            props.onClose();
          }}
        >
          <Folder className="size-4" />
          <Trans>Use this folder</Trans>
        </Button>
      </div>
    </BottomSheet>
  );
}
