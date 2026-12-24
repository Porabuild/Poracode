import { resolveLocalFileUrlPath } from "./promptContent";

/**
 * Agents rewrite image files in place, so a path alone does not identify the
 * picture a message shows. Every image cache here is keyed by URL or path; the
 * revision (the id of the message showing the image) gives each message its own
 * entry, so a later message reads the file again while earlier ones keep what
 * they loaded. Display only: never persist a revisioned URL or coordinate.
 */
const REVISION_PARAM = "rev";
/** Cannot occur in a filesystem path. */
const COORDINATE_SEPARATOR = "\0";

/** Tags a `poracode-local://` URL with a revision; other URLs are unchanged. */
export function withLocalImageRevision(url: string, revision: string | undefined): string {
  if (!revision || !url.startsWith("poracode-local://")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${REVISION_PARAM}=${encodeURIComponent(revision)}`;
}

/** Decodes a local-file URL to its host path plus revision, as one cache coordinate. */
export function localImageCoordinate(url: string, platform?: NodeJS.Platform): string {
  const path = resolveLocalFileUrlPath(url, platform);
  const revision = new URL(url).searchParams.get(REVISION_PARAM);
  return revision ? `${path}${COORDINATE_SEPARATOR}${revision}` : path;
}

/** The filesystem path of a cache coordinate. */
export function localImageCoordinatePath(coordinate: string): string {
  return coordinate.split(COORDINATE_SEPARATOR, 1)[0] ?? coordinate;
}

/**
 * Query for the host image endpoint. The host ignores the revision; it keeps
 * HTTP caches from answering for a rewritten file.
 */
export function localImageCoordinateQuery(coordinate: string): URLSearchParams {
  const path = localImageCoordinatePath(coordinate);
  const query = new URLSearchParams({ path });
  if (path.length < coordinate.length) {
    query.set(REVISION_PARAM, coordinate.slice(path.length + COORDINATE_SEPARATOR.length));
  }
  return query;
}
