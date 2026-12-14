import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { readExecdArtifact } from "@/shared/execdArtifact";
import { execdResource } from "@/shared/runtimeResourceInventory";
import type { ExecdTarget } from "@/shared/contracts/execdArtifact";
import { processEnvRecord } from "../processEnv";
import { resolveWslHelpersDir } from "../wsl/wslDeploy";
import {
  registerManagedPty,
  type IDisposable,
  type IPty,
  type IPtyForkOptions,
  type IExitEvent,
  type ManagedPtyCustody,
} from "./managedPty";

export interface ExecdPtyAssets {
  resourcesDirectory?: string;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function execdTargetForHost(
  platform: string = process.platform,
  arch: string = process.arch,
): ExecdTarget | undefined {
  if (arch !== "x64" && arch !== "arm64") return undefined;
  if (platform === "win32") return arch === "arm64" ? "win32-arm64" : "win32-x64";
  if (platform === "darwin") return arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux-x64";
  return undefined;
}

function devBinaryCandidates(): string[] {
  const name = process.platform === "win32" ? "poracode-execd.exe" : "poracode-execd";
  const candidates: string[] = [];
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth++) {
      candidates.push(join(dir, "native", "target", "debug", name));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Bundled layouts without a source tree simply skip this candidate.
  }
  candidates.push(join(process.cwd(), "native", "target", "debug", name));
  return candidates;
}

