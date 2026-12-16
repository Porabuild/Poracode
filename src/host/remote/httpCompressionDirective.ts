import type { ServerResponse } from "node:http";

export const NATIVE_HTTP_COMPRESSION: unique symbol = Symbol.for(
  "poracode.native-http-compression",
) as never;

export type NativeHttpEncoding = "gzip" | "br";

type NativeCompressionResponse = ServerResponse & {
  [NATIVE_HTTP_COMPRESSION]?: (encoding: NativeHttpEncoding) => boolean;
};

/** Request native compression while leaving the private channel body raw. */
export function requestNativeHttpCompression(
  response: ServerResponse,
  encoding: NativeHttpEncoding,
): boolean {
  const accept = (response as NativeCompressionResponse)[NATIVE_HTTP_COMPRESSION];
  return accept ? accept.call(response as NativeCompressionResponse, encoding) : false;
}
