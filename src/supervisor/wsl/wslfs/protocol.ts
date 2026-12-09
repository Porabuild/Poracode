/**
 * Wire surface of the distro-local `poracode-wslfs` binary. The Rust side
 * (`native/wslfs/src/protocol.rs`) is the authoritative shape; these types
 * mirror it field-for-field. Bump together — the binary fails closed on a
 * protocolVersion mismatch and the client falls back to the bridge.
 */

export const WSLFS_PROTOCOL_VERSION = 1;

export const WSLFS_BINARY_NAME = "poracode-wslfs";

export interface WslfsHello {
  helper: string;
  helperVersion: string;
  protocolVersion: number;
  platform: string;
  arch: string;
}

/** Verbs implemented by protocol v1. Others route to the bridge. */
export type WslfsVerb =
  | "read"
  | "write"
  | "writeNew"
  | "mkdir"
  | "rm"
  | "rename"
  | "stat"
  | "readdir"
  | "home";

/** Verbs the binary explicitly refuses in v1 — the client never sends them. */
export const WSLFS_UNIMPLEMENTED_VERBS = new Set(["find", "moveNoReplace"]);

export interface WslfsRequest {
  protocolVersion: number;
  id: number;
  kind: string;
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
}

export interface WslfsResponse {
  id: number;
  error?: string;
  code?: string;
  status?: number;
  result?: Record<string, unknown>;
}
