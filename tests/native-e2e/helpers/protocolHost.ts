import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../../fixtures/hostdTestFixture";
import { FIXTURE_PROJECT_ID, FIXTURE_THREAD_ID } from "../harness/labFixtures";
import { exchangeToken } from "./testClient";

export interface SupervisorCall {
  type: string;
  payload: Record<string, unknown>;
}

// Keep HTTP, authentication, persistence and dispatch in the production process.
// Only the downstream supervisor is substituted so write tests cannot launch
// providers, publish a PR, or operate on a real device.
export async function startProtocolHost(
  mode: string,
  respond: (call: SupervisorCall) => unknown,
  scopes?: string[],
) {
  const root = mkdtempSync(join(tmpdir(), "poracode-wire-"));
  const location = { kind: process.platform === "win32" ? "windows" : "posix", path: root };
  const token = randomUUID();
  const calls: SupervisorCall[] = [];
  // Each host reads its recent checkouts once at startup, ending with a project
  // snapshot. Tests compare exact calls, so that read has to finish first.
  const startup = new EventEmitter();
  const startupRead = once(startup, "read", { signal: AbortSignal.timeout(15_000) });
  startupRead.catch(() => {});
  let transport: FramedIpcTransport | undefined;
  let host: StartedTestHostd | undefined;
  const server = createServer((socket) => {
    const channel = new FramedIpcTransport(socket, { role: "supervisor", expectedToken: token });
    transport = channel;
    channel.onMessage((raw) => {
      const { id, type, payload } = raw as SupervisorCall & { id?: string };
      if (!id) return;
      const call = { type, payload };
      calls.push(call);
      const data = respond(call);
      channel.send(
        data instanceof Error
          ? { replyTo: id, ok: false, error: data.message }
          : { replyTo: id, ok: true, data: data ?? null },
      );
      if (type === "gitProjectSnapshot") startup.emit("read");
    });
  });
  async function dispose() {
    try {
      await host?.dispose();
    } finally {
      transport?.close();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
  try {
    const db = createMigratedTestDb(join(root, "state.sqlite"));
    try {
      const now = "2026-01-01T00:00:00.000Z";
      db.prepare(
        "INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES (?,?,?,?,?)",
      ).run(FIXTURE_PROJECT_ID, "fixture", location.kind, root, now);
      db.prepare(`INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
      VALUES (?,?,'test','fixture','{"model":"sample"}','idle','none',?,?)`).run(
        FIXTURE_THREAD_ID,
        FIXTURE_PROJECT_ID,
        now,
        now,
      );
      db.prepare(`INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
      VALUES (?,'item-fixture-assistant',1,'user_message','completed','{}','{}')`).run(
        FIXTURE_THREAD_ID,
      );
    } finally {
      db.close();
    }
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({ memory: { enabled: true, learning: false, syncEnabled: true } }),
    );
    writeFileSync(
      join(root, "preview.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    host = await startTestHostd({
      dataRoot: root,
      extraArgs: [
        "--host-mode",
        mode,
        "--supervisor-framed-addr",
        `127.0.0.1:${address.port}`,
        "--supervisor-framed-token",
        token,
      ],
    });
    if (!host.pairingToken) throw new Error("Missing pairing token");
    const session = await exchangeToken(host.httpBaseUrl, host.pairingToken, scopes);
    if (session.status !== 200) throw new Error(`Pairing failed with HTTP ${session.status}`);
    await startupRead;
    const headers = {
      authorization: `Bearer ${session.accessToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    return { host, headers, location, calls, dispose, session };
  } catch (error) {
    await dispose();
    throw error;
  }
}
