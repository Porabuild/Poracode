// oxlint-disable-next-line no-restricted-imports
import { mkdtempSync, rmSync } from "node:fs";
// oxlint-disable-next-line no-restricted-imports
import { tmpdir } from "node:os";
// oxlint-disable-next-line no-restricted-imports
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ImportableSession,
  Project,
  ProjectLocation,
  RemoteThreadCommand,
  Thread,
} from "@/shared/contracts";
import { resolveHostDbWriterBinary, runRustWriterBatchSync } from "@/shared/host/db/rustWriter";
import { RemoteClientError } from "@/shared/remote/client";
import { projectLocationKey } from "@/shared/projectIdentity";
import { useAppStore } from "@/renderer/state/appStore";
import type { EntityHost } from "@/renderer/state/entityHost";
import { createMigratedTestDb } from "../../../../tests/fixtures/hostdTestFixture";
import { importSessions } from "./importSessionsActions";

// Keep a cold Cargo build outside the per-test database setup timeout.
resolveHostDbWriterBinary();

const supervisor = vi.hoisted(() => ({
  importSessionTranscript: vi.fn<() => Promise<{ messageCount: number }>>(),
}));
const hostHandle = vi.hoisted(() => ({ current: vi.fn<() => unknown>() }));

vi.mock("@/renderer/state/entityHost", async (original) => ({
  ...(await original<typeof import("@/renderer/state/entityHost")>()),
  hostHandle: hostHandle.current,
}));
vi.mock("@heroui/react", async (original) => ({
  ...(await original<typeof import("@heroui/react")>()),
  toast: {
    danger: vi.fn<(message: string) => void>(),
    success: vi.fn<(message: string) => void>(),
  },
}));

const first: ImportableSession = {
  id: "first",
  agentKind: "agent",
  providerSessionId: "first",
  path: "/store/first.jsonl",
  cwd: "/fresh",
  cwdExists: true,
  updatedAt: "2026-10-29T00:00:00Z",
  preview: "first",
  model: "model",
};
const second = { ...first, id: "second", providerSessionId: "second", path: "/store/second.jsonl" };

function otherClientThread(projectId: string): Thread {
  return {
    id: "other-client",
    projectId,
    title: "Other client work",
    agentKind: "agent",
    config: { model: "model" },
    status: "inactive",
    attention: "none",
    canResumeWithConfig: true,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: first.updatedAt,
    updatedAt: first.updatedAt,
  };
}

let dbPath = "";
let publishProject: (row: Project) => void;

function dbGetProjects(): Project[] {
  const [catalog] = runRustWriterBatchSync(dbPath, [
    { op: "read_legacy_shell_catalog", params: {} },
  ]) as [{ projects: Project[] }];
  return catalog.projects;
}

function dbGetThreads(): Thread[] {
  const [catalog] = runRustWriterBatchSync(dbPath, [
    { op: "read_legacy_shell_catalog", params: {} },
  ]) as [{ threads: Thread[] }];
  return catalog.threads;
}

function dbUpsertProject(project: Project, sortOrder: number): void {
  runRustWriterBatchSync(dbPath, [{ op: "upsert_project", params: { project, sortOrder } }]);
}

function dbUpdateProject(project: Project): void {
  runRustWriterBatchSync(dbPath, [{ op: "upsert_project", params: { project, sortOrder: 0 } }]);
}

function dbUpsertThread(thread: Thread, sortOrder: number): void {
  runRustWriterBatchSync(dbPath, [{ op: "upsert_thread", params: { thread, sortOrder } }]);
}

function locationFromPath(path: string): ProjectLocation {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(path)
    ? { kind: "windows", path }
    : { kind: "posix", path };
}

/**
 * The real native writer ops behind the managed host's client: project
 * registration and the `import-session` thread command, against a disposable
 * migrated SQLite database driven via `poracode-hostdb-writer`.
 */
