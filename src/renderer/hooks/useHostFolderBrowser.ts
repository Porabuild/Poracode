import { useEffect, useState } from "react";
import {
  HOST_DRIVE_LIST_PATH,
  type BrowseHostDirectoryResult,
  type HostDirectoryEntry,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";

interface BrowseRequest {
  readonly path: string;
}

/** Dot-folders go last so a home folder opens on the folders people pick. */
function hiddenLast(entries: readonly HostDirectoryEntry[]): HostDirectoryEntry[] {
  return [
    ...entries.filter((entry) => !entry.name.startsWith(".")),
    ...entries.filter((entry) => entry.name.startsWith(".")),
  ];
}

/**
 * Browses and filters a paired host's folders for the desktop and compact
 * folder pickers. The last listing stays available while the next one loads, so
 * a picker keeps its rows in place instead of flashing a loader per folder.
 */
export function useHostFolderBrowser(desktopId: string, initialPath = "") {
  const browseHostDirectory = useRemoteServersStore((state) => state.browseHostDirectory);
  const [listing, setListing] = useState<BrowseHostDirectoryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // `loading` compares request identity, so retrying the same path loads again.
  const [request, setRequest] = useState<BrowseRequest>({ path: initialPath });
  const [settled, setSettled] = useState<BrowseRequest | null>(null);
  const loading = settled !== request;

  function browse(path: string) {
    setRequest({ path });
    setQuery("");
  }

  const [prevInitialPath, setPrevInitialPath] = useState(initialPath);
  if (prevInitialPath !== initialPath) {
    setPrevInitialPath(initialPath);
    browse(initialPath);
  }

  useEffect(() => {
    let cancelled = false;
    void browseHostDirectory(desktopId, request.path).then(
      (result) => {
        if (cancelled) return;
        setListing(result);
        setError(null);
        setSettled(request);
      },
      (browseError: unknown) => {
        if (cancelled) return;
        setError(friendlyError(browseError));
        setSettled(request);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [browseHostDirectory, desktopId, request]);

  const failure = loading ? null : error;
  const isDriveList = listing?.path === HOST_DRIVE_LIST_PATH;
  // After a failed open, going up returns to the folder that is still listed.
  const upPath = (failure ? listing?.path : listing?.parentPath) ?? null;
  const needle = query.trim().toLowerCase();
  const matches = (listing?.entries ?? []).filter(
    (entry) => !needle || entry.name.toLowerCase().includes(needle),
  );
  const directories = hiddenLast(matches.filter((entry) => entry.type === "directory"));
  const files = hiddenLast(matches.filter((entry) => entry.type === "file"));

  return {
    listing,
    loading,
    error: failure,
    isDriveList,
    directories,
    files,
    query,
    setQuery,
    browse,
    retry: () => setRequest({ path: request.path }),
    canGoUp: upPath !== null,
    goUp: () => {
      if (upPath !== null) browse(upPath);
    },
    // The host resolves an empty path to its home folder.
    goHome: () => browse(listing?.homePath ?? ""),
    openFirstMatch: () => {
      const first = directories[0];
      if (needle && first && !loading && !failure) browse(first.path);
    },
    /** The folder on screen, or null while none can be chosen. */
    selectablePath: listing && !loading && !failure && !isDriveList ? listing.path : null,
  };
}
