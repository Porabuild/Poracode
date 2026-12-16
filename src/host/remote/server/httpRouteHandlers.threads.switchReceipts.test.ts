import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import {
  HOST_RESOURCE_BUSY_CODE,
  HostResourceAdmissionRefusalError,
} from "@/shared/hostResourceAdmission";
import {
  hasExplicitThreadRuntimeSelection,
  REMOTE_RUNTIME_PROCEDURE_PATH,
  REMOTE_RUNTIME_START_PATH,
} from "@/shared/remote/protocol";
import { closeDatabase } from "@/host/db";
import { initDatabase, getSqlite } from "@/host/db/connection";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { persistThreadStateEvent } from "./threadStatePersistence.testFixtures";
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
import { SupervisorClient } from "@/host/supervisor/SupervisorClient";

/**
 * B2 correctness for the provider-switch variant of `/api/threads/start`: the
 * dispatch marker must sit at the true effect boundary. A pure rejection
 * (durable row is not GUI / the switch source provider is stale) happens before
 * the row retarget, the renderer mirror or the supervisor call, so the first
 * response is a definite 409 and the receipt records `failed`; a same-id retry
 * is a definite `command_failed`. Anything at or after the retarget — including
 * a host-resource admission refusal — stays `uncertain`, and a previously
 * uncertain receipt is never downgraded by a later validation rejection.
 */
const GUI = "thread-switch-gui";
const TERMINAL = "thread-switch-terminal";

function busyRefusal() {
  return new HostResourceAdmissionRefusalError(
    "Host agent-session capacity is full: limit 1 (active 1, pending 0). Retry after 1000ms.",
    { code: HOST_RESOURCE_BUSY_CODE, retryAfterMs: 1_000 },
  );
}

