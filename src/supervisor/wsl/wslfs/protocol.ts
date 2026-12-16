/**
 * Wire surface of the distro-local `poracode-wslfs` binary. The Rust side
 * (`native/wslfs/src/protocol.rs`) is the authoritative shape; these types
 * mirror it field-for-field. Bump together — the binary fails closed on a
 * protocolVersion mismatch.
 */

export const WSLFS_PROTOCOL_VERSION = 2;

export const WSLFS_BINARY_NAME = "poracode-wslfs";

export interface WslfsHello {
  helper: string;
  helperVersion: string;
  protocolVersion: number;
  platform: string;
  arch: string;
}

/** Filesystem verbs implemented by protocol v2. */
export type WslfsVerb =
  | "read"
  | "write"
  | "writeNew"
  | "mkdir"
  | "rm"
  | "rename"
  | "stat"
  | "readdir"
  | "find"
  | "moveNoReplace"
  | "home";

export interface WslfsRequest {
  protocolVersion: number;
  id: number;
  kind: WslfsVerb;
  projectRoot?: string;
  path?: string;
  from?: string;
  to?: string;
  contentBase64?: string;
  expectedMtimeMs?: number;
  maxBytes?: number;
  recursive?: boolean;
  force?: boolean;
  follow?: boolean;
  includeChildCount?: boolean;
  maxEntries?: number;
  ignore?: string[];
  fileName?: string;
  newestFirst?: boolean;
}

export interface WslfsResponse {
  id: number;
  error?: string;
  code?: string;
  status?: number;
  result?: Record<string, unknown>;
}
