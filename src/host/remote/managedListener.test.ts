import { createServer } from "node:http";
import { connect } from "node:net";
import { get } from "node:https";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HttpServerConnections } from "@/shared/httpServerConnections";
import { ManagedListener } from "./managedListener";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "./nativeRemoteProfile.testFixtures";
import { generateSelfSignedTlsMaterial } from "./server/tlsMaterial";

const root = createNativeRemoteProfile();
function fixture() {
  const listener = new ManagedListener(root());
  const server = createServer((req, res) => {
    const socket = req.socket;
    res.end(
      JSON.stringify({
        peer: socket.remoteAddress,
        address: socket.localAddress,
        port: socket.localPort,
        tls: "encrypted" in socket && socket.encrypted,
      }),
    );
  });
  const connections = new HttpServerConnections(server);
  const options = { host: "127.0.0.1", port: 0 };
  return {
    listener,
    host: { server, options, stopping: false, tls: null },
    close: () => Promise.all([listener.close(), connections.close(500)]),
  };
}

it("preserves peer identity despite forwarding headers, refuses port collisions and releases the port", async () => {
  const a = fixture(),
    b = fixture();
  try {
    const port = await a.listener.bind(a.host);
    expect(a.host.server.listening).toBe(false);
    b.host.options.port = port;
    await expect(b.listener.bind(b.host)).rejects.toMatchObject({ code: "EADDRINUSE" });
    const response = await fetch("http://127.0.0.1:" + port, {
      headers: { "X-Forwarded-For": "192.0.2.1", Forwarded: "for=192.0.2.2" },
    });
    expect(await response.json()).toEqual({
      peer: "127.0.0.1",
      address: "127.0.0.1",
      port,
      tls: false,
    });
    await a.close();
    expect(await b.listener.bind(b.host)).toBe(port);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it("requires LAN consent in the native host independently of the router", async () => {
  const a = fixture();
  try {
    await expect(
      a.listener.bind({
        ...a.host,
        options: { host: "0.0.0.0", port: 0, plaintextLanAcknowledged: false },
      }),
    ).rejects.toThrow(/plaintext LAN/);
  } finally {
    await a.close();
  }
});

it("refuses rotated certificates and mismatched keys, then serves HTTPS with the original pair", async () => {
  const a = fixture();
  const generated = generateSelfSignedTlsMaterial();
  const other = generateSelfSignedTlsMaterial();
  const tls = {
    certPath: join(root(), "cert.pem"),
    keyPath: join(root(), "key.pem"),
    fingerprint: generated.fingerprint,
  };
  const host = { ...a.host, tls };
  try {
    writeFileSync(tls.certPath, other.cert);
    writeFileSync(tls.keyPath, other.key, { mode: 0o600 });
    await expect(a.listener.bind(host)).rejects.toThrow(/certificate changed/);
    writeFileSync(tls.certPath, generated.cert);
    await expect(a.listener.bind(host)).rejects.toThrow(/cannot be used together/);
    writeFileSync(tls.keyPath, generated.key);
    const port = await a.listener.bind(host);
    const data = await new Promise<string>((resolve, reject) => {
      get({ hostname: "127.0.0.1", port, ca: generated.cert, agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve(body));
        res.on("error", reject);
      }).on("error", reject);
    });
    expect(JSON.parse(data)).toMatchObject({ tls: true, port });
  } finally {
    await a.close();
  }
});

async function exchange(port: number, request: string) {
  const socket = connect({ host: "127.0.0.1", port });
  socket.setTimeout(3500, () => socket.destroy(new Error("Timed out waiting for HTTP response")));
  try {
    socket.write(request);
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  } finally {
    socket.destroy();
  }
}

it("rejects ambiguous authority before invoking the private handler", async () => {
  const a = fixture();
  let requests = 0;
  a.host.server.on("request", () => requests++);
  try {
    const port = await a.listener.bind(a.host);
    const response = await exchange(
      port,
      "GET / HTTP/1.1\r\nHost: localhost\r\nHost: example.invalid\r\nConnection: close\r\n\r\n",
    );
    expect(response).toMatch(/^HTTP\/1\.1 400 /);
    expect(requests).toBe(0);
  } finally {
    await a.close();
  }
});

it("streams chunked uploads and preserves the next request on a persistent connection", async () => {
  const a = fixture();
  a.host.server.removeAllListeners("request");
  a.host.server.on("request", (req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (part) => (text += part));
    req.on("end", () => res.end(req.url + "=" + text));
  });
  try {
    const port = await a.listener.bind(a.host);
    const response = await exchange(
      port,
      "POST /first HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n3\r\none\r\n3\r\ntwo\r\n0\r\n\r\nGET /last HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    expect(response.match(/HTTP\/1\.1 200 /g)).toHaveLength(2);
    expect(response).toMatch(/\/first=onetwo[\s\S]*\/last=/);
  } finally {
    await a.close();
  }
});

it("retains read-ahead on both sides of a protocol upgrade", async () => {
  const a = fixture();
  a.host.server.on("upgrade", (_req, socket, head) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfrom-handler:",
    );
    if (head.length) socket.end(head);
    else socket.once("data", (bytes) => socket.end(bytes));
  });
  try {
    const port = await a.listener.bind(a.host);
    const response = await exchange(
      port,
      "GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfrom-peer",
    );
    expect(response).toMatch(/^HTTP\/1\.1 101 /);
    expect(response).toContain("from-handler:from-peer");
  } finally {
    await a.close();
  }
});
