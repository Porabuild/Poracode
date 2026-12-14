import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { NativeShellListeners } from "@/host/nativeShellListeners";

const HANDSHAKE_BYTES = 32;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const MAX_PENDING_CHANNELS = 1_024;

let sharedOwner: NativeShellListeners | undefined;
let sharedOwnerReferences = 0;

function acquireOwner(): NativeShellListeners {
  sharedOwner ??= new NativeShellListeners({ maxPendingRequests: 2_048 });
  sharedOwnerReferences += 1;
  return sharedOwner;
}

function releaseOwner(owner: NativeShellListeners): Promise<void> {
  if (sharedOwner !== owner) return Promise.resolve();
  sharedOwnerReferences = Math.max(0, sharedOwnerReferences - 1);
  if (sharedOwnerReferences > 0) return Promise.resolve();
  sharedOwner = undefined;
  return owner.close().catch(() => {});
}

interface PendingChannel {
  socket?: Socket;
  readonly secret: Buffer;
  readonly resolve: (socket: Socket) => void;
  readonly reject: (error: Error) => void;
  readonly signal: AbortSignal;
  readonly abort: () => void;
  accepted: boolean;
  settled: boolean;
}

export interface NativeLoopbackPoolOptions {
  readonly maxSockets?: number;
  readonly maxFreeSockets?: number;
  readonly timeout?: number;
  readonly keepAlive?: boolean;
}

/** Authenticated private socket broker for native loopback forwarding. */
export class NativeLoopbackPool {
  private readonly id = randomUUID();
  private owner?: NativeShellListeners;
  private readonly pending = new Map<string, PendingChannel>();
  private readonly channels = new WeakMap<Socket, string>();
  private readonly sockets = new Set<Socket>();
  private readonly handshakes = new Set<Socket>();
  private readonly inFlightCancels = new Set<Promise<void>>();
  private server: Server | undefined;
  private pipe: string | undefined;
  private directory: string | undefined;
  private starting: Promise<void> | undefined;
  private closing?: Promise<void>;
  private closeOwnerFlight?: Promise<void>;
  private openedNative = false;
  private readonly maxSockets: number;
  private readonly maxFreeSockets: number;
  private readonly timeout: number;
  private readonly keepAlive: boolean;

  constructor(options: NativeLoopbackPoolOptions = {}) {
    this.maxSockets = boundedInteger(options.maxSockets ?? 1_024, 1, 1_024, "maxSockets");
    this.keepAlive = options.keepAlive ?? true;
    if (typeof this.keepAlive !== "boolean") throw new TypeError("Invalid keepAlive option.");
    this.maxFreeSockets = this.keepAlive
      ? boundedInteger(options.maxFreeSockets ?? 8, 0, 256, "maxFreeSockets")
      : 0;
    this.timeout = boundedInteger(options.timeout ?? 0, 0, 60_000, "timeout");
  }

  async open(signal: AbortSignal): Promise<Socket> {
    if (this.closing) throw new Error("Native loopback pool is closed.");
    if (signal.aborted) throw abortError();
    if (this.pending.size >= MAX_PENDING_CHANNELS)
      throw new Error("Native loopback socket limit reached.");
    await this.ensureServer();
    if (this.closing) throw new Error("Native loopback pool is closed.");
    if (signal.aborted) throw abortError();

    const channel = randomUUID();
    const secret = randomBytes(32);
    const socket = await new Promise<Socket>((resolve, reject) => {
      let pending!: PendingChannel;
      const settle = (error?: Error, connected?: Socket) => {
        if (pending.settled) return;
        pending.settled = true;
        signal.removeEventListener("abort", pending.abort);
        this.pending.delete(channel);
        if (error) {
          if (pending.socket && !pending.socket.destroyed) pending.socket.destroy();
          void this.cancelChannel(channel);
          reject(error);
          return;
        }
        if (!connected) {
          reject(new Error("Native loopback handshake did not produce a socket."));
          return;
        }
        this.configureSocket(connected);
        resolve(connected);
      };
      pending = {
        resolve,
        reject,
        secret,
        signal,
        abort: () => settle(abortError()),
        accepted: false,
        settled: false,
      };
      this.pending.set(channel, pending);
      signal.addEventListener("abort", pending.abort, { once: true });
      this.openedNative = true;
      this.owner ??= acquireOwner();
      void this.owner
        .invoke<{ accepted: boolean }>("host.loopback.open", {
          id: this.id,
          channel,
          pipe: this.pipe,
          secret: secret.toString("base64url"),
          maxSockets: this.maxSockets,
          maxFreeSockets: this.maxFreeSockets,
          timeout: this.timeout,
        })
        .then((receipt) => {
          if (receipt?.accepted !== true) throw new Error("Native loopback channel was refused.");
          if (signal.aborted) throw abortError();
          pending.accepted = true;
          this.finishChannel(channel, pending);
        })
        .catch((error: unknown) => settle(asError(error)));
    });
    this.channels.set(socket, channel);
    return socket;
  }

  /** Closing the private pipe alone does not acknowledge native cancellation. */
  async cancel(socket: Socket): Promise<void> {
    const channel = this.channels.get(socket);
    if (!channel) return;
    this.channels.delete(socket);
    if (this.closing) return this.closing;
    await this.cancelChannel(channel);
  }

  destroy(): void {
    if (this.closing) return;
    this.closing = this.closeAll().catch(() => {});
  }

