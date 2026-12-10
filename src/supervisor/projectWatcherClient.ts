import { spawn } from "node:child_process";
import { resolveGitNativeHelperBinary } from "./git/gitExecWorkerClient";
import { GIT_HELPER_PROTOCOL_VERSION } from "./git/gitNativeHelperProtocol";
import type {
  ProjectWatchCommand,
  ProjectWatchMessage,
  ProjectWatchScope,
} from "./projectWatcherProtocol";

interface Subscription {
  rootPath: string;
  onChanged: (scope: ProjectWatchScope, gitChanged?: boolean) => void;
  onError: ((error: Error) => void) | undefined;
  resolve: () => void;
  reject: (error: Error) => void;
  ready: boolean;
  recovering: boolean;
}

interface Backend {
  ready: boolean;
  readySince?: number;
  post: (command: ProjectWatchCommand) => void;
  close: () => Promise<void>;
  startupTimer?: ReturnType<typeof setTimeout>;
}

function isWatchMessage(value: unknown): value is ProjectWatchMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return (
    message.protocolVersion === GIT_HELPER_PROTOCOL_VERSION &&
    Number.isSafeInteger(message.id) &&
    Number(message.id) >= 0 &&
    (message.kind === "ready" ||
      message.kind === "unwatched" ||
      (message.kind === "changed" &&
        (message.scope === "git" || message.scope === "worktree") &&
        (message.gitChanged === undefined || typeof message.gitChanged === "boolean")) ||
      (message.kind === "error" && typeof message.error === "string"))
  );
}