function connectHostOverRealCommands() {
  const client = {
    environment: async () => ({
      capabilities: {
        sessionImport: { versions: [1] },
        projectCommandResults: { versions: [1] },
      },
    }),
    projectCommand: async (command: { kind: string; path?: string }) => {
      if (command.kind !== "add-existing" || !command.path) {
        throw new Error("Unexpected project command");
      }
      const location = locationFromPath(command.path);
      const existing = dbGetProjects().find(
        (row) => projectLocationKey(row.location) === projectLocationKey(location),
      );
      if (existing) {
        return { ok: true, project: existing, created: false };
      }
      const now = new Date().toISOString();
      const row: Project = {
        id: crypto.randomUUID(),
        name: basename(command.path) || command.path,
        location,
        disabled: false,
        createdAt: now,
      };
      publishProject(row);
      return { ok: true, project: row, created: true };
    },
    sendThreadCommand: async (command: RemoteThreadCommand) => {
      if (command.kind !== "import-session") throw new Error("Unexpected thread command");
      const [inspected] = runRustWriterBatchSync(dbPath, [
        {
          op: "inspect_session_import",
          params: {
            projectId: command.projectId,
            threadId: command.threadId,
            path: command.path,
            agentKind: command.agentKind,
            providerSessionId: command.providerSessionId,
          },
        },
      ]) as [
        {
          projectExists: boolean;
          threadExists: boolean;
          existing: { id: string; projectId: string; pending: boolean } | null;
        },
      ];
      if (!inspected.projectExists) {
        throw new RemoteClientError("Project not found", 404, "project_not_found");
      }
      if (inspected.threadExists || inspected.existing) {
        throw new RemoteClientError("Thread already exists", 409, "thread_already_exists");
      }
      const now = new Date().toISOString();
      const thread: Thread = {
        id: command.threadId,
        projectId: command.projectId,
        title: command.title,
        agentKind: command.agentKind,
        config: {
          model: command.model,
          importedFrom: { path: command.path, importedAt: now },
        },
        status: "inactive",
        attention: "none",
        canResumeWithConfig: true,
        sessionRef: {
          providerSessionId: command.providerSessionId,
          discoveredAt: now,
        },
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        createdAt: now,
        updatedAt: now,
      };
      const [saved] = runRustWriterBatchSync(dbPath, [
        {
          op: "catalog_save_thread",
          params: {
            kind: "import",
            expected: null,
            sortOrder: -1,
            thread,
          },
        },
      ]) as [{ owner: string }];
      try {
        await supervisor.importSessionTranscript();
        runRustWriterBatchSync(dbPath, [
          {
            op: "settle_session_import",
            params: { threadId: command.threadId, owner: saved.owner, action: "complete" },
          },
        ]);
      } catch (error) {
        runRustWriterBatchSync(dbPath, [
          {
            op: "settle_session_import",
            params: { threadId: command.threadId, owner: saved.owner, action: "abort" },
          },
        ]);
        throw error;
      }
    },
  };
  hostHandle.current.mockReturnValue({
    kind: "managed",
    connectionKey: undefined,
    hostId: "",
    withClient: (run: (client: unknown) => Promise<unknown>) => run(client),
    hostProjectId: (id: string) => id,
    projectThreadRow: (id: string) => ({ threadId: id }),
    refreshCatalog: () => undefined,
  } as unknown as EntityHost);
  return client;
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "poracode-import-pub-"));
  dbPath = join(dir, "poracode.sqlite");
  createMigratedTestDb(dbPath).close();
  publishProject = (row) => dbUpsertProject(row, 0);
  supervisor.importSessionTranscript.mockResolvedValue({ messageCount: 1 });
  connectHostOverRealCommands();
  return () => {
    rmSync(dir, { recursive: true, force: true });
  };
});
afterEach(() => {
  useAppStore.setState({ projects: [], threads: [], view: { kind: "home" } });
  supervisor.importSessionTranscript.mockReset();
  hostHandle.current.mockReset();
});

it("retries a refused project registration for the next session in the same folder", async () => {
  let attempts = 0;
  publishProject = (row) => {
    if (++attempts === 1) throw new Error("pre-commit refusal");
    dbUpsertProject(row, 0);
  };
  await expect(importSessions({ sessions: [first, second] })).resolves.toMatchObject({
    imported: 1,
    failed: 1,
  });
  expect(attempts).toBe(2);
  expect(dbGetProjects()).toHaveLength(1);
  expect(dbGetThreads()).toHaveLength(1);
});

it("keeps one thread when overlapping imports await registration for the same session", async () => {
  const results = await Promise.all([
    importSessions({ sessions: [first] }),
    importSessions({ sessions: [first] }),
  ]);
  expect(results.reduce((total, result) => total + result.imported, 0)).toBe(1);
  expect(dbGetThreads()).toHaveLength(1);
  expect(supervisor.importSessionTranscript).toHaveBeenCalledOnce();
  expect(results[0]!.threadIds.get(first.id)).toBe(results[1]!.threadIds.get(first.id));
});

it("reconciles a committed project without overwriting a concurrent client's metadata or thread", async () => {
  publishProject = (row) => {
    dbUpsertProject(row, 0);
    dbUpdateProject({ ...row, name: "Other client name", icon: "star" });
    dbUpsertThread(otherClientThread(row.id), 0);
    throw new Error("project reply lost");
  };
  await expect(importSessions({ sessions: [first] })).resolves.toMatchObject({ failed: 1 });
  const committed = dbGetProjects()[0]!;
  await expect(importSessions({ sessions: [second] })).resolves.toMatchObject({
    imported: 1,
    failed: 0,
  });
  expect(dbGetProjects()).toEqual([committed]);
  expect(committed).toMatchObject({ name: "Other client name", icon: "star" });
  expect(dbGetThreads().find((row) => row.id === "other-client")).toMatchObject({
    title: "Other client work",
  });
});

it("keeps a real concurrent client's row when replay rejects after publication", async () => {
  let rejectReplay!: (error: Error) => void;
  supervisor.importSessionTranscript.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectReplay = reject;
      }),
  );
  const importing = importSessions({ sessions: [first] });
  await vi.waitFor(() => expect(supervisor.importSessionTranscript).toHaveBeenCalledOnce());
  const project = dbGetProjects()[0]!;
  dbUpsertThread(otherClientThread(project.id), 0);
  dbUpdateProject({ ...project, name: "Concurrent rename" });
  rejectReplay(new Error("replay failed"));
  await expect(importing).resolves.toMatchObject({ imported: 0, failed: 1 });
  expect(dbGetThreads()).toMatchObject([otherClientThread(project.id)]);
  expect(dbGetProjects()[0]?.name).toBe("Concurrent rename");
});

it("lets the host remove a half import, so a retry cannot duplicate it", async () => {
  supervisor.importSessionTranscript.mockRejectedValueOnce(new Error("replay failed"));
  await expect(importSessions({ sessions: [first] })).resolves.toMatchObject({
    imported: 0,
    failed: 1,
  });
  expect(dbGetThreads()).toEqual([]);

  await expect(importSessions({ sessions: [first] })).resolves.toMatchObject({
    imported: 1,
    failed: 0,
  });
  expect(dbGetThreads()).toHaveLength(1);
  expect(dbGetThreads()[0]).toMatchObject({
    presentationMode: "gui",
    status: "inactive",
    canResumeWithConfig: true,
    sessionRef: { providerSessionId: "first" },
    config: { model: "model", importedFrom: { path: first.path } },
  });
});