function packagedBinaryPath(target: ExecdTarget): string | undefined {
  const resourcesPath = process.resourcesPath;
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) return undefined;
  const root = join(resourcesPath, "execd");
  try {
    execdResource(root);
    return readExecdArtifact(root, target).path;
  } catch {
    // A packaged layout without the staged manifest still resolves below.
  }
  const names =
    process.platform === "win32"
      ? ["poracode-execd.exe", "execd-v1.exe"]
      : ["poracode-execd", "execd-v1"];
  for (const name of names) {
    const candidate = join(root, target, name);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve the `poracode-execd` binary used by both the custody daemon and
 * the `--pty` bridge, in order: explicit environment configuration, the
 * packaged `process.resourcesPath/execd/<target>/<bin>` artifact, the staged
 * runtime artifact, then a cargo debug build.
 */
export function resolveExecdBinaryPath(assets: ExecdPtyAssets = {}): string | undefined {
  const configured = process.env.PORACODE_EXECD_BIN;
  if (configured) {
    const candidate = resolve(configured);
    if (isFile(candidate)) return candidate;
  }
  const target = execdTargetForHost();
  if (target) {
    const packaged = packagedBinaryPath(target);
    if (packaged) return packaged;
  }
  const helpers = resolveWslHelpersDir();
  const resources = assets.resourcesDirectory ?? (helpers ? dirname(helpers) : undefined);
  if (target && resources) {
    try {
      const root = join(resources, "execd");
      execdResource(root);
      return readExecdArtifact(root, target).path;
    } catch {
      // Fall through to the explicit/dev candidates below.
    }
  }
  return devBinaryCandidates().find((candidate) => isFile(candidate));
}

type BridgeFrame =
  | { type: "started"; pid: number }
  | { type: "data"; data: string }
  | { type: "exit"; exitCode: number; signal?: number };

/** One uncontrolled PTY backed by a `poracode-execd --pty` bridge child. */
export class ExecdBridgePty implements IPty, ManagedPtyCustody {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: IExitEvent) => void>();
  private readonly decoder = new StringDecoder("utf8");
  private readonly pendingData: string[] = [];
  private processId = 0;
  private columns: number;
  private lines: number;
  private flowControl: boolean;
  private paused = false;
  private exited = false;
  private closing = false;
  private readonly bridgeClosed = Promise.withResolvers<void>();
  private receivedExit = false;
  private carry = Buffer.alloc(0);

  get closed(): Promise<void> {
    return this.bridgeClosed.promise;
  }
  get exitConfirmed(): boolean {
    return this.receivedExit;
  }
  close(): Promise<void> {
    this.kill();
    return this.closed;
  }

  constructor(
    private readonly command: string,
    args: string[],
    binaryPath: string,
    options: IPtyForkOptions = {},
  ) {
    this.columns = options.cols ?? 80;
    this.lines = options.rows ?? 24;
    this.flowControl = options.handleFlowControl ?? false;
    this.flowControlPause = options.flowControlPause;
    this.flowControlResume = options.flowControlResume;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env ?? processEnvRecord())) {
      if (typeof value === "string") env[key] = value;
    }
    this.child = spawn(binaryPath, ["--pty"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr.resume();
    this.child.stdin.on("error", () => {});
    this.child.stdout.on("error", () => this.finish(1));
    this.child.once("error", () => this.finish(1));
    this.child.once("close", () => {
      this.finish(1);
      this.bridgeClosed.resolve();
    });
    // The bridge owns even the interval before the started frame. Never use
    // a cached child PID to signal or infer exit of a native PTY.
    registerManagedPty(this, this);
    this.writeBridge({
      command,
      args,
      cwd: options.cwd ?? process.cwd(),
      env,
      cols: this.columns,
      rows: this.lines,
    });
  }

  private flowControlPause: string | undefined;
  private flowControlResume: string | undefined;

  get pid(): number {
    return this.processId;
  }
  get cols(): number {
    return this.columns;
  }
  get rows(): number {
    return this.lines;
  }
  get process(): string {
    return basename(this.command);
  }
  get handleFlowControl(): boolean {
    return this.flowControl;
  }
  set handleFlowControl(enabled: boolean) {
    this.flowControl = enabled;
  }

  readonly onData = (listener: (data: string) => unknown): IDisposable => {
    this.dataListeners.add(listener);
    return {
      dispose: () => {
        this.dataListeners.delete(listener);
      },
    };
  };
  readonly onExit = (listener: (event: IExitEvent) => unknown): IDisposable => {
    this.exitListeners.add(listener);
    return {
      dispose: () => {
        this.exitListeners.delete(listener);
      },
    };
  };

  write(data: string | Buffer): void {
    if (this.exited) return;
    if (this.flowControl && typeof data === "string") {
      if (data === (this.flowControlPause || "\x13")) {
        this.pause();
        return;
      }
      if (data === (this.flowControlResume || "\x11")) {
        this.resume();
        return;
      }
    }
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    this.writeBridge({ type: "input", data: bytes.toString("base64") });
  }

  resize(cols: number, rows: number): void {
    if (this.exited) throw new Error("Cannot resize a pty that has already exited");
    if (
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > 32_767 ||
      rows > 32_767
    )
      throw new Error("Invalid terminal dimensions.");
    this.columns = cols;
    this.lines = rows;
    this.writeBridge({ type: "resize", cols, rows });
  }

  clear(): void {}

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.flushPending();
  }

  kill(signal?: string): void {
    if (this.exited) return;
    // No signal means retire the owned PTY. An explicit signal is a
    // separate operation (e.g. interrupt) and must not arm retirement.
    if (signal !== undefined) {
      this.writeBridge({ type: "kill", signal });
      return;
    }
    if (this.closing) return;
    this.closing = true;
    this.writeBridge({ type: "kill" });
  }

  private writeBridge(frame: Record<string, unknown>): void {
    if (this.exited || this.child.stdin.destroyed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // The bridge child is gone; its close handler drives the exit event.
    }
  }

  private onStdout(chunk: Buffer): void {
    this.carry = Buffer.concat([this.carry, chunk]);
    for (;;) {
      const end = this.carry.indexOf(10);
      if (end < 0) return;
      const line = this.carry.subarray(0, end).toString("utf8");
      this.carry = Buffer.from(this.carry.subarray(end + 1));
      if (line.trim()) this.onFrame(line);
    }
  }

  private onFrame(line: string): void {
    let frame: BridgeFrame;
    try {
      frame = JSON.parse(line) as BridgeFrame;
    } catch {
      return;
    }
    switch (frame.type) {
      case "started":
        if (typeof frame.pid === "number" && frame.pid > 0) this.processId = frame.pid;
        return;
      case "data": {
        const decoded = this.decoder.write(Buffer.from(frame.data, "base64"));
        if (!decoded) return;
        if (this.paused) {
          this.pendingData.push(decoded);
          return;
        }
        for (const listener of this.dataListeners) listener(decoded);
        return;
      }
      case "exit":
        this.receivedExit = typeof frame.exitCode === "number";
        this.finish(
          typeof frame.exitCode === "number" ? frame.exitCode : 1,
          typeof frame.signal === "number" ? frame.signal : undefined,
        );
        return;
    }
  }

  private flushPending(): void {
    while (this.pendingData.length > 0 && !this.paused) {
      const data = this.pendingData.shift()!;
      for (const listener of this.dataListeners) listener(data);
    }
  }

  private finish(exitCode: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    const tail = this.decoder.end();
    if (tail) this.pendingData.push(tail);
    this.paused = false;
    this.flushPending();
    const event: IExitEvent = signal !== undefined ? { exitCode, signal } : { exitCode };
    for (const listener of this.exitListeners) listener(event);
    this.dataListeners.clear();
    this.exitListeners.clear();
    try {
      this.child.stdin.end();
    } catch {
      // Already closed.
    }
  }
}

export function spawnExecdPty(
  command: string,
  args: string[],
  options: IPtyForkOptions = {},
  assets: ExecdPtyAssets = {},
): IPty {
  const binary = resolveExecdBinaryPath(assets);
  if (!binary)
    throw new Error(
      "The poracode-execd PTY bridge binary is unavailable. Rebuild the runtime or set PORACODE_EXECD_BIN.",
    );
  return new ExecdBridgePty(command, args, binary, options);
}
