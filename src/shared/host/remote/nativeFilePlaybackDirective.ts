import type { ServerResponse } from "node:http";

export const NATIVE_FILE_PLAYBACK: unique symbol = Symbol.for("poracode.native-file-playback");

/** A file that has already passed the route's access and identity checks. */
export interface NativeFilePlaybackDirective {
  readonly path: string;
  readonly projectRoot?: string | null;
  readonly dev: string;
  readonly ino: string;
  readonly size: number;
  readonly mtimeNs: string;
  /** Inclusive byte offsets. Omit both for a full-file response. */
  readonly start?: number;
  readonly end?: number;
}

type NativeFilePlaybackResponse = ServerResponse & {
  [NATIVE_FILE_PLAYBACK]?: (directive: NativeFilePlaybackDirective) => boolean;
};

/** Ask the authenticated native HTTP owner to stream a previously validated file. */
export function requestNativeFilePlayback(
  response: ServerResponse,
  directive: NativeFilePlaybackDirective,
): boolean {
  const accept = (response as NativeFilePlaybackResponse)[NATIVE_FILE_PLAYBACK];
  return accept ? accept.call(response as NativeFilePlaybackResponse, directive) : false;
}
