import type { IncomingMessage, ServerResponse } from "node:http";

export const NATIVE_STATIC_ASSET: unique symbol = Symbol.for(
  "poracode.native-static-asset",
) as never;

export interface NativeStaticAssetDirective {
  readonly relativePath: string;
  readonly method: "GET" | "HEAD";
  readonly range?: string;
  readonly acceptEncoding?: string;
}


type NativeStaticResponse = ServerResponse & {
  [NATIVE_STATIC_ASSET]?: (asset: NativeStaticAssetDirective) => boolean;
};

/** Ask the native HTTP owner to serve an asset on this already-admitted request. */
export function requestNativeStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  asset: { relativePath: string },
): boolean {
  const accept = (res as NativeStaticResponse)[NATIVE_STATIC_ASSET];
  if (!accept) return false;
  return accept.call(res as NativeStaticResponse, {
    relativePath: asset.relativePath,
    method: req.method === "HEAD" ? "HEAD" : "GET",
    ...(typeof req.headers.range === "string" ? { range: req.headers.range } : {}),
    ...(typeof req.headers["accept-encoding"] === "string"
      ? { acceptEncoding: req.headers["accept-encoding"] }
      : {}),
  });
}
