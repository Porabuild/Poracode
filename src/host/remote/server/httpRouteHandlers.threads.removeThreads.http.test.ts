import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import "@/host/db/nativeReads.testFixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import { RemoteClientError, RemoteDesktopClient } from "@/shared/remote/client";
import type { Project, RemoteThreadCommand } from "@/shared/contracts";
import { initDatabase } from "@/host/db/connection";
import { closeDatabase } from "@/host/db";
import { dbGetThread, dbGetThreads } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { nativeBindingEnv, sqliteAvailable, testThread } from "@/host/db/runtimeItems.testFixtures";
import {
  RemoteAccessServer,
  type RemoteAccessServerInfo,
  type RemoteAccessServerOptions,
} from "../RemoteAccessServer.testFixtures";

const servers: RemoteAccessServer[] = [];

const PROJECT: Project = {
  id: "proj-http-bulk",
  name: "Bulk Removal Project",
  location: { kind: "posix", path: "/repo/bulk" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

async function exchangePairingUrl(pairingUrl: string): Promise<string> {
  const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
  expect(credential).toBeTruthy();
  const response = await fetch(new URL("/oauth/token", new URL(pairingUrl).origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes: ["session:read", "session:operate"],
      client: { label: "Bulk removal HTTP test", deviceType: "mobile" },
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function openSocket(
  info: RemoteAccessServerInfo,
  token: string,
): Promise<{ ws: WebSocket; read: () => Promise<Record<string, unknown>> }> {
  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(ticketResponse.status).toBe(200);
  const { ticket } = (await ticketResponse.json()) as { ticket: string };
  const wsUrl = new URL("/ws", info.wsBaseUrl);
  wsUrl.searchParams.set("ticket", ticket);
  const ws = new WebSocket(wsUrl);
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(value: Record<string, unknown>) => void> = [];
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  const read = () =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const queued = queue.shift();
      if (queued) {
        resolve(queued);
        return;
      }
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for websocket message")),
        10_000,
      );
      waiters.push((value) => {
        clearTimeout(timeout);
        resolve(value);
      });
    });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  expect(await read()).toMatchObject({ type: "ready" });
  return { ws, read };
}

describe.skipIf(!sqliteAvailable)("remove-threads HTTP route and capability advertisement", () => {
  let dir: string;
  let info: RemoteAccessServerInfo;
  let token: string;
  const dispatchThreadCommand =
    vi.fn<NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>>();
  let template: ClosedDatabaseTemplate;
  const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>();

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(async () => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-http-remove-threads-"));
    const path = template.copyInto(dir);
    initDatabase(path, { schemaMode: "validate" });
    await startNativeTestWriter(path);
    dbUpsertProject(PROJECT, 0);
    dispatchThreadCommand.mockReset();
    dispatchThreadCommand.mockReturnValue(true);
    callSupervisor.mockReset();
    callSupervisor.mockResolvedValue(undefined as never);

    const server = new RemoteAccessServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-bulk-http", label: "Bulk HTTP desktop" },
      host: "127.0.0.1",
      port: 0,
      dispatchThreadCommand,
      callSupervisor,
    });
    servers.push(server);
    info = await server.start();
    token = await exchangePairingUrl(info.pairingUrl);
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((instance) => instance.dispose()));
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("advertises bulkThreadRemoval v1 on /.well-known/poracode/environment", async () => {
    const response = await fetch(new URL("/.well-known/poracode/environment", info.httpBaseUrl), {
      headers: {
        authorization: `Bearer ${token}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      capabilities?: { bulkThreadRemoval?: { versions?: number[] } };
    };
    expect(body.capabilities?.bulkThreadRemoval).toEqual({ versions: [1] });
  });

  it("confirms and broadcasts a durable delete while runtime and desktop cleanup are pending", async () => {
    dbUpsertThread({ ...testThread(), id: "removed", projectId: PROJECT.id }, 0);
    const close = Promise.withResolvers<void>();
    const mirror = Promise.withResolvers<boolean>();
    callSupervisor.mockImplementation(async (name) =>
      name === "closeThread" ? ((await close.promise) as never) : ([] as never),
    );
    dispatchThreadCommand.mockReturnValue(mirror.promise);
    const observer = await openSocket(info, token);
    const client = new RemoteDesktopClient(info.httpBaseUrl, token);
    const removal = client.sendThreadCommand({ kind: "delete", threadId: "removed" });
    const confirmed = vi.fn<() => void>();
    void removal.then(confirmed, () => undefined);
    try {
      await vi.waitFor(() => expect(confirmed).toHaveBeenCalledOnce());
      expect(dbGetThread("removed")).toBeNull();
      expect(callSupervisor).toHaveBeenCalledWith("closeThread", { threadId: "removed" });
      expect(dispatchThreadCommand).toHaveBeenCalledWith({ kind: "delete", threadId: "removed" });
      expect(await observer.read()).toMatchObject({
        type: "event",
        event: { type: "remote-threads-changed", threadIds: ["removed"], deleted: true },
      });
    } finally {
      close.resolve();
      mirror.resolve(true);
      await removal.catch(() => undefined);
      observer.ws.close();
    }
  });

  it.each(["success", "failure"] as const)(
    "hides a thread from another client's catalog during worktree cleanup and settles on %s",
    async (outcome) => {
      const threadId = "worktree-thread";
      const worktreePath = "/repo/owned-worktree";
      dbUpsertThread({ ...testThread(), id: threadId, projectId: PROJECT.id, worktreePath }, 0);
      const cleanup = Promise.withResolvers<void>();
      callSupervisor.mockImplementation(async (name) => {
        if (name === "gitListWorktrees") {
          return {
            worktrees: [{ path: worktreePath, branch: "feature", isMain: false, commit: "abc123" }],
          } as never;
        }
        if (name === "gitRemoveWorktree") await cleanup.promise;
        return [] as never;
      });

      const initiatingClient = new RemoteDesktopClient(info.httpBaseUrl, token);
      const observingClient = new RemoteDesktopClient(info.httpBaseUrl, token);
      const observer = await openSocket(info, token);
      const threads = async () => {
        const snapshot = await observingClient.boundedShellSnapshot();
        expect(snapshot.negotiation).toBe("bounded");
        return snapshot.page.threads;
      };
      let removal: Promise<string | null> | undefined;
      try {
        expect(await threads()).toMatchObject([{ id: threadId, archived: false }]);
        removal = initiatingClient
          .sendThreadCommand({
            kind: "delete-worktree-group",
            threadId,
            threadIds: [threadId],
            projectId: PROJECT.id,
            worktreePath,
          })
          .then(
            () => null,
            (error: unknown) => {
              if (error instanceof RemoteClientError) return error.code ?? null;
              throw error;
            },
          );
        expect(await observer.read()).toMatchObject({
          type: "event",
          event: { type: "remote-threads-changed", threadIds: [threadId] },
        });
        await vi.waitFor(() =>
          expect(callSupervisor).toHaveBeenCalledWith(
            "gitRemoveWorktree",
            expect.objectContaining({ path: worktreePath }),
          ),
        );
        expect(await threads()).toMatchObject([{ id: threadId, archived: true }]);
        expect(dbGetThread(threadId)?.archived).toBe(false);
        await expect(
          observingClient.sendThreadCommand({ kind: "delete", threadId }),
        ).rejects.toMatchObject({
          code: "thread_removal_in_progress",
        });

        const succeeded = outcome === "success";
        if (succeeded) cleanup.resolve();
        else cleanup.reject(new Error("failed to remove fixture worktree"));
        expect(await removal).toBe(succeeded ? null : "worktree_remove_failed");
        expect((await observer.read()).event).toEqual({
          type: "remote-threads-changed",
          threadIds: [threadId],
          ...(succeeded ? { deleted: true } : {}),
        });
        expect(await threads()).toMatchObject(succeeded ? [] : [{ id: threadId, archived: false }]);
      } finally {
        cleanup.resolve();
        await removal;
        observer.ws.close();
      }
    },
  );

  it("executes archive and delete remove-threads over POST /api/threads/:id/command and broadcasts all threadIds", async () => {
    dbUpsertThread(
      { ...testThread(), id: "t1", projectId: PROJECT.id, status: "idle", attention: "none" },
      0,
    );
    dbUpsertThread(
      { ...testThread(), id: "t2", projectId: PROJECT.id, status: "idle", attention: "none" },
      1,
    );
    dbUpsertThread(
      { ...testThread(), id: "t3", projectId: PROJECT.id, status: "idle", attention: "none" },
      2,
    );

    const { ws, read } = await openSocket(info, token);
    try {
      const archiveCommand: RemoteThreadCommand = {
        kind: "remove-threads",
        threadId: "t1",
        threadIds: ["t1", "t2"],
        action: "archive",
      };
      const archiveRes = await fetch(new URL("/api/threads/t1/command", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
        body: JSON.stringify(archiveCommand),
      });
      expect(archiveRes.status).toBe(200);
      expect(await archiveRes.json()).toEqual({ ok: true });
      expect(dbGetThread("t1")?.archived).toBe(true);
      expect(dbGetThread("t2")?.archived).toBe(true);
      expect(dbGetThread("t3")?.archived).toBe(false);
      expect(dispatchThreadCommand).toHaveBeenCalledWith(archiveCommand);

      const archiveEvent = await read();
      expect(archiveEvent).toMatchObject({
        type: "event",
        event: {
          type: "remote-threads-changed",
          threadIds: ["t1", "t2"],
        },
      });

      const deleteCommand: RemoteThreadCommand = {
        kind: "remove-threads",
        threadId: "t1",
        threadIds: ["t1", "t2"],
        action: "delete",
      };
      const deleteRes = await fetch(new URL("/api/threads/t1/command", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
        body: JSON.stringify(deleteCommand),
      });
      expect(deleteRes.status).toBe(200);
      expect(await deleteRes.json()).toEqual({ ok: true });
      expect(dbGetThreads().map((thread) => thread.id)).toEqual(["t3"]);
      expect(dispatchThreadCommand).toHaveBeenCalledWith(deleteCommand);

      const deleteEvent = await read();
      expect(deleteEvent).toMatchObject({
        type: "event",
        event: {
          type: "remote-threads-changed",
          threadIds: ["t1", "t2"],
        },
      });
    } finally {
      ws.close();
    }
  });
});