/** One off-supervisor watcher owner, shared by every local project and worktree. */
export class ProjectWatcherClient {
  private readonly subscriptions = new Map<number, Subscription>();
  private nextId = 1;
  private backend: Backend | undefined;
  private nativeRestarts = 0;
  private disposed = false;
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly options: { nativeBinaryPath?: string | false } = {}) {}

  watch(
    rootPath: string,
    onChanged: (scope: ProjectWatchScope, gitChanged?: boolean) => void,
    onError?: (error: Error) => void,
  ): {
    ready: Promise<void>;
    unsubscribe: () => void;
  } {
    if (this.disposed) throw new Error("Project watcher disposed");
    const id = this.nextId++;
    const ready = new Promise<void>((resolve, reject) => {
      this.subscriptions.set(id, {
        rootPath,
        onChanged,
        onError,
        resolve,
        reject,
        ready: false,
        recovering: false,
      });
    });
    const existing = this.backend;
    this.ensureBackend();
    if (existing?.ready && this.backend === existing) this.postWatch(existing, id, rootPath);
    return {
      ready,
      unsubscribe: () => {
        const entry = this.subscriptions.get(id);
        if (!entry) return;
        this.subscriptions.delete(id);
        entry.resolve();
        const backend = this.backend;
        if (backend?.ready)
          this.post(backend, { protocolVersion: GIT_HELPER_PROTOCOL_VERSION, id, kind: "unwatch" });
        if (this.subscriptions.size === 0 && backend)
          queueMicrotask(() => {
            if (this.subscriptions.size === 0 && this.backend === backend)
              this.closeBackend(backend);
          });
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.subscriptions.values()) entry.resolve();
    this.subscriptions.clear();
    if (this.backend) this.closeBackend(this.backend);
    await Promise.all(this.closing);
  }

  private ensureBackend(): void {
    if (this.backend || this.disposed || this.subscriptions.size === 0) return;
    const binary =
      this.options.nativeBinaryPath === false
        ? undefined
        : (this.options.nativeBinaryPath ?? resolveGitNativeHelperBinary());
    if (!binary) {
      this.rejectSubscriptions(
        new Error("Project watcher unavailable: poracode-git-helper --watch-v3 binary not found"),
      );
      return;
    }
    try {
      this.startNative(binary);
    } catch (error) {
      const backend = this.backend;
      if (backend) this.failBackend(backend, error);
      else this.rejectSubscriptions(error);
    }
  }

  private armStartup(backend: Backend): void {
    backend.startupTimer = setTimeout(
      () => this.failBackend(backend, new Error("Project watcher startup timed out")),
      5_000,
    );
    backend.startupTimer.unref();
  }

  private startNative(binary: string): void {
    const child = spawn(binary, ["--watch-v3"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const backend: Backend = {
      ready: false,
      post: (command) => {
        child.stdin.write(`${JSON.stringify(command)}\n`);
      },
      close: async () => {
        child.stdin.destroy();
        child.kill();
        await exited;
      },
    };
    this.backend = backend;
    child.unref();
    child.stdout.setEncoding("utf8");
    let buffer = "";
    child.stdout.on("data", (chunk: string) => {
      if (this.backend !== backend) return;
      buffer += chunk;
      // Watch replies contain no file paths or event arrays. A flood or a
      // mismatched binary must not grow a supervisor-side buffer indefinitely.
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 64 * 1024) {
          this.failBackend(backend, new Error("Project watcher response exceeded limit"));
          return;
        }
        try {
          this.receive(backend, JSON.parse(line));
        } catch (error) {
          this.failBackend(backend, error);
          return;
        }
        if (this.backend !== backend) return;
      }
      if (buffer.length > 64 * 1024)
        this.failBackend(backend, new Error("Project watcher response exceeded limit"));
    });
    child.stdin.on("error", (error) => this.failBackend(backend, error));
    child.on("error", (error) => this.failBackend(backend, error));
    child.on("close", (code) =>
      this.failBackend(backend, new Error(`Project watcher exited (${code})`)),
    );
    this.armStartup(backend);
  }

  private receive(backend: Backend, value: unknown): void {
    if (this.backend !== backend) return;
    if (!isWatchMessage(value)) {
      this.failBackend(backend, new Error("Incompatible project watcher protocol"));
      return;
    }
    if (value.id === 0) {
      if (value.kind !== "ready" || backend.ready) {
        this.failBackend(
          backend,
          new Error(value.kind === "error" ? value.error : "Invalid watcher handshake"),
        );
        return;
      }
      clearTimeout(backend.startupTimer);
      backend.ready = true;
      backend.readySince = Date.now();
      for (const [id, entry] of this.subscriptions) this.postWatch(backend, id, entry.rootPath);
      return;
    }
    const entry = this.subscriptions.get(value.id);
    if (!entry || !backend.ready) return;
    if (value.kind === "ready") {
      entry.ready = true;
      entry.resolve();
      if (entry.recovering) {
        entry.recovering = false;
        entry.onChanged("git");
        entry.onChanged("worktree");
      }
    } else if (value.kind === "changed") {
      if (entry.ready) {
        if (value.gitChanged === false) entry.onChanged(value.scope, false);
        else entry.onChanged(value.scope);
      }
    } else if (value.kind === "error") {
      if (entry.ready) {
        entry.ready = false;
        entry.recovering = true;
        this.postWatch(backend, value.id, entry.rootPath);
      } else {
        this.rejectSubscription(value.id, entry, new Error(value.error));
        this.post(backend, {
          protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
          id: value.id,
          kind: "unwatch",
        });
      }
    }
  }

  private postWatch(backend: Backend, id: number, rootPath: string): void {
    this.post(backend, {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id,
      kind: "watch",
      rootPath,
    });
  }

  private post(backend: Backend, command: ProjectWatchCommand): void {
    try {
      backend.post(command);
    } catch (error) {
      this.failBackend(backend, error);
    }
  }

  private failBackend(backend: Backend, error: unknown): void {
    if (this.backend !== backend) return;
    this.closeBackend(backend);
    for (const entry of this.subscriptions.values()) {
      entry.recovering ||= entry.ready;
      entry.ready = false;
    }
    if (this.subscriptions.size === 0) return;
    if (this.nativeRestarts++ >= 1) {
      this.rejectSubscriptions(error);
      console.warn("[watcher] Off-supervisor watcher failed:", error);
      return;
    }
    this.ensureBackend();
  }

  private closeBackend(backend: Backend): void {
    if (this.backend === backend) this.backend = undefined;
    clearTimeout(backend.startupTimer);
    // Credit healthy runs on failure and on a clean final unwatch.
    if (backend.readySince !== undefined && Date.now() - backend.readySince >= 30_000) {
      this.nativeRestarts = 0;
    }
    const closing = backend
      .close()
      .catch(() => {})
      .finally(() => this.closing.delete(closing));
    this.closing.add(closing);
    void closing;
  }

  private rejectSubscriptions(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const [id, entry] of this.subscriptions) this.rejectSubscription(id, entry, failure);
  }

  private rejectSubscription(id: number, entry: Subscription, error: Error): void {
    this.subscriptions.delete(id);
    entry.reject(error);
    if (entry.recovering) {
      entry.onChanged("git");
      entry.onChanged("worktree");
    }
    entry.onError?.(error);
  }
}
