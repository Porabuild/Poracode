import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isBloodHelperPath } from "../native/launchEnvironment";

/**
 * TypeScript client for the `poracode-credstore` helper. Key material
 * travels only as one JSON line on the helper's stdin and (for `unseal`)
 * one JSON line on its stdout — never on argv, never in logs, never on
 * stderr. Failures surface as generic [`CredStoreError`] codes.
 */

export const CREDSTORE_HELPER_NAME = "poracode-credstore";
export const CREDSTORE_HELPER_VERSION = "0.1.0";
export const CREDSTORE_PROTOCOL_VERSION = 1;
export const CREDSTORE_BIN_ENV = "PORACODE_CREDSTORE_BIN";

export type CredStoreBackend = "macos-keychain" | "windows-dpapi" | "linux-secret-service";
export type CredStoreErrorCode = "collision" | "not_found" | "unavailable" | "invalid" | "protocol";

export class CredStoreError extends Error {
  readonly code: CredStoreErrorCode;

  constructor(code: CredStoreErrorCode) {
    super(messageFor(code));
    this.name = "CredStoreError";
    this.code = code;
  }
}

function messageFor(code: CredStoreErrorCode): string {
  switch (code) {
    case "collision":
      return "A different OS credential record already exists; nothing was overwritten.";
    case "not_found":
      return "No OS credential record exists for this root.";
    case "unavailable":
      return "The OS credential store is unavailable.";
    case "invalid":
      return "The OS credential operation input is invalid.";
    case "protocol":
      return "The OS credential helper returned an invalid response.";
  }
}

export interface CredStoreHello {
  readonly helper: typeof CREDSTORE_HELPER_NAME;
  readonly helperVersion: string;
  readonly protocolVersion: typeof CREDSTORE_PROTOCOL_VERSION;
  readonly platform: string;
  readonly arch: string;
  readonly backend: CredStoreBackend;
}

export interface CredStoreStatus {
  readonly available: boolean;
  readonly backend: CredStoreBackend;
  readonly reason?: string;
}

export interface CredStoreCallOptions {
  /**
   * Explicit helper binary; defaults to `PORACODE_CREDSTORE_BIN`, the packaged
   * Electron resource, the repo-staged resource, then the Cargo debug build.
   */
  readonly binaryPath?: string;
  /** Extra environment merged over `process.env` (test vault selection). */
  readonly env?: Readonly<Record<string, string>>;
}

export interface CredStoreSealRequest extends CredStoreCallOptions {
  readonly service: string;
  readonly recordId: string;
  /** Canonical base64 of the exact 32-byte key. Sent on stdin only. */
  readonly keyBase64: string;
  /** Owned root for file-backed OS records (Windows DPAPI blobs). */
  readonly rootDir?: string;
  readonly createIfAbsent?: boolean;
}

export interface CredStoreRecordRequest extends CredStoreCallOptions {
  readonly service: string;
  readonly recordId: string;
  readonly rootDir?: string;
}

const CALL_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 65_536;

const thisDirectory =
  typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));

function credStoreBinaryFileName(): string {
  return process.platform === "win32" ? "poracode-credstore.exe" : "poracode-credstore";
}

function credStorePlatformDirs(): readonly [string, ...string[]] {
  if (process.platform === "darwin") {
    // macOS helpers stage as one universal binary; also accept the per-arch
    // id so a hand-staged darwin-<arch> artifact resolves.
    return ["darwin-universal", `darwin-${process.arch}`];
  }
  return [`${process.platform}-${process.arch}`];
}

export function bundledCredStoreBinary(
  resources: string,
  platformDir = credStorePlatformDirs()[0],
): string {
  return join(resources, "credstore", platformDir, credStoreBinaryFileName());
}

/**
 * Install roots that can carry a staged `resources/credstore` tree, matching
 * `src/host/db/rustWriter.ts`: a standalone server runs `<root>/lib/server.cjs`
 * (or `<prefix>/current/lib`), the source tree lives three ancestors below the
 * repo root, and the bundled Node sits at `<root>/runtime/node`. `process.cwd()`
 * stays first so a launch from the repo still prefers the checkout's staged
 * artifact.
 */
