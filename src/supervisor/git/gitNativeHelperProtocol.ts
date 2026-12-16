import type {
  FileEntry,
  GitFileChange,
  HostDirectoryEntry,
  GitStatusDetail,
  ProjectTreeEntry,
} from "@/shared/contracts";

/**
 * Must match `GIT_HELPER_PROTOCOL_VERSION` in `native/git-helper/src/protocol.rs`;
 * `scripts/prepare-git-helper.mjs` verifies `--hello` against this constant.
 */
// v4 adds listTree; v5 adds the in-process checkpoint snapshot; v6 adds host
// directory browsing. Launch modes remain --serve-v3 / --watch-v3; envelopes
// negotiate this version.
export const GIT_HELPER_PROTOCOL_VERSION = 6;

export const GIT_HELPER_BINARY_NAME = "poracode-git-helper";

/**
 * Oldest `helperVersion` whose `--exec-v1` / `--watch-v3` behavior this client
 * supports. Staging and runtime preflight reject anything older even when the
 * wire protocol matches, because behavior changes ship without a protocol bump.
 */
export const GIT_HELPER_MINIMUM_HELPER_VERSION = "0.8.0";

export interface GitHelperHello {
  helper: string;
  helperVersion: string;
  protocolVersion: number;
  platform?: string;
  arch?: string;
}

function versionParts(value: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(value.trim());
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return [major, minor, patch];
}

/** `version >= minimum`; malformed versions are never compatible. */
export function gitHelperVersionAtLeast(version: string, minimum: string): boolean {
  const actual = versionParts(version);
  const required = versionParts(minimum);
  if (!actual || !required) return false;
  for (let index = 0; index < actual.length; index += 1) {
    if (actual[index] !== required[index]) return actual[index]! > required[index]!;
  }
  return true;
}

/** The staged/runtime contract is helperVersion plus the exact protocol version. */
export function isCompatibleGitHelperHello(value: unknown): value is GitHelperHello {
  if (!value || typeof value !== "object") return false;
  const hello = value as Record<string, unknown>;
  return (
    hello.helper === GIT_HELPER_BINARY_NAME &&
    typeof hello.helperVersion === "string" &&
    gitHelperVersionAtLeast(hello.helperVersion, GIT_HELPER_MINIMUM_HELPER_VERSION) &&
    hello.protocolVersion === GIT_HELPER_PROTOCOL_VERSION
  );
}

export interface NativeGitStatusEntry {
  detail?: "summary";
  isRepo: boolean;
  branch: string;
  headSha?: string;
  tracking: string;
  hasRemote: boolean;
  remoteOutput?: string;
  hasSshOverrides?: boolean;
  ahead: number;
  behind: number;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  totalInsertions: number;
  totalDeletions: number;
  mergeInProgress?: boolean;
  conflictFiles?: GitFileChange[];
  mergeMessage?: string;
}

export interface GitHelperStatusBatchRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "statusBatch";
  paths: string[];
  detail: GitStatusDetail;
  timeoutMs: number;
  maxConcurrency: number;
}

export interface GitHelperSearchTreeRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "searchTree";
  rootPath: string;
  query: string;
  limit: number;
  entryType?: "file" | "directory";
  useIgnoreFiles: boolean;
  excludePatterns: string[];
  timeoutMs: number;
}

export interface GitHelperListTreeRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "listTree";
  rootPath: string;
  directoryPath: string;
  timeoutMs: number;
}

export interface GitHelperBrowseHostDirectoryRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "browseHostDirectory";
  rootPath: string;
  timeoutMs: number;
}

export interface GitHelperSearchFilesRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "searchFiles";
  rootPath: string;
  query: string;
  limit: number;
  useIgnoreFiles: boolean;
  excludePatterns: string[];
  timeoutMs: number;
}

export interface GitHelperInvalidateSearchRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "invalidateSearch";
  rootPath?: string;
}

export interface GitHelperPingRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "ping";
}

/**
 * One in-process checkpoint snapshot: stage the whole worktree into the loaded
 * index, write its tree, commit it to `refName`, and write nothing on disk.
 */
export interface GitHelperCheckpointRequest {
  protocolVersion: typeof GIT_HELPER_PROTOCOL_VERSION;
  id: number;
  kind: "checkpoint";
  rootPath: string;
  refName: string;
  message: string;
  timeoutMs: number;
}

export type GitHelperRequest =
  | GitHelperStatusBatchRequest
  | GitHelperListTreeRequest
  | GitHelperBrowseHostDirectoryRequest
  | GitHelperSearchTreeRequest
  | GitHelperSearchFilesRequest
  | GitHelperInvalidateSearchRequest
  | GitHelperCheckpointRequest
  | GitHelperPingRequest;

export interface GitHelperResponse {
  protocolVersion: number;
  id: number;
  ok: boolean;
  statuses?: Record<string, NativeGitStatusEntry>;
  treeEntries?: ProjectTreeEntry[];
  hostEntries?: HostDirectoryEntry[];
  truncated?: boolean;
  fileEntries?: FileEntry[];
  totalIndexed?: number;
  commit?: string;
  tree?: string;
  error?: string;
}
