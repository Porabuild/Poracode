import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { sha256Hex } from "@/shared/remote/contract/sha256";
import {
  configureBoundedCatalogController,
  disposeBoundedCatalog,
  installBoundedCatalogShellPage,
} from "@/renderer/state/remoteServers/catalog/boundedCatalogController";
import { prepareTerminalConnection } from "@/renderer/state/remoteServers/terminalCapabilities";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../fixtures/hostdTestFixture";
import { exchangeToken, openBufferedSocket } from "./helpers/testClient";

describe.each(["desktop", "helper"])("HTTP and socket budgets against %s hostd", (mode) => {
  let root: string;
  let host: StartedTestHostd;
  let api: RemoteDesktopClient;
  const traffic: { url: URL; bytes: number; encoding: string | null; status: number }[] = [];
  const paths = Array.from({ length: 10 }, (_, i) => `source-${i}.txt`);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "poracode-transport-"));
    const db = createMigratedTestDb(join(root, "state.sqlite"));
    try {
      const now = "2026-01-01T00:00:00.000Z";
      db.prepare(
        "INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES ('p','test','posix',?,?)",
      ).run(root, now);
      const thread =
        db.prepare(`INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
        VALUES (?,'p',?,'codex','{"model":"sample"}','idle','none',?,?)`);
      db.exec("BEGIN");
      for (let i = 0; i < 1000; i++) thread.run("t" + i, "Sample thread " + i, now, now);
      const item =
        db.prepare(`INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
         VALUES ('t0',?,?,'user_message','completed','{"content":[{"kind":"text","text":"needle"}]}','{}')`);
      for (let i = 1; i <= 65; i++) item.run("item" + i, i);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    for (const path of paths) writeFileSync(join(root, path), "unchanged " + path);
    host = await startTestHostd({ dataRoot: root, extraArgs: ["--host-mode", mode] });
    if (!host.pairingToken) throw new Error("Missing pairing token");
    const { accessToken, status } = await exchangeToken(host.httpBaseUrl, host.pairingToken);
    if (status !== 200) throw new Error(`Host token exchange failed with status ${status}`);
    api = new RemoteDesktopClient(host.httpBaseUrl, accessToken, async (url, init) => {
      const response = await fetch(url, {
        ...init,
        headers: { ...init?.headers, "accept-encoding": "gzip" },
      } as RequestInit);
      traffic.push({
        url: new URL(url),
        bytes: Number(response.headers.get("content-length")),
        encoding: response.headers.get("content-encoding"),
        status: response.status,
      });
      return response;
    });
  });
  beforeEach(() => {
    traffic.length = 0;
  });
  afterAll(async () => {
    try {
      await host?.dispose();
    } finally {
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  it("paints one compressed page and walks membership without downloading thread rows twice", async () => {
    const first = await api.boundedShellSnapshot({ threadLimit: 100 });
    if (first.negotiation !== "bounded") throw new Error("Missing bounded catalog");
    expect(first.page.threads).toHaveLength(100);
    expect(traffic).toHaveLength(1);
    expect(traffic[0]?.encoding).toBe("gzip");
    expect(traffic[0]?.bytes).toBeGreaterThan(0);
    expect(traffic[0]!.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(first.page)) / 2);
    await api.boundedShellSnapshot({ threadLimit: 100 });
    expect(traffic[1]).toMatchObject({ status: 304, bytes: 0 });

    let threads: Thread[] = [];
    const failures: unknown[] = [];
    const membership = new Set<string>();
    const read = vi.spyOn(api, "boundedThreadListPage");
    const key = "test-" + mode;
    configureBoundedCatalogController(
      { id: key, ownsConnection: (id) => id === key },
      {
        connectionIdentity: () => ({ generation: 1, identity: key, client: api }),
        runtimeThreads: () => threads,
        runtimeProjects: () => [],
        runtimeStatus: () => "online",
        commitThreadRows: (_, rows) => {
          threads = rows;
        },
        commitProjectRows: () => {},
        removeThreadRows: () => {},
        removeProjectRows: () => {},
        withClient: (_, run) => run(api),
        reportProtocolError: (_, error) => failures.push(error),
        appliedThreadSeq: () => undefined,
        connectionSeq: () => first.page.snapshotSeq,
        bumpConnectionSeq: () => {},
        protectedThreadIds: () => new Set(),
        isForeground: () => true,
        manualOrderConvergence: { generation: () => 0, apply: () => {} },
      },
    );
    try {
      installBoundedCatalogShellPage(key, first.page, 0);
      await vi.waitFor(
        () => {
          membership.clear();
          let duplicateRows = 0;
          for (const entry of read.mock.settledResults) {
            if (entry.type !== "fulfilled" || entry.value.negotiation !== "bounded") continue;
            const page = entry.value.page;
            if (page.inventoryIds) {
              duplicateRows += page.threads.length;
              for (const id of page.inventoryIds) membership.add(id);
            }
          }
          expect(duplicateRows).toBe(0);
          expect(threads).toHaveLength(1000);
          expect(membership.size).toBe(1000);
        },
        { timeout: 10000 },
      );
      expect(failures).toEqual([]);
      expect(membership).toEqual(new Set(threads.map((row) => row.id)));
      const pages = traffic.filter((r) => r.url.pathname === "/api/threads");
      expect(pages.filter((r) => r.url.searchParams.get("mode") === "page")).toHaveLength(9);
      expect(pages.filter((r) => r.url.searchParams.get("mode") === "inventory")).toHaveLength(5);
      expect(
        pages.every(
          (r) =>
            r.url.searchParams.get("mode") !== "inventory" ||
            r.url.searchParams.get("inventoryIds") === "v1",
        ),
      ).toBe(true);
      expect(pages.reduce((sum, page) => sum + page.bytes, 0)).toBeLessThan(100_000);
    } finally {
      read.mockRestore();
      disposeBoundedCatalog(key);
    }
    const legacy = await api.boundedThreadListPage({ mode: "inventory", limit: 10 });
    expect(legacy.page.threads).toHaveLength(10);
    expect(legacy.page.inventoryIds).toBeUndefined();
  });

  it("negotiates search once through multiple indexing rounds", async () => {
    await api.environment();
    for (let i = 0; i < 3; i++) {
      const page = await api.searchConversations({ query: "needle" });
      expect(page.indexing).toBe(i < 2);
    }
    expect(traffic.map((r) => r.url.pathname)).toEqual([
      "/.well-known/poracode/environment",
      ...Array<string>(3).fill("/api/search/conversations"),
    ]);
  });

  it("checks ten text revisions in one authorized call without returning file bodies", async () => {
    const location = { kind: "posix" as const, path: root };
    const revisions = await api.projectFileRevisions(location, paths);
    expect(traffic.map((r) => r.url.pathname)).toEqual(["/api/git/call"]);
    expect(revisions?.map((row) => row?.sha256)).toEqual(
      paths.map((path) => sha256Hex("unchanged " + path)),
    );
    writeFileSync(join(root, paths[0]!), "revised");
    const updated = await api.projectFileRevisions(location, paths);
    expect(updated?.[0]?.sha256).toBe(sha256Hex("revised"));
    expect(updated?.slice(1)).toEqual(revisions?.slice(1));
    await expect(api.projectFileRevisions(location, ["../outside"])).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      api.projectFileRevisions({ ...location, path: join(root, "outside") }, paths),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("resumes the missed window with one ticket and one descriptor, without another snapshot", async () => {
    const base = await api.boundedShellSnapshot();
    const epoch = base.page.snapshotEpoch;
    if (!epoch) throw new Error("Missing snapshot epoch");
    for (let i = 0; i < 3; i++)
      await api.projectCommand(
        { kind: "update", projectId: "p", patch: { name: "updated" + i } },
        { commandId: randomUUID() },
      );
    traffic.length = 0;
    const { ticket } = await prepareTerminalConnection(api);
    const socket = openBufferedSocket(host.wsBaseUrl, ticket, {
      eventEpoch: epoch,
      lastSeenSeq: base.page.snapshotSeq,
    });
    try {
      const ready = (await socket.next()) as { type: string; seq: number };
      expect(ready.type).toBe("ready");
      // The host may publish its own Git state between the commands.
      const missed: string[] = [];
      for (let seq = base.page.snapshotSeq + 1; seq <= ready.seq; seq++) {
        const message = await socket.next();
        expect(message).toMatchObject({ type: "event", seq });
        missed.push(JSON.stringify(message));
      }
      const renamed = missed.flatMap((event) => /"name":"(updated\d)"/.exec(event)?.[1] ?? []);
      expect(renamed).toEqual(["updated0", "updated1", "updated2"]);
      expect(traffic.map((r) => r.url.pathname).sort()).toEqual([
        "/.well-known/poracode/environment",
        "/api/auth/websocket-ticket",
      ]);
    } finally {
      socket.ws.close();
    }
  });
});