function installRoots(): string[] {
  const roots = new Set<string>([resolve()]);
  const addAncestors = (start: string, depth: number): void => {
    let current = resolve(start);
    for (let index = 0; index <= depth; index += 1) {
      roots.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  addAncestors(thisDirectory, 4);
  addAncestors(dirname(process.execPath), 2);
  return [...roots];
}

function credStoreBinaryOverride(options: CredStoreCallOptions): string | undefined {
  // A verified plan supplies its path explicitly. Never infer one from the parent.
  if (options.binaryPath !== undefined) return options.binaryPath;
  const override = process.env[CREDSTORE_BIN_ENV];
  return isBloodHelperPath(override) ? undefined : override;
}

function credStoreBinaryCandidates(options: CredStoreCallOptions): readonly string[] {
  const candidates: string[] = [];
  const explicit = credStoreBinaryOverride(options);
  if (explicit) candidates.push(resolve(explicit));
  const resources = installRoots().map((root) => join(root, "resources"));
  if (typeof process.resourcesPath === "string" && process.resourcesPath.length > 0) {
    resources.unshift(process.resourcesPath);
  }
  for (const root of resources) {
    for (const platformDir of credStorePlatformDirs()) {
      candidates.push(bundledCredStoreBinary(root, platformDir));
    }
  }
  candidates.push(
    resolve(thisDirectory, "../../..", "native", "target", "debug", credStoreBinaryFileName()),
  );
  return candidates;
}

/**
 * Non-throwing helper-binary probe: returns the first existing candidate in
 * resolution order (explicit option, env override, packaged Electron
 * resource, install-root staged resource, repo-staged resource, Cargo debug
 * build), or `undefined`. It never builds anything — existence on disk is the
 * whole search.
 */
export function tryResolveCredStoreBinary(options: CredStoreCallOptions = {}): string | undefined {
  for (const candidate of credStoreBinaryCandidates(options)) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Resolve the helper binary: explicit option, env override, packaged/staged resources, then the Cargo debug build. */
export function resolveCredStoreBinary(options: CredStoreCallOptions = {}): string {
  const explicit = credStoreBinaryOverride(options);
  if (explicit) return resolve(explicit);
  const found = tryResolveCredStoreBinary(options);
  if (!found) {
    throw new CredStoreError("unavailable");
  }
  return found;
}

function runHelper(
  binary: string,
  args: readonly string[],
  inputLine: string | undefined,
  env: Readonly<Record<string, string>> | undefined,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      binary,
      [...args],
      {
        timeout: CALL_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
      },
      (error, stdout) => {
        if (error) {
          rejectPromise(new CredStoreError("unavailable"));
          return;
        }
        resolvePromise(stdout);
      },
    );
    child.stdin?.on("error", () => undefined);
    if (inputLine === undefined) {
      child.stdin?.end();
    } else {
      child.stdin?.end(`${inputLine}\n`);
    }
  });
}

function parseSingleJsonLine(stdout: string): Record<string, unknown> {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length !== 1) throw new CredStoreError("protocol");
  let value: unknown;
  try {
    value = JSON.parse(lines[0]!);
  } catch {
    throw new CredStoreError("protocol");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CredStoreError("protocol");
  }
  return value as Record<string, unknown>;
}

function errorCodeOf(response: Record<string, unknown>): CredStoreErrorCode {
  const code = response.code;
  if (
    code === "collision" ||
    code === "not_found" ||
    code === "unavailable" ||
    code === "invalid"
  ) {
    return code;
  }
  return "protocol";
}

function assertOk(response: Record<string, unknown>): void {
  if (response.ok !== true) throw new CredStoreError(errorCodeOf(response));
}

const BACKENDS: readonly CredStoreBackend[] = [
  "macos-keychain",
  "windows-dpapi",
  "linux-secret-service",
];

