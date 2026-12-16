import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import { createNativeWebSocket } from "./nativeWebSocket";

export interface SocketAcceptor {
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    accept: (ws: WebSocket) => void,
  ): void;
  close(callback?: () => void): void;
}
export interface RemoteSocketAcceptor extends SocketAcceptor {
  once(event: "close", callback: () => void): unknown;
  createSibling(maxPayload: number): SocketAcceptor;
}

/** Each private pipe carries one authenticated upgrade. Only hostd
 * validates and writes the public handshake and WebSocket frames. */
export class NativeWebSocketServer extends EventEmitter implements RemoteSocketAcceptor {
  private readonly clients = new Set<WebSocket>();
  private closing = false;
  private closed = false;
  constructor(
    private readonly maxPayload: number,
    private readonly preview = false,
  ) {
    super();
  }
  createSibling(maxPayload: number) {
    return new NativeWebSocketServer(maxPayload, true);
  }
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    accept: (ws: WebSocket) => void,
  ) {
    if (this.closing || head.length !== 0 || !(socket instanceof Socket) || socket.destroyed) {
      socket.destroy();
      return;
    }
    const negotiate = !this.preview && !!req.headers["sec-websocket-extensions"];
    socket.write("PORACODE-WS/1 " + this.maxPayload + " " + (negotiate ? "1" : "0") + "\r\n\r\n");
    const ws = createNativeWebSocket(socket, { maxPayload: this.maxPayload });
    this.clients.add(ws);
    ws.once("close", () => {
      this.clients.delete(ws);
      this.finish();
    });
    if (this.preview) {
      // Preview traffic has its own admission policy. Bound control replies
      // independently when a video client stops reading.
      let outstandingPongs = 0;
      ws.on("ping", (payload: Buffer) => {
        if (ws.readyState !== ws.OPEN) return;
        if (outstandingPongs >= 64) return ws.terminate();
        outstandingPongs++;
        ws.pong(payload, false, () => {
          outstandingPongs--;
        });
      });
    }
    try {
      accept(ws);
    } catch (error) {
      ws.terminate();
      throw error;
    }
  }
  close(callback?: () => void) {
    if (this.closed) {
      callback?.();
      return;
    }
    if (callback) this.once("close", callback);
    this.closing = true;
    this.finish();
  }
  private finish() {
    if (this.closing && !this.closed && !this.clients.size) {
      this.closed = true;
      this.emit("close");
    }
  }
}
