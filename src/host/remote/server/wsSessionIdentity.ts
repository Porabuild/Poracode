import type { WebSocket } from "ws";

const identityBySocket = new WeakMap<WebSocket, { connectionId: string; leaseId: string }>();

export function bindWebSocketSessionIdentity(
  socket: WebSocket,
  identity: { connectionId: string; leaseId: string },
): void {
  identityBySocket.set(socket, identity);
}

export function webSocketSessionIdentityOf(
  socket: WebSocket,
): { connectionId: string; leaseId: string } | undefined {
  return identityBySocket.get(socket);
}