async function exchangePairingUrl(pairingUrl: string): Promise<string> {
  const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
  expect(credential).toBeTruthy();
  const response = await fetch(new URL("/oauth/token", new URL(pairingUrl).origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes: ["session:operate", "session:read"],
      client: { label: "Switch receipt test", deviceType: "mobile" },
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

function receiptState(commandId: string): string | undefined {
  return (
    getSqlite()
      .prepare("SELECT state FROM remote_command_receipts WHERE command_id = ?")
      .get(commandId) as { state: string } | undefined
  )?.state;
}

let template: ClosedDatabaseTemplate | undefined;

afterAll(() => {
  template?.cleanup();
  template = undefined;
});

describe.skipIf(!sqliteAvailable).each(["/api/threads/start", "/api/git/call"])(
  "provider-switch validation receipts via %s",
  (route) => {
    let dir: string;
    let info: RemoteAccessServerInfo;
    let token: string;
    let server: RemoteAccessServer;
    let callSupervisor: ReturnType<typeof vi.fn<RemoteAccessServerOptions["callSupervisor"]>>;
    let dispatched: ReturnType<
      typeof vi.fn<NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>>
    >;

    beforeEach(async () => {
      if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      dir = mkdtempSync(join(tmpdir(), "poracode-switch-receipts-"));
      template ??= createClosedDatabaseTemplate(nativeBindingEnv);
      initDatabase(template.copyInto(dir));
      await startNativeTestWriter(join(dir, "state.sqlite"));
      dbUpsertProject(
        {
          id: "project-1",
          name: "Switch project",
          location: { kind: "posix", path: "/tmp/project" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        0,
      );
      dbUpsertThread({ ...testThread(), id: GUI, presentationMode: "gui" }, 0);
      dbUpsertThread({ ...testThread(), id: TERMINAL, presentationMode: "terminal" }, 1);
      callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => ({ threadId: GUI }) as never,
      );
      dispatched = vi.fn<NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>>(
        () => true,
      );
      server = new RemoteAccessServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor,
        dispatchThreadCommand: dispatched,
      } satisfies RemoteAccessServerOptions);
      info = await server.start();
      token = await exchangePairingUrl(info.pairingUrl);
      callSupervisor.mockClear();
    });

    afterEach(async () => {
      await server.dispose();
      await closeAsyncDatabaseWrites();
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    });

    const post = (commandId: string, body: Record<string, unknown>): Promise<Response> =>
      fetch(
        new URL(
          hasExplicitThreadRuntimeSelection(body)
            ? route === "/api/git/call"
              ? REMOTE_RUNTIME_PROCEDURE_PATH
              : REMOTE_RUNTIME_START_PATH
            : route,
          info.httpBaseUrl,
        ),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
            "x-poracode-command-id": commandId,
          },
          body: JSON.stringify(
            route === "/api/git/call" ? { procedure: "startThread", payload: body } : body,
          ),
        },
      );

    const switchBody = (threadId: string, fromAgentKind: string, agentKind = "claude") => ({
      threadId,
      projectLocation: { kind: "posix", path: "/tmp/project" },
      agentKind,
      config: { model: `${agentKind}-model` },
      prompt: "continue",
      initialSize: { cols: 120, rows: 30 },
      presentationMode: "gui",
      providerSwitch: { fromAgentKind },
    });

    const retiredSessionRef = {
      providerSessionId: "retired-cursor-cli",
      discoveredAt: "2026-07-26T00:00:00Z",
    };
    function seedRetiredSource() {
      dbUpsertThread(
        {
          ...testThread(),
          id: GUI,
          agentKind: "cursor:work",
          agentInstanceId: "retired-instance",
          config: { model: "old-model" },
          sessionRef: retiredSessionRef,
          presentationMode: "gui",
          status: "idle",
        },
        0,
      );
    }

    it.each([
      { agentKind: "grok:personal", runtimeVariant: "sdk", providerSessionId: "sdk:new-session" },
      { agentKind: "target-fixture", runtimeVariant: undefined, providerSessionId: "new-session" },
    ])(
      "hands off retired Cursor history to $agentKind and reopens its new session",
      async ({ agentKind, runtimeVariant, providerSessionId }) => {
        seedRetiredSource();
        const { providerSwitch: _switch, ...resume } = switchBody(GUI, "grok:work", "grok:work");
        const refused = await post("resume-retired", { ...resume, sessionRef: retiredSessionRef });
        expect(refused.status).toBe(400);
        await expect(refused.json()).resolves.toMatchObject({
          error: {
            code: "unsupported_runtime_selection",
            message: expect.stringContaining("retired Cursor CLI"),
          },
        });
        expect(callSupervisor).not.toHaveBeenCalled();

        const config = { model: "target-model", ...(runtimeVariant ? { runtimeVariant } : {}) };
        const sessionRef = { providerSessionId, discoveredAt: "2026-10-11T00:00:00Z" };
        const body = {
          ...switchBody(GUI, "grok:work", agentKind),
          agentInstanceId: "target-instance",
          config,
        };
        callSupervisor.mockImplementationOnce(async (_name, payload) => {
          expect(payload).toMatchObject({ agentKind, config, agentInstanceId: "target-instance" });
          expect(dbGetThread(GUI)).toMatchObject({
            agentKind,
            config,
            agentInstanceId: "target-instance",
          });
          expect(dbGetThread(GUI)?.sessionRef).toBeUndefined();
          persistThreadStateEvent({
            type: "thread-state",
            threadId: GUI,
            agentKind,
            status: "idle",
            attention: "none",
            canResumeWithConfig: true,
            config,
            sessionRef,
          });
          return { threadId: GUI } as never;
        });
        expect((await post("switch-retired", body)).status).toBe(200);
        await closeAsyncDatabaseWrites();
        closeDatabase();
        initDatabase(join(dir, "state.sqlite"));
        await startNativeTestWriter(join(dir, "state.sqlite"));
        expect(dbGetThread(GUI)).toMatchObject({ agentKind, config, sessionRef });
        const reopen = await fetch(
          new URL(
            runtimeVariant ? REMOTE_RUNTIME_START_PATH : "/api/threads/start",
            info.httpBaseUrl,
          ),
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
            },
            body: JSON.stringify({
              ...body,
              prompt: "",
              ensureRunning: true,
              providerSwitch: undefined,
            }),
          },
        );
        expect(reopen.status).toBe(200);
        expect(callSupervisor).toHaveBeenLastCalledWith(
          "ensureThreadRunning",
          expect.objectContaining({
            agentKind,
            config,
            sessionRef,
            agentInstanceId: "target-instance",
          }),
        );
      },
    );

    it.each([false, true])(
      "rolls back only before the target records a session (target recorded: %s)",
      async (targetRecorded) => {
        seedRetiredSource();
        const previous = dbGetThread(GUI)!;
        const body = switchBody(GUI, previous.agentKind, "target-fixture");
        const nextRef = { providerSessionId: "live-target", discoveredAt: "2026-10-11T00:00:00Z" };
        callSupervisor.mockImplementationOnce(async () => {
          if (targetRecorded) {
            persistThreadStateEvent({
              type: "thread-state",
              threadId: GUI,
              agentKind: body.agentKind,
              status: "idle",
              attention: "none",
              canResumeWithConfig: true,
              config: body.config,
              sessionRef: nextRef,
            });
          }
          throw busyRefusal();
        });
        expect((await post("switch-rollback-retired", body)).status).toBe(409);
        expect(dbGetThread(GUI)).toMatchObject(
          targetRecorded
            ? { agentKind: body.agentKind, config: body.config, sessionRef: nextRef }
            : {
                agentKind: previous.agentKind,
                agentInstanceId: previous.agentInstanceId,
                config: previous.config,
                sessionRef: retiredSessionRef,
              },
        );
        expect(dispatched).toHaveBeenCalledTimes(targetRecorded ? 1 : 2);
      },
    );

    it("records a stale-source rejection as a definite failure with no effect", async () => {
      const commandId = "switch-stale";
      const body = switchBody(GUI, "claude");
      const first = await post(commandId, body);
      expect(first.status).toBe(409);
      await expect(first.json()).resolves.toMatchObject({
        error: { code: "provider_switch_stale" },
      });
      expect(receiptState(commandId)).toBe("failed");
      expect(callSupervisor).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
      expect(dbGetThread(GUI)).toMatchObject({
        agentKind: "codex",
        presentationMode: "gui",
        status: "working",
      });

      const retry = await post(commandId, body);
      expect(retry.status).toBe(409);
      await expect(retry.json()).resolves.toMatchObject({ error: { code: "command_failed" } });
      expect(callSupervisor).not.toHaveBeenCalled();
      expect(receiptState(commandId)).toBe("failed");
    });

    it("records a durable-row GUI rejection as a definite failure with no effect", async () => {
      const commandId = "switch-requires-gui";
      const body = switchBody(TERMINAL, "codex");
      const first = await post(commandId, body);
      expect(first.status).toBe(409);
      await expect(first.json()).resolves.toMatchObject({
        error: { code: "provider_switch_requires_gui" },
      });
      expect(receiptState(commandId)).toBe("failed");
      expect(callSupervisor).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
      expect(dbGetThread(TERMINAL)).toMatchObject({ presentationMode: "terminal" });

      const retry = await post(commandId, body);
      expect(retry.status).toBe(409);
      await expect(retry.json()).resolves.toMatchObject({ error: { code: "command_failed" } });
      expect(callSupervisor).not.toHaveBeenCalled();
    });

    it("completes a valid switch and replays the same-id result without a second effect", async () => {
      const commandId = "switch-valid";
      const body = switchBody(GUI, "codex");
      const first = await post(commandId, body);
      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toEqual(
        route === "/api/git/call" ? { result: { threadId: GUI } } : { threadId: GUI },
      );
      expect(receiptState(commandId)).toBe("completed");
      expect(dbGetThread(GUI)).toMatchObject({ agentKind: "claude", status: "launching" });
      expect(callSupervisor).toHaveBeenCalledTimes(1);
      expect(dispatched).toHaveBeenCalledTimes(1);

      const replay = await post(commandId, body);
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toEqual(
        route === "/api/git/call" ? { result: { threadId: GUI } } : { threadId: GUI },
      );
      expect(callSupervisor).toHaveBeenCalledTimes(1);
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(receiptState(commandId)).toBe("completed");
    });

    it("persists target state during launch and preserves it across catalog refresh and database reopen", async () => {
      const body = switchBody(GUI, "codex", "target-fixture");
      const sessionRef = {
        providerSessionId: "target-session",
        discoveredAt: "2026-10-11T00:00:00Z",
      };
      callSupervisor.mockImplementationOnce(async () => {
        expect(dbGetThread(GUI)).toMatchObject({
          agentKind: "target-fixture",
          config: body.config,
        });
        persistThreadStateEvent({
          type: "thread-state",
          threadId: GUI,
          status: "working",
          attention: "working",
          canResumeWithConfig: false,
          config: body.config,
        });
        persistThreadStateEvent({
          type: "thread-state",
          threadId: GUI,
          agentKind: "target-fixture",
          status: "idle",
          attention: "none",
          canResumeWithConfig: true,
          config: body.config,
          sessionRef,
        });
        return { threadId: GUI } as never;
      });
      const response = await post("switch-state-during-launch", body);
      expect(response.status).toBe(200);
      persistThreadStateEvent({
        type: "thread-state",
        threadId: GUI,
        agentKind: "codex",
        status: "working",
        attention: "working",
        canResumeWithConfig: false,
        config: { model: "stale-source" },
        sessionRef: { ...sessionRef, providerSessionId: "source-session" },
      });
      const catalog = await fetch(new URL("/api/threads?limit=20", info.httpBaseUrl), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(catalog.status).toBe(200);
      expect(JSON.stringify(await catalog.json())).toContain("target-session");
      await closeAsyncDatabaseWrites();
      closeDatabase();
      initDatabase(join(dir, "state.sqlite"));
      await startNativeTestWriter(join(dir, "state.sqlite"));
      expect(dbGetThread(GUI)).toMatchObject({
        id: GUI,
        agentKind: "target-fixture",
        config: body.config,
        status: "idle",
        sessionRef,
      });
    });

    it("keeps a post-retarget admission refusal uncertain and never downgrades it", async () => {
      const commandId = "switch-busy";
      const body = switchBody(GUI, "codex");
      callSupervisor.mockImplementationOnce(async () => {
        throw busyRefusal();
      });
      const first = await post(commandId, body);
      expect(first.status).toBe(409);
      await expect(first.json()).resolves.toMatchObject({
        error: { code: "command_outcome_uncertain" },
      });
      expect(receiptState(commandId)).toBe("uncertain");
      expect(callSupervisor).toHaveBeenCalledTimes(1);
      // The retarget and its compensating renderer mirror really happened: the
      // refusal is genuinely ambiguous, not a pure validation rejection.
      expect(dispatched).toHaveBeenCalledTimes(2);
      expect(dbGetThread(GUI)).toMatchObject({
        agentKind: "codex",
        status: "inactive",
        config: { model: "gpt-5" },
      });
      expect(dbGetThread(GUI)?.sessionRef).toBeUndefined();

      // Make the durable row reject the switch shape, then retry: a previously
      // uncertain receipt must not be downgraded by current-attempt validation.
      const restored = dbGetThread(GUI)!;
      dbUpsertThread({ ...restored, presentationMode: "terminal" }, 0);
      const retry = await post(commandId, body);
      expect(retry.status).toBe(409);
      await expect(retry.json()).resolves.toMatchObject({
        error: { code: "command_outcome_uncertain" },
      });
      expect(callSupervisor).toHaveBeenCalledTimes(1);
      expect(dispatched).toHaveBeenCalledTimes(2);
      expect(receiptState(commandId)).toBe("uncertain");
    });
  },
);

