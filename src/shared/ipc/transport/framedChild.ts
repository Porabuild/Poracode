import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, Socket } from "node:net";
import { Duplex } from "node:stream";
import {
  FramedIpcTransport,
  type FramedIpcChannel,
  type FramedIpcSendCallback,
} from "./framedIpcTransport";

// An inherited duplex pipe has one peer and no public name, TCP listener or
// token in the environment. Keep stdout and stderr available for diagnostics.
const CONTROL_FD = 3;
const MAX_READY_BYTES = 16 * 1024;
const JS_ENTRY_RE = /\.[cm]?js$/iu;

export function launchFramedChild(
  entry: string,
  env: NodeJS.ProcessEnv,
  args?: readonly string[],
): ChildProcess {
  if (args !== undefined && !JS_ENTRY_RE.test(entry)) {
    return spawn(entry, [...args], {
      // Pipe stdin as a parent-liveness fence for `--exit-on-stdin-eof` on the native binary.
      stdio: ["pipe", "pipe", "pipe", ...(process.platform === "win32" ? [] : ["pipe" as const])],
      env,
      windowsHide: true,
    });
  }
  return spawn(process.execPath, [entry], {
    stdio: ["ignore", "pipe", "pipe", process.platform === "win32" ? "overlapped" : "pipe"],
    env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
    windowsHide: true,
  });
}

class TcpDesktopReadyChannel implements FramedIpcChannel<unknown, unknown> {
  private inner: FramedIpcTransport | null = null;
  private closed = false;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly queued: Array<{ message: unknown; callback?: FramedIpcSendCallback }> = [];
  private readonly onStdoutData: (chunk: Buffer | string) => void;

  constructor(private readonly child: ChildProcess) {
    const parts: Buffer[] = [];
    let bytes = 0;
    this.onStdoutData = (chunk: Buffer | string) => {
      if (this.closed || this.inner) return;
      const data =
        typeof chunk === "string" ? Buffer.from(chunk.slice(0, MAX_READY_BYTES + 1)) : chunk;
      const newline = data.indexOf(10);
      const part = newline < 0 ? data : data.subarray(0, newline);
      if (bytes + part.length > MAX_READY_BYTES) {
        this.failOrClose(new Error("Desktop IPC ready line exceeds the limit."));
        return;
      }
      parts.push(Buffer.from(part));
      bytes += part.length;
      if (newline < 0) return;
      child.stdout?.off("data", this.onStdoutData);
      const line = Buffer.concat(parts, bytes).toString("utf8").trim();
      try {
        const parsed = JSON.parse(line) as {
          type?: string;
          desktopIpc?: { transport?: string; host?: string; port?: number; token?: string };
        } | null;
        const ipc = parsed?.desktopIpc;
        if (
          parsed?.type !== "ready" ||
          ipc?.transport !== "tcp" ||
          ipc.host !== "127.0.0.1" ||
          !Number.isInteger(ipc.port) ||
          !ipc.port ||
          ipc.port < 1 ||
          ipc.port > 65535 ||
          typeof ipc.token !== "string" ||
          !ipc.token.length ||
          ipc.token.length > 256 ||
          Array.from(ipc.token, (char) => char.charCodeAt(0)).some(
            (code) => code < 32 || code === 127,
          )
        ) {
          throw new Error("Invalid desktop IPC ready line.");
        }
        const socket = createConnection({ host: ipc.host, port: ipc.port });
        const inner = new FramedIpcTransport(socket, { role: "host", token: ipc.token });
        this.inner = inner;
        inner.onMessage((msg) => {
          for (const listener of [...this.messageListeners]) listener(msg);
        });
        inner.onClose((err) => {
          this.failOrClose(err);
        });
        for (const item of this.queued.splice(0)) {
          inner.send(item.message, item.callback);
        }
      } catch {
        // JSON parser errors can include the token-bearing input.
        this.failOrClose(new Error("Invalid desktop IPC ready line."));
      }
    };
    child.stdout?.on("data", this.onStdoutData);
    child.once("exit", () => {
      if (!this.inner) this.failOrClose(new Error("Host exited before desktop IPC ready line."));
    });
  }
  private failOrClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.child.stdout?.off("data", this.onStdoutData);
    const queued = this.queued.splice(0);
    for (const item of queued) item.callback?.(error ?? new Error("Channel closed."));
    for (const listener of [...this.closeListeners]) listener(error);
  }

  get isConnected(): boolean {
    return !this.closed && (this.inner ? this.inner.isConnected : true);
  }

  send(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.closed) {
      callback?.(new Error("Channel is closed."));
      return false;
    }
    if (this.inner) return this.inner.send(message, callback);
    this.queued.push(callback ? { message, callback } : { message });
    return true;
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.child.stdout?.off("data", this.onStdoutData);
    this.inner?.close();
    this.queued.splice(0);
  }
}

export function tcpDesktopReadyChannel(child: ChildProcess): FramedIpcChannel<unknown, unknown> {
  if (!child.stdout) {
    throw new Error("Missing child stdout for TCP desktop IPC ready channel.");
  }
  return new TcpDesktopReadyChannel(child);
}

export function childChannel(child: ChildProcess): FramedIpcChannel<unknown, unknown> {
  const pipe = child.stdio[CONTROL_FD];
  if (pipe instanceof Duplex) {
    return new FramedIpcTransport(pipe, { role: "host" });
  }
  if (process.platform === "win32" && child.stdout) {
    return new TcpDesktopReadyChannel(child);
  }
  throw new Error("Missing inherited host control pipe.");
}

export function parentChannel() {
  const pipe = new Socket({ fd: CONTROL_FD, readable: true, writable: true });
  return new FramedIpcTransport(pipe, { role: "supervisor" });
}
