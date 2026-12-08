import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnWslLineChild, type WslLineChildOpts } from "../wslChild";
import { deployFilesToWslHome, resolveWslHelpersDir } from "../wslDeploy";
import { probeDistroArch } from "../runtime";
import {
  WSLFS_BINARY_NAME,
  WSLFS_PROTOCOL_VERSION,
  type WslfsRequest,
  type WslfsResponse,
} from "./protocol";

/**
 * Client for the distro-local `poracode-wslfs` binary: one lazy NDJSON-stdio
 * daemon per distro, spawned through `wsl.exe` and serving filesystem verbs
 * with distro-local containment. Operations the binary does not implement
 * (or distros where it cannot stage or start) must fall back to the bridge —
 * this client only ever *fails closed*, never silently.
 *
 * Lifecycle mirrors `WslBridgeServer` in miniature: nothing happens until
 * the first request; concurrent first requests share one spawn; a dead or
 * timed-out daemon fails its pending requests and respawns lazily on the
 * next one. A distro whose daemon reports a protocol mismatch is pinned as
 * unsupported for the process lifetime — version skew means the staged
 * binary is stale, which re-staging on the next supervisor start fixes.
 */

export interface WslfsClientOptions {
  /** Test seam: replace the `wsl.exe` spawner. */
  spawn?: (opts: WslLineChildOpts) => ChildProcess;
  /** Test seam: replace staging. Return value shape mirrors deployFilesToWslHome. */
  deploy?: (
    distro: string,
    files: { src: string; relDest: string }[],
  ) => Promise<{ home: string; linuxBaseDir: string } | null>;
  /** Test seam: replace the arch probe. */
  probeArch?: (distro: string) => Promise<"x64" | "arm64" | null>;
  /** Override the helpers resources dir (defaults to resolveWslHelpersDir). */
  helpersDir?: string;
  /** Per-request timeout. Defaults to 30s — generous for large reads. */
  requestTimeoutMs?: number;
  onError?: (message: string, error?: unknown) => void;
}

