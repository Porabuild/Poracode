import { createServer } from "node:http";
import { connect, createServer as createBridge, type Server, type Socket } from "node:net";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { serveHttpApplication } from "./httpApplicationChannel";
import { requestNativeStaticAsset } from "./staticClientApp";

const sockets: Socket[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) return resolve();
          server.close(() => resolve());
        }),
    ),
  );
});

function frame(value: Buffer | object): Buffer {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

async function openAdapter(
  onRequest: (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void,
) {
  const app = createServer(onRequest);
  const bridge = createBridge((socket) => serveHttpApplication(socket, app));
  servers.push(app, bridge);
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const address = bridge.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener address.");
  const socket = connect(address.port, "127.0.0.1");
  sockets.push(socket);
  await once(socket, "connect");
  return { socket, app, bridge };
}

async function readExactly(socket: Socket, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  while (size < length) {
    const chunk = socket.read(length - size) as Buffer | null;
    if (chunk) {
      chunks.push(chunk);
      size += chunk.length;
      continue;
    }
    if (socket.destroyed || socket.readableEnded) throw new Error("Unexpected EOF in frame");
    await once(socket, "readable");
  }
  return Buffer.concat(chunks, length);
}

async function readFrame(socket: Socket): Promise<Buffer> {
  const header = await readExactly(socket, 4);
  return readExactly(socket, header.readUInt32BE(0));
}

const request = {
  method: "POST",
  url: "/stream",
  version: "1.1",
  rawHeaders: ["host", "localhost", "cookie", "a=1", "cookie", "b=2"],
  headers: { host: "localhost", cookie: "a=1; b=2" },
};

it("uses Rust-normalized headers and serializes response headers before body frames", async () => {
  const received = Promise.withResolvers<string>();
  const { socket } = await openAdapter((req, res) => {
    expect(req.headers.cookie).toBe("a=1; b=2");
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (part: string) => {
      body += part;
    });
    req.on("end", () => {
      res.writeHead(201, { "set-cookie": ["a=1", "b=2"] });
      res.write("first-");
      res.end(body);
      received.resolve(body);
    });
  });
  socket.write(Buffer.concat([frame(request), frame(Buffer.from("payload")), Buffer.alloc(4)]));
  await expect(received.promise).resolves.toBe("payload");
  const metadata = JSON.parse((await readFrame(socket)).toString("utf8")) as {
    status: number;
    rawHeaders: string[];
  };
  expect(metadata.status).toBe(201);
  expect(metadata.rawHeaders).toEqual(["set-cookie", "a=1", "set-cookie", "b=2"]);
  expect((await readFrame(socket)).toString()).toBe("first-");
  expect((await readFrame(socket)).toString()).toBe("payload");
  expect((await readFrame(socket)).length).toBe(0);
});

it("hands upgrade bytes to the existing WebSocket handler without consuming them", async () => {
  const received = Promise.withResolvers<string>();
  const { socket, app } = await openAdapter(() => {});
  app.on("upgrade", (_req, upgraded, head) => {
    expect(head).toHaveLength(0);
    upgraded.once("data", (chunk: Buffer) => received.resolve(chunk.toString()));
  });
  socket.write(
    Buffer.concat([
      frame({
        ...request,
        method: "GET",
        url: "/api/ws",
        rawHeaders: ["host", "localhost", "connection", "Upgrade", "upgrade", "websocket"],
        headers: { host: "localhost", connection: "Upgrade", upgrade: "websocket" },
        upgrade: true,
      }),
      Buffer.from("frame-data"),
    ]),
  );
  await expect(received.promise).resolves.toBe("frame-data");
});

it("places an admitted static asset directive and CORS headers in the HTTP reply head", async () => {
  const { socket } = await openAdapter((req, res) => {
    res.setHeader("access-control-allow-origin", "https://client.example");
    expect(requestNativeStaticAsset(req, res, { relativePath: "assets/client.js" })).toBe(true);
  });
  socket.write(
    Buffer.concat([
      frame({
        ...request,
        method: "GET",
        rawHeaders: ["host", "localhost", "range", "bytes=0-3", "accept-encoding", "gzip"],
        headers: { host: "localhost", range: "bytes=0-3", "accept-encoding": "gzip" },
      }),
      Buffer.alloc(4),
    ]),
  );
  const response = JSON.parse((await readFrame(socket)).toString("utf8")) as {
    asset: { relativePath: string; method: string; range?: string; acceptEncoding?: string };
    rawHeaders: string[];
  };
  expect(response.asset).toEqual({
    relativePath: "assets/client.js",
    method: "GET",
    range: "bytes=0-3",
    acceptEncoding: "gzip",
  });
  expect(response.rawHeaders).toEqual(["access-control-allow-origin", "https://client.example"]);
  expect((await readFrame(socket)).length).toBe(0);
});

it("rejects malformed header pairs and closes the private connection", async () => {
  const { socket } = await openAdapter(() => {});
  socket.write(frame({ ...request, rawHeaders: ["Host"] }));
  await once(socket, "close");
  expect(socket.destroyed).toBe(true);
});

it("destroys the private socket without throwing when ECONNRESET arrives after response finish", async () => {
  let serverSocket: Socket | undefined;
  const app = createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  const bridge = createBridge((socket) => {
    serverSocket = socket;
    serveHttpApplication(socket, app);
  });
  servers.push(app, bridge);
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const address = bridge.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener address.");
  const client = connect(address.port, "127.0.0.1");
  sockets.push(client);
  await once(client, "connect");
  client.write(Buffer.concat([frame({ ...request, method: "GET" }), Buffer.alloc(4)]));
  await readFrame(client);
  await readFrame(client);
  await readFrame(client);
  expect(serverSocket).toBeDefined();
  const closed = new Promise<void>((resolve) => serverSocket!.once("close", resolve));
  const resetError = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  serverSocket!.emit("error", resetError);
  await closed;
  expect(serverSocket!.destroyed).toBe(true);
});
