import { createHash } from "node:crypto";
import {
  createServer,
  request,
  type IncomingMessage,
  type ServerResponse,
  type OutgoingHttpHeaders,
} from "node:http";
import type { Socket } from "node:net";
import {
  bloodFrontendCommandSchema,
  BLOOD_FRONTEND_PROTOCOL_VERSION,
} from "@/shared/bloodFrontend";
import type { DesktopFrontendPreference } from "./desktopFrontendPreference";
import {
  mergeBloodFrontendRuntime,
  readExperimentalRuntime,
  type BloodFrontendRuntimeStatus,
} from "@/shared/experimentalRuntime";
import { readBoundedNodeRequestBody } from "@/shared/http";

// v1 clients read the host directly, ignoring optional bootstrap metadata.
// Present the desktop-only fields on their authenticated settings replies.
// Only the grant issued for this bootstrap may access the projection. Hostd
// still authorizes each operation, including the operate scope on writes.
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
const oversized = () => new Error("Oversized desktop message.");

export async function delegatedDesktopSettings(
  pairingUrl: string,
  preference: DesktopFrontendPreference,
  status: BloodFrontendRuntimeStatus,
) {
  const parsed = bloodFrontendCommandSchema.safeParse({
    type: "bootstrap",
    protocolVersion: BLOOD_FRONTEND_PROTOCOL_VERSION,
    pairingUrl,
  });
  if (!parsed.success || !status.frontendAvailable) throw new Error("Invalid desktop bootstrap.");
  const target = new URL(pairingUrl);
  // Never downgrade or terminate a pinned TLS connection.
  if (target.protocol !== "http:") return { pairingUrl, close() {} };
  const bootstrap = fingerprint(new URLSearchParams(target.hash.slice(1)).get("token")!);
  const sockets = new Set<Socket>();
  const destination = {
    hostname: target.hostname === "[::1]" ? "::1" : target.hostname,
    port: Number(target.port || 80),
    agent: false as const,
  };
  let origin = "";
  let access: string | undefined;
  let refresh: string | undefined;
  let closed = false;
  const valid = (req: IncomingMessage) =>
    !closed &&
    req.headers.host === origin &&
    !req.headers.origin &&
    req.url?.startsWith("/") &&
    !req.url.startsWith("//");
  const headers = (req: IncomingMessage): OutgoingHttpHeaders => ({
    ...req.headers,
    host: target.host,
    "accept-encoding": "identity",
  });

  async function forward(req: IncomingMessage, res: ServerResponse) {
    if (!valid(req)) {
      res.writeHead(403).end();
      return;
    }
    const exchange = req.url === "/oauth/token" && req.method === "POST";
    const settings = req.url === "/api/settings" && (req.method === "GET" || req.method === "POST");
    const outgoing = headers(req);
    let bytes: Buffer | undefined;
    let choice: boolean | undefined;
    if (exchange || settings) {
      if (settings && (!access || fingerprint(req.headers.authorization ?? "") !== access)) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === "POST") {
        bytes = await readBoundedNodeRequestBody(
          req,
          exchange ? 65536 : 16 * 1024 * 1024,
          oversized,
        );
        const data = JSON.parse(bytes.toString()) as Record<string, unknown>;
        if (exchange) {
          const expected =
            data.grantType === "pairing-token" && !access
              ? bootstrap
              : data.grantType === "refresh_token"
                ? refresh
                : undefined;
          const value = data.grantType === "pairing-token" ? data.credential : data.refreshToken;
          if (!expected || typeof value !== "string" || fingerprint(value) !== expected) {
            res.writeHead(403).end();
            return;
          }
        } else if (typeof data.bloodFrontend === "boolean" && Object.keys(data).length === 1) {
          if (status.frontendEnvironmentOverride) {
            res.writeHead(403).end();
            return;
          }
          choice = data.bloodFrontend;
          // Ask the owner to authorize the same write route without writing
          // this shell preference to shared settings.
          bytes = Buffer.from("{}");
          delete outgoing["transfer-encoding"];
          outgoing["content-length"] = String(bytes.length);
        }
      }
    }
    if (closed || res.destroyed) return;
    const upstream = request({
      ...destination,
      path: req.url,
      method: req.method,
      headers: outgoing,
    });
    res.once("close", () => upstream.destroy());
    if (settings || exchange) upstream.setTimeout(30000, () => upstream.destroy());
    const reply = await new Promise<IncomingMessage>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.once("response", resolve);
      if (bytes) upstream.end(bytes);
      else req.pipe(upstream);
    });
    reply.on("error", () => res.destroy());
    if (reply.statusCode !== 200 || (!settings && !exchange)) {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
      return;
    }
    const contents = await readBoundedNodeRequestBody(
      reply,
      exchange ? 65536 : 16 * 1024 * 1024,
      oversized,
    );
    if (closed) return;
    const value = JSON.parse(contents.toString()) as Record<string, unknown>;
    let response = contents;
    if (exchange) {
      if (typeof value.accessToken !== "string" || !value.accessToken)
        throw new Error("Invalid desktop grant.");
      access = fingerprint("Bearer " + value.accessToken);
      refresh =
        typeof value.refreshToken === "string" ? fingerprint(value.refreshToken) : undefined;
    } else {
      const view = value.settings as Record<string, unknown>;
      if (!view || typeof view !== "object") throw new Error("Invalid desktop settings.");
      if (choice !== undefined) await preference.save(choice);
      view.bloodFrontend = preference.enabled;
      view.experimentalRuntime = mergeBloodFrontendRuntime(
        readExperimentalRuntime(view.experimentalRuntime),
        { ...status, activeFrontend: "blood" },
      );
      response = Buffer.from(JSON.stringify(value));
    }
    res
      .writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "content-length": response.length,
      })
      .end(response);
  }

  const server = createServer((req, res) => {
    req.on("error", () => res.destroy());
    void forward(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
  });
  server.maxConnections = 64;
  server.requestTimeout = 30000;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    if (!valid(req) || req.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.destroy();
      return;
    }
    const upstream = request({ ...destination, path: req.url, headers: headers(req) });
    socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.once("response", (reply) => {
      reply.destroy();
      socket.destroy();
    });
    upstream.once("upgrade", (reply, peer, buffer) => {
      if (closed || socket.destroyed) {
        peer.destroy();
        return;
      }
      peer.on("error", () => socket.destroy());
      socket.once("close", () => peer.destroy());
      peer.once("close", () => socket.destroy());
      socket.write("HTTP/1.1 101 Switching Protocols\r\n");
      for (let i = 0; i < reply.rawHeaders.length; i += 2)
        socket.write(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}\r\n`);
      socket.write("\r\n");
      if (buffer.length) socket.write(buffer);
      if (head.length) peer.write(head);
      socket.pipe(peer).pipe(socket);
    });
    upstream.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Desktop listener unavailable.");
  origin = "127.0.0.1:" + address.port;
  return {
    pairingUrl: "http://" + origin + "/" + target.hash,
    close() {
      if (closed) return;
      closed = true;
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