/** `--hello` handshake against the resolved helper binary. */
export async function readCredStoreHello(
  options: CredStoreCallOptions = {},
): Promise<CredStoreHello> {
  const binary = resolveCredStoreBinary(options);
  const stdout = await runHelper(binary, ["--hello"], undefined, options.env);
  const hello = parseSingleJsonLine(stdout);
  if (
    hello.helper !== CREDSTORE_HELPER_NAME ||
    typeof hello.helperVersion !== "string" ||
    hello.helperVersion.length === 0 ||
    hello.protocolVersion !== CREDSTORE_PROTOCOL_VERSION ||
    typeof hello.platform !== "string" ||
    typeof hello.arch !== "string" ||
    typeof hello.backend !== "string" ||
    !(BACKENDS as readonly string[]).includes(hello.backend)
  ) {
    throw new CredStoreError("protocol");
  }
  return hello as unknown as CredStoreHello;
}

async function callOp(
  operation: Record<string, unknown>,
  options: CredStoreCallOptions,
): Promise<Record<string, unknown>> {
  const binary = resolveCredStoreBinary(options);
  const stdout = await runHelper(binary, ["--op"], JSON.stringify(operation), options.env);
  return parseSingleJsonLine(stdout);
}

/** Probe OS-store availability without touching any record. */
export async function credStoreStatus(
  options: CredStoreCallOptions & { readonly rootDir?: string } = {},
): Promise<CredStoreStatus> {
  const operation: Record<string, unknown> = { op: "status" };
  if (options.rootDir) operation.rootDir = options.rootDir;
  const response = await callOp(operation, options);
  assertOk(response);
  if (
    typeof response.available !== "boolean" ||
    typeof response.backend !== "string" ||
    !(BACKENDS as readonly string[]).includes(response.backend)
  ) {
    throw new CredStoreError("protocol");
  }
  const status: CredStoreStatus = {
    available: response.available,
    backend: response.backend as CredStoreBackend,
    ...(typeof response.reason === "string" ? { reason: response.reason } : {}),
  };
  return status;
}

/**
 * Seal a 32-byte key with create-if-absent semantics. An identical
 * existing record returns `{ created: false }`; a different key is a
 * `collision` refusal — the helper never overwrites.
 */
export async function credStoreSeal(request: CredStoreSealRequest): Promise<{ created: boolean }> {
  const operation: Record<string, unknown> = {
    op: "seal",
    service: request.service,
    recordId: request.recordId,
    keyBase64: request.keyBase64,
    createIfAbsent: request.createIfAbsent ?? true,
  };
  if (request.rootDir) operation.rootDir = request.rootDir;
  const response = await callOp(operation, request);
  assertOk(response);
  if (typeof response.created !== "boolean") throw new CredStoreError("protocol");
  return { created: response.created };
}

/** Unseal the record; resolves to the canonical base64 key. */
export async function credStoreUnseal(request: CredStoreRecordRequest): Promise<string> {
  const operation: Record<string, unknown> = {
    op: "unseal",
    service: request.service,
    recordId: request.recordId,
  };
  if (request.rootDir) operation.rootDir = request.rootDir;
  const response = await callOp(operation, request);
  assertOk(response);
  const keyBase64 = response.keyBase64;
  if (typeof keyBase64 !== "string" || Buffer.from(keyBase64, "base64").length !== 32) {
    throw new CredStoreError("protocol");
  }
  return keyBase64;
}

/** Delete the record; `deleted` is false when none existed. */
export async function credStoreDelete(
  request: CredStoreRecordRequest,
): Promise<{ deleted: boolean }> {
  const operation: Record<string, unknown> = {
    op: "delete",
    service: request.service,
    recordId: request.recordId,
  };
  if (request.rootDir) operation.rootDir = request.rootDir;
  const response = await callOp(operation, request);
  assertOk(response);
  if (typeof response.deleted !== "boolean") throw new CredStoreError("protocol");
  return { deleted: response.deleted };
}