  private async ensureServer(): Promise<void> {
    if (this.server?.listening) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      if (process.platform === "win32") {
        this.pipe = `\\\\.\\pipe\\poracode-loopback-${randomUUID()}`;
      } else {
        this.directory = await mkdtemp("/tmp/pora-loop-");
        this.pipe = join(this.directory, "in");
      }
      const server = createServer((socket) => this.accept(socket));
      this.server = server;
      server.on("error", (error) => {
        for (const [channel, pending] of this.pending) this.failChannel(channel, pending, error);
      });
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(this.pipe!);
      });
    })().finally(() => {
      this.starting = undefined;
    });
    try {
      await this.starting;
    } catch (error) {
      this.server = undefined;
      const directory = this.directory;
      const pipe = this.pipe;
      this.directory = undefined;
      if (process.platform !== "win32" && pipe) await unlink(pipe).catch(() => {});
      if (directory) await rmdir(directory).catch(() => {});
      this.pipe = undefined;
      throw error;
    }
  }

  private accept(socket: Socket): void {
    socket.pause();
    if (this.closing || this.pending.size === 0 || this.handshakes.size >= MAX_PENDING_CHANNELS)
      return void socket.destroy();
    this.handshakes.add(socket);
    socket.once("close", () => this.handshakes.delete(socket));
    let selected: [string, PendingChannel] | undefined;
    let timer: NodeJS.Timeout;
    const reject = () => {
      clearTimeout(timer);
      socket.off("readable", read);
      if (selected)
        this.failChannel(selected[0], selected[1], new Error("Native loopback handshake failed."));
      socket.destroy();
    };
    const read = () => {
      const chunk = socket.read(HANDSHAKE_BYTES) as Buffer | null;
      if (!chunk) return;
      if (!selected) {
        for (const [channel, pending] of this.pending) {
          const expected = createHmac("sha256", pending.secret).update(channel, "ascii").digest();
          if (timingSafeEqual(expected, chunk)) {
            selected = [channel, pending];
            break;
          }
        }
        if (!selected) return reject();
      }
      const pending = selected[1];
      const proof = createHmac("sha256", pending.secret)
        .update(`accept:${selected[0]}`, "ascii")
        .digest();
      clearTimeout(timer);
      socket.off("readable", read);
      if (pending.settled || pending.signal.aborted || socket.destroyed)
        return void socket.destroy();
      pending.socket = socket;
      socket.write(proof, (error) => {
        if (error) {
          socket.destroy();
          this.failChannel(selected![0], pending, error);
          return;
        }
        this.finishChannel(selected![0], pending);
      });
    };
    timer = setTimeout(reject, HANDSHAKE_TIMEOUT_MS);
    socket.on("readable", read);
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(timer);
      if (selected && !selected[1].settled)
        this.failChannel(
          selected[0],
          selected[1],
          new Error("Native loopback socket closed during handshake."),
        );
    });
    read();
  }

  private finishChannel(channel: string, pending: PendingChannel): void {
    if (pending.settled || !pending.accepted || !pending.socket) return;
    if (pending.signal.aborted || pending.socket.destroyed) {
      this.failChannel(channel, pending, abortError());
      return;
    }
    pending.settled = true;
    pending.signal.removeEventListener("abort", pending.abort);
    this.pending.delete(channel);
    this.configureSocket(pending.socket);
    pending.resolve(pending.socket);
  }

  private failChannel(channel: string, pending: PendingChannel, error: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    pending.signal.removeEventListener("abort", pending.abort);
    this.pending.delete(channel);
    if (pending.socket && !pending.socket.destroyed) pending.socket.destroy();
    void this.cancelChannel(channel);
    pending.reject(error);
  }

  private cancelChannel(channel: string): Promise<void> {
    const flight = this.owner!.invoke("host.loopback.cancel", { id: this.id, channel }).then(
      () => undefined,
      () => undefined,
    );
    this.inFlightCancels.add(flight);
    void flight.finally(() => this.inFlightCancels.delete(flight));
    return flight;
  }

  private configureSocket(socket: Socket): void {
    socket.pause();
    socket.setKeepAlive(this.keepAlive);
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  private async closeAll(): Promise<void> {
    const cancellations: Promise<void>[] = [];
    for (const [channel, pending] of this.pending) {
      pending.settled = true;
      pending.signal.removeEventListener("abort", pending.abort);
      pending.reject(new Error("Native loopback pool is closed."));
      if (pending.socket && !pending.socket.destroyed) pending.socket.destroy();
      cancellations.push(this.cancelChannel(channel));
    }
    this.pending.clear();
    for (const socket of this.sockets) socket.destroy();
    for (const socket of this.handshakes) socket.destroy();
    await this.starting?.catch(() => {});
    await new Promise<void>((resolve) => {
      if (!this.server?.listening) return resolve();
      this.server.close(() => resolve());
    });
    await Promise.all(cancellations);
    await Promise.all(this.inFlightCancels);
    this.closeOwnerFlight ??= (
      this.openedNative
        ? this.owner!.invoke("host.loopback.close", { id: this.id })
            .then(() => undefined)
            .catch(() => {})
        : Promise.resolve()
    ).finally(() => (this.owner ? releaseOwner(this.owner) : Promise.resolve()));
    await this.closeOwnerFlight;
    const directory = this.directory;
    const pipe = this.pipe;
    this.directory = undefined;
    this.pipe = undefined;
    if (process.platform !== "win32" && pipe) await unlink(pipe).catch(() => {});
    if (directory) await rmdir(directory).catch(() => {});
  }
}

function boundedInteger(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new RangeError(`Invalid native loopback ${label}.`);
  return value;
}

function abortError(): Error {
  return Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
