// In-memory EventEmitter process doubles used by the client state-machine suites.
import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { FramedIpcChannel, FramedIpcSendCallback } from "./framedIpcTransport";

export function launchFramedChild(
  entry: string,
  env: NodeJS.ProcessEnv,
  _args?: readonly string[],
) {
  return fork(entry, [], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
}
export const childChannel = createNodeIpcTransport;
export const parentChannel = createProcessIpcTransport;
function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}
type NodeIpcSerializable = string | object | number | boolean | bigint;

/**
 * Adapter over Node's fork IPC (`ChildProcess.send` / `"message"` events) so
 * the supervisor client can switch between fork IPC and a framed socket
 * without changing its call sites. `close()` only detaches this adapter; the
 * supervisor process lifecycle stays with the caller.
 */
export class NodeIpcTransport extends EventEmitter implements FramedIpcChannel<unknown, unknown> {
  private readonly child: ChildProcess;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private closed = false;
  private watching = false;

  constructor(child: ChildProcess) {
    super();
    this.child = child;
  }

  get isConnected(): boolean {
    return !this.closed && this.child.connected;
  }

  send(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.closed || !this.child.connected) {
      const error = new Error("Node IPC transport is not connected.");
      if (callback) queueMicrotask(() => callback(error));
      return false;
    }

    let accepted = false;
    let completed = false;
    const finish = (error: Error | null): void => {
      if (completed) return;
      completed = true;
      queueMicrotask(() => {
        callback?.(error);
        if (!accepted && error === null) this.emit("drain");
      });
    };

    try {
      accepted = this.child.send(message as NodeIpcSerializable, (error) => {
        finish(error ?? null);
      });
    } catch (error) {
      finish(asError(error));
      return false;
    }
    return accepted;
  }

  onMessage(listener: (message: unknown) => void): () => void {
    if (this.closed) return () => undefined;
    this.messageListeners.add(listener);
    this.watch();
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener());
      return () => undefined;
    }
    this.closeListeners.add(listener);
    this.watch();
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.child.on("message", this.handleChildMessage);
    this.child.on("disconnect", this.handleChildClose);
    this.child.on("close", this.handleChildClose);
  }

  private detach(): void {
    if (!this.watching) return;
    this.watching = false;
    this.child.off("message", this.handleChildMessage);
    this.child.off("disconnect", this.handleChildClose);
    this.child.off("close", this.handleChildClose);
  }

  private readonly handleChildMessage = (message: unknown): void => {
    if (this.closed) return;
    for (const listener of this.messageListeners) listener(message);
  };

  private readonly handleChildClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
  };
}

/** Wrap a forked supervisor child's Node IPC channel in the transport interface. */
export function createNodeIpcTransport(child: ChildProcess): FramedIpcChannel<unknown, unknown> {
  return new NodeIpcTransport(child);
}

/**
 * The subset of the global `process` used by the fork-IPC adapter. Injectable
 * so tests can drive the adapter without a real parent channel.
 */
export interface ProcessIpcSource {
  readonly connected: boolean;
  send?(message: NodeIpcSerializable, callback?: FramedIpcSendCallback): boolean;
  on(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
}

/**
 * Adapter over the child side of Node's fork IPC (`process.send` /
 * `"message"` / `"disconnect"`). It lets the backend host use the same
 * `FramedIpcChannel` contract whether it was forked by Node or attached to a
 * framed socket. `close()` only detaches this adapter; the process lifecycle
 * stays with the caller.
 */
export class ProcessIpcTransport
  extends EventEmitter
  implements FramedIpcChannel<unknown, unknown>
{
  private readonly source: ProcessIpcSource;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private closed = false;
  private watching = false;

  constructor(source: ProcessIpcSource) {
    super();
    this.source = source;
  }

  get isConnected(): boolean {
    return !this.closed && this.source.connected;
  }

  send(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.closed || !this.source.connected || !this.source.send) {
      const error = new Error("Process IPC transport is not connected.");
      if (callback) queueMicrotask(() => callback(error));
      return false;
    }

    let accepted = false;
    let completed = false;
    const finish = (error: Error | null): void => {
      if (completed) return;
      completed = true;
      queueMicrotask(() => {
        callback?.(error);
        if (!accepted && error === null) this.emit("drain");
      });
    };

    try {
      accepted = this.source.send(message as NodeIpcSerializable, (error) => {
        finish(error ?? null);
      });
    } catch (error) {
      finish(asError(error));
      return false;
    }
    return accepted;
  }

  onMessage(listener: (message: unknown) => void): () => void {
    if (this.closed) return () => undefined;
    this.messageListeners.add(listener);
    this.watch();
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener());
      return () => undefined;
    }
    this.closeListeners.add(listener);
    this.watch();
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.source.on("message", this.handleSourceMessage);
    this.source.on("disconnect", this.handleSourceClose);
  }

  private detach(): void {
    if (!this.watching) return;
    this.watching = false;
    this.source.off("message", this.handleSourceMessage);
    this.source.off("disconnect", this.handleSourceClose);
  }

  private readonly handleSourceMessage = (message: unknown): void => {
    if (this.closed) return;
    for (const listener of this.messageListeners) listener(message);
  };

  private readonly handleSourceClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
  };
}

/**
 * Wrap this process's parent IPC channel (`process.send` / `"message"` /
 * `"disconnect"`) in the transport interface. Child processes such as the
 * backend host share the exact same channel contract as a framed socket.
 */
export function createProcessIpcTransport(
  source: ProcessIpcSource = process,
): FramedIpcChannel<unknown, unknown> {
  return new ProcessIpcTransport(source);
}