interface PendingRequest {
  resolve: (response: WslfsResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DistroState {
  child: ChildProcess;
  /** Linux path of the staged binary inside this distro. */
  binaryPath: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Resolve the Windows-side staged binary for a distro architecture. */
export function wslfsBinaryPath(
  arch: "x64" | "arm64",
  helpersDir: string | undefined = resolveWslHelpersDir(),
): string | undefined {
  if (!helpersDir) return undefined;
  const candidate = join(helpersDir, "wslfs", `linux-${arch}`, WSLFS_BINARY_NAME);
  return existsSync(candidate) ? candidate : undefined;
}

export class WslfsClient {
  private readonly daemons = new Map<string, DistroState>();
  private readonly inFlight = new Map<string, Promise<DistroState | undefined>>();
  private readonly unsupported = new Set<string>();
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stdoutBuffers = new WeakMap<ChildProcess, string>();

  constructor(private readonly options: WslfsClientOptions = {}) {}

  private log(message: string, error?: unknown): void {
    this.options.onError?.(message, error);
  }

  /** True when this distro can serve a verb through the native daemon. */
  isSupported(distro: string): boolean {
    return !this.unsupported.has(distro);
  }

  private async ensureDaemon(distro: string): Promise<DistroState | undefined> {
    if (this.unsupported.has(distro)) return undefined;
    const existing = this.daemons.get(distro);
    if (existing && existing.child.exitCode === null && !existing.child.killed) {
      return existing;
    }
    const inFlight = this.inFlight.get(distro);
    if (inFlight) return inFlight;
    const starting = this.startDaemon(distro).finally(() => {
      this.inFlight.delete(distro);
    });
    this.inFlight.set(distro, starting);
    return starting;
  }

  private async startDaemon(distro: string): Promise<DistroState | undefined> {
    const probe = this.options.probeArch ?? ((d: string) => probeDistroArch(d, false, undefined));
    const arch = await probe(distro).catch(() => null);
    if (!arch) {
      this.log(`[wslfs] cannot detect architecture for distro "${distro}"`);
      return undefined;
    }
    const binary = wslfsBinaryPath(arch, this.options.helpersDir);
    if (!binary) {
      this.log(`[wslfs] no staged binary for linux-${arch}`);
      return undefined;
    }
    const deploy =
      this.options.deploy ??
      ((d: string, files: { src: string; relDest: string }[]) => deployFilesToWslHome(d, files));
    const deployed = await deploy(distro, [
      { src: binary, relDest: `wslfs/${WSLFS_BINARY_NAME}` },
    ]).catch((error) => {
      this.log(`[wslfs] staging failed for "${distro}"`, error);
      return null;
    });
    if (!deployed) return undefined;
    const linuxBinary = `${deployed.linuxBaseDir}/wslfs/${WSLFS_BINARY_NAME}`;

    const spawn = this.options.spawn ?? spawnWslLineChild;
    const child = spawn({
      distro,
      argv: [linuxBinary, "--serve-v1"],
      stdin: "pipe",
      onLine: (line) => this.onStdoutLine(child, line),
      onError: (error) => this.log(`[wslfs] daemon error in "${distro}"`, error),
    });
    const state: DistroState = { child, binaryPath: linuxBinary };
    child.on("exit", () => {
      if (this.daemons.get(distro)?.child === child) {
        this.daemons.delete(distro);
      }
      this.failPendingFor(child, new Error(`wslfs daemon exited in distro "${distro}"`));
    });
    this.daemons.set(distro, state);
    return state;
  }

  private onStdoutLine(child: ChildProcess, line: string): void {
    let response: WslfsResponse;
    try {
      response = JSON.parse(line) as WslfsResponse;
    } catch {
      this.log("[wslfs] ignoring non-JSON daemon output", line.slice(0, 200));
      return;
    }
    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.pending.delete(response.id);
    clearTimeout(entry.timer);
    if (response.code === "EPROTOCOL") {
      // Version skew: pin every distro whose daemon speaks the wrong
      // protocol as unsupported rather than retry-storming. The id-0
      // broadcast shape is impossible here because responses always echo
      // their request id, so pin on any EPROTOCOL response.
      for (const [distro, state] of this.daemons) {
        if (state.child === child) {
          this.unsupported.add(distro);
          this.log(`[wslfs] protocol mismatch in "${distro}"; falling back to bridge`);
        }
      }
    }
    entry.resolve(response);
  }

  private failPendingFor(child: ChildProcess, error: Error): void {
    // Pending entries do not track their child explicitly; the conservative
    // failure on any daemon exit is to fail only requests issued to that
    // child. Since each response carries its id and exits are rare, track
    // ownership at issue time.
    for (const [id, entry] of this.pending) {
      if ((entry as { child?: ChildProcess }).child === child) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.resolve({ id, error: error.message, code: "EDAEMON", status: 500 });
      }
    }
  }

  /**
   * Issue one request. Resolves with the daemon response — including error
   * responses, which callers branch on by `code` — and never rejects.
   * Returns `undefined` when the daemon cannot start, signaling fallback.
   */
  async request(
    distro: string,
    kind: string,
    fields: Omit<Partial<WslfsRequest>, "protocolVersion" | "id" | "kind">,
  ): Promise<WslfsResponse | undefined> {
    const state = await this.ensureDaemon(distro);
    if (!state) return undefined;
    const stdin = state.child.stdin;
    if (!stdin || state.child.exitCode !== null || state.child.killed) {
      return undefined;
    }
    const id = this.nextId++;
    const request: WslfsRequest = {
      protocolVersion: WSLFS_PROTOCOL_VERSION,
      id,
      kind,
      ...fields,
    };
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<WslfsResponse | undefined>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A timed-out filesystem request leaves the daemon in an unknown
        // state (the operation may still be running). Kill the daemon so no
        // stale response can ever be misattributed; it respawns lazily.
        try {
          state.child.kill();
        } catch {
          // Already dead.
        }
        resolvePromise({ id, error: "request timed out", code: "ETIMEOUT", status: 500 });
      }, timeoutMs);
      timer.unref();
      const entry: PendingRequest & { child?: ChildProcess } = {
        resolve: (response) => resolvePromise(response),
        timer,
        child: state.child,
      };
      this.pending.set(id, entry);
      try {
        stdin.write(`${JSON.stringify(request)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.log("[wslfs] failed to write request", error);
        resolvePromise(undefined);
      }
    });
  }

  /** Kill every daemon. Called on supervisor shutdown. */
  dispose(): void {
    for (const [, state] of this.daemons) {
      try {
        state.child.kill();
      } catch {
        // Already dead.
      }
    }
    this.daemons.clear();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve({ id, error: "client disposed", code: "EDISPOSED", status: 500 });
    }
    this.pending.clear();
  }

  /** Test introspection: live distro keys. */
  get activeDistros(): readonly string[] {
    return [...this.daemons.keys()];
  }
}
