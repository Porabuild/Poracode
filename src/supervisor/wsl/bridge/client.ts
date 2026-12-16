import { WslFilesystem, type WslfsClient } from "../wslfs";
import { randomUUID } from "node:crypto";
import type { ProjectLocation } from "@/shared/contracts";
import type { WslCommandClient } from "../wslexec/commandClient";
import type { WslWatchClient, WslWatchEvent, WslWatchScope } from "../wslexec/watchClient";
export {
  WSL_PROCESS_EXEC_MAX_INPUT_BYTES,
  WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES,
} from "./processExecLimits";

const BRIDGE_REQUEST_TIMEOUT_MS = 30_000;
const BRIDGE_REQUEST_TIMEOUT_MARGIN_MS = 15_000;
// Let wslexec report the command result before timing out the pipe request.
export function bridgeRequestTimeoutMs(body: unknown): number {
  const requested =
    body && typeof body === "object" ? (body as { timeoutMs?: unknown }).timeoutMs : undefined;
  if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) {
    return Math.max(BRIDGE_REQUEST_TIMEOUT_MS, requested + BRIDGE_REQUEST_TIMEOUT_MARGIN_MS);
  }
  return BRIDGE_REQUEST_TIMEOUT_MS;
}

/** Distro-scoped facade over the native filesystem, command and watch pipes. */
export class WslBridgeClient extends WslFilesystem {
  constructor(
    private readonly watches: Pick<WslWatchClient, "subscribe" | "unsubscribe">,
    fs: Pick<WslfsClient, "request">,
    private readonly commands: Pick<WslCommandClient, "request">,
  ) {
    super(fs);
  }

  async createGitCheckpointSnapshot(
    location: WslLocation,
    input: { ref: string; metadata: unknown },
  ): Promise<{ commit: string }> {
    return this.commandCall<{ commit: string }>(location, "/v1/git/checkpoint-snapshot", {
      projectRoot: location.linuxPath,
      ref: input.ref,
      metadata: input.metadata,
    });
  }

  async gitExec(location: WslLocation, input: WslGitExecInput): Promise<WslGitExecResult> {
    return this.commandCall<WslGitExecResult>(location, "/v1/git/exec", input);
  }

  async gitBatch(
    location: WslLocation,
    input: { commands: WslGitExecInput[]; timeoutMs?: number },
  ): Promise<{ results: WslGitExecResult[] }> {
    return this.commandCall<{ results: WslGitExecResult[] }>(location, "/v1/git/batch", input);
  }

  async ghVersion(
    location: WslLocation,
    input: Pick<WslGitExecInput, "cwd" | "loginEnv" | "timeoutMs">,
  ): Promise<WslGitExecResult> {
    return this.commandCall<WslGitExecResult>(location, "/v1/gh/version", input);
  }

  async forgeEnvironment(location: WslLocation): Promise<Record<string, string>> {
    return this.commandCall(location, "/v1/forge/environment", {});
  }

  async processExec(
    location: WslLocation,
    input: WslProcessExecInput,
  ): Promise<WslProcessExecResult> {
    return this.commandCall<WslProcessExecResult>(location, "/v1/process/exec", input);
  }

  async processBatch(
    location: WslLocation,
    input: { commands: WslProcessExecInput[]; timeoutMs?: number },
  ): Promise<{ results: WslProcessExecResult[] }> {
    return this.commandCall<{ results: WslProcessExecResult[] }>(
      location,
      "/v1/process/batch",
      input,
    );
  }

  /**
   * Subscribe to filesystem changes through the native wslexec watch helper.
   */
  async watch(
    location: WslLocation,
    options: { paths: { path: string; scope: WslWatchScope }[]; ignore?: string[] },
    onEvent: (event: WslWatchEvent) => void,
  ): Promise<{ subscriptionId: string; unsubscribe: () => Promise<void> }> {
    const subscriptionId = randomUUID();
    await this.watches.subscribe(
      location.distro,
      subscriptionId,
      {
        projectRoot: location.linuxPath,
        paths: options.paths,
        ignore: options.ignore ?? [],
      },
      onEvent,
    );
    let disposed = false;
    return {
      subscriptionId,
      unsubscribe: async () => {
        if (disposed) return;
        disposed = true;
        await this.watches.unsubscribe(location.distro, subscriptionId).catch((error) => {
          console.warn(`[wsl-bridge] unsubscribe ${subscriptionId} failed:`, error);
        });
      },
    };
  }

  private commandCall<T>(location: WslLocation, op: string, body: unknown): Promise<T> {
    return this.commands.request<T>(location.distro, op, body, bridgeRequestTimeoutMs(body));
  }
}

export type WslLocation = Extract<ProjectLocation, { kind: "wsl" }>;

export interface WslDirEntry {
  name: string;
  type: "file" | "directory" | "symlink" | "other";
  /** Only set when `type === "symlink"`. Indicates the resolved target's kind. */
  isDirectoryLink?: boolean;
  /** Populated only when the request asked for `includeChildCount`. */
  hasChildren?: boolean;
}

export interface WslStatResult {
  path: string;
  exists: boolean;
  isDirectory?: boolean;
  isFile?: boolean;
  isSymlink?: boolean;
  size?: number;
  mtimeMs?: number;
  /** Present when `exists === false`; mirrors Node's `err.code`. */
  code?: string;
}

export interface WslFindEntry {
  path: string;
  name: string;
  type: "file" | "directory";
  mtimeMs?: number;
}

export type WslReadFileResult =
  | { tooLarge: true; size: number; mtimeMs: number }
  | { tooLarge?: false; size: number; mtimeMs: number; contentBase64: string };

export interface WslWriteFileResult {
  mtimeMs: number;
  size: number;
}

export interface WslGitExecInput {
  cwd: string;
  args: string[];
  env?: Record<string, string>;
  loginEnv?: boolean;
  timeoutMs?: number;
  /** Written to stdin then closed; defaults to 1 MiB, with a forge-only opt-in on processExec. */
  input?: string;
}

export interface WslGitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  signal?: string;
  error?: string;
  timedOut?: boolean;
}

export interface WslProcessExecInput extends WslGitExecInput {
  command: string;
  /** Opt-in stdin cap for the authenticated native forge HTTP helper. */
  maxInputBytes?: number;
  /** Bounded opt-in output cap, currently used only by the native forge HTTP helper. */
  maxOutputBytes?: number;
}

export type WslProcessExecResult = WslGitExecResult;