describe.skipIf(!sqliteAvailable)(
  "RemoteAccessServer callSupervisor options forwarding under per-thread mutation serialization",
  () => {
    let dir: string;
    let info: RemoteAccessServerInfo;
    let token: string;
    let server: RemoteAccessServer;
    let coordinator: SupervisorClient;
    let callSupervisor: ReturnType<typeof vi.fn<RemoteAccessServerOptions["callSupervisor"]>>;

    beforeEach(async () => {
      if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      dir = mkdtempSync(join(tmpdir(), "poracode-switch-deadlock-"));
      template ??= createClosedDatabaseTemplate(nativeBindingEnv);
      initDatabase(template.copyInto(dir));
      await startNativeTestWriter(join(dir, "state.sqlite"));
      dbUpsertProject(
        {
          id: "project-1",
          name: "Switch project",
          location: { kind: "posix", path: "/tmp/project" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        0,
      );
      dbUpsertThread({ ...testThread(), id: GUI, presentationMode: "gui" }, 0);

      // Reuse SupervisorClient's real per-thread mutation queue: if RemoteAccessServer's
      // wrapper drops `options.skipThreadMutation`, calling `startThread` from inside
      // `runThreadMutation` re-enters the same thread tail and deadlocks.
      coordinator = new SupervisorClient({
        appVersion: "1.0.0",
        isDev: false,
        baseDir: dir,
        supervisorPath: join(dir, "unused.cjs"),
        wslHelpersDir: dir,
        secretStorageKey: "fixture",
        onEvent: () => {},
        onReset: () => {},
      });

      callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async (name, payload, options) => {
          const threadId =
            payload && typeof payload === "object" && "threadId" in payload
              ? (payload as { threadId?: string }).threadId
              : undefined;
          const execute = async () => {
            options?.assertLaunchCurrent?.();
            return { threadId: threadId ?? GUI } as never;
          };
          if (name === "startThread" && threadId && !options?.skipThreadMutation) {
            return await coordinator.runThreadMutation(threadId, execute);
          }
          return await execute();
        },
      );

      server = new RemoteAccessServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor,
        runThreadMutation: (threadId, operation) =>
          coordinator.runThreadMutation(threadId, operation),
      } satisfies RemoteAccessServerOptions);
      info = await server.start();
      token = await exchangePairingUrl(info.pairingUrl);
      callSupervisor.mockClear();
    });

    afterEach(async () => {
      await server.dispose();
      await coordinator.dispose();
      await closeAsyncDatabaseWrites();
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    });

    it("forwards skipThreadMutation and assertLaunchCurrent on provider switch without self-deadlocking", async () => {
      const response = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          "x-poracode-command-id": "switch-with-mutation-lock",
        },
        body: JSON.stringify({
          threadId: GUI,
          projectLocation: { kind: "posix", path: "/tmp/project" },
          agentKind: "cursor:work",
          config: { model: "cursor-model" },
          prompt: "Continue where the previous provider left off.",
          initialSize: { cols: 120, rows: 30 },
          presentationMode: "gui",
          providerSwitch: { fromAgentKind: "codex" },
        }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ threadId: GUI });
      expect(receiptState("switch-with-mutation-lock")).toBe("completed");
      expect(dbGetThread(GUI)).toMatchObject({
        agentKind: "grok:work",
        status: "launching",
        config: { runtimeVariant: "sdk" },
      });
      expect(callSupervisor).toHaveBeenCalledWith(
        "startThread",
        expect.objectContaining({ threadId: GUI, agentKind: "grok:work" }),
        expect.objectContaining({
          skipThreadMutation: true,
          assertLaunchCurrent: expect.any(Function),
        }),
      );
    });

    it("forwards skipThreadMutation and assertLaunchCurrent on thread start command without self-deadlocking", async () => {
      const newThreadId = "thread-start-cmd-with-lock";
      const response = await fetch(
        new URL(`/api/threads/${newThreadId}/command`, info.httpBaseUrl),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
            "x-poracode-command-id": "start-cmd-with-mutation-lock",
          },
          body: JSON.stringify({
            kind: "start",
            projectId: "project-1",
            agentKind: "cursor:work",
            config: { model: "cursor-model" },
            prompt: "hello",
            initialSize: { cols: 120, rows: 30 },
            presentationMode: "gui",
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(callSupervisor).toHaveBeenCalledWith(
        "startThread",
        expect.objectContaining({ threadId: newThreadId, agentKind: "grok:work" }),
        expect.objectContaining({
          skipThreadMutation: true,
          assertLaunchCurrent: expect.any(Function),
        }),
      );
    });
  },
);
