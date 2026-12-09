import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TerminalSnapshot } from "@/shared/contracts";

vi.mock("../nodePty", () => ({ ensureNodePtySpawnHelperExecutable: () => undefined }));
const ptyExit = vi.hoisted(() => ({ fire: () => {} }));
vi.mock("@/shared/processTree", () => ({ terminateProcessTree: () => ptyExit.fire() }));
vi.mock("../agents/base", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/base")>()),
  primeProjectShellEnv: vi.fn<typeof import("../agents/base").primeProjectShellEnv>(
    async () => undefined,
  ),
}));
vi.mock("../pty/execdPtySpawn", () => ({
  spawnExecdPty: () => {
    const exitHandlers: Array<(event: { exitCode: number | null }) => void> = [];
    ptyExit.fire = () => {
      for (const handler of [...exitHandlers]) handler({ exitCode: 0 });
    };
    return {
      pid: process.pid,
      cols: 80,
      rows: 24,
      // A well-behaved PTY: kill delivers the asynchronous exit the same way
      // the real native callback does. The replacement gate now requires that
      // exit before a same-id successor may start.
      kill: () => {
        for (const handler of [...exitHandlers]) handler({ exitCode: 0 });
      },
      onData: () => undefined,
      onExit: (handler: (event: { exitCode: number | null }) => void) => {
        exitHandlers.push(handler);
      },
      write: () => undefined,
    };
  },
}));

import { ThreadSessionManager } from "./threadSessionManager";
import { primeProjectShellEnv } from "../agents/base";

it.each(["windows", "posix"] as const)(
  "starts a %s shell without a separate env probe and installs its generation before reset snapshot reads",
  async (kind) => {
    const parent = join(process.cwd(), "tmp", ".tmp");
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, "shell-watch-order-"));
    const snapshots: Array<TerminalSnapshot | null> = [];
    const shellId = "shell:watch-order";
    const manager = new ThreadSessionManager({
      emit: (event) => {
        if (event.type === "thread-reset" && event.threadId === shellId) {
          // Remote watch installation responds asynchronously to the reset.
          // Even a microtask must see the new PTY, not a cleared-map window.
          queueMicrotask(() => snapshots.push(manager.readTerminalSnapshot(shellId)));
        }
      },
      isDev: false,
      logsDir: join(dir, "logs"),
      settingsPath: join(dir, "settings.json"),
      readDisableCliHookPlugin: () => false,
      adapters: new Map(),
      resolveWindowsShell: () => ({ shell: "cmd.exe", kind: "cmd", args: [] }),
    });
    try {
      const payload = { shellId, projectLocation: { kind, path: dir } };
      await manager.startShell(payload);
      expect(primeProjectShellEnv).not.toHaveBeenCalled();
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({ processState: "running", data: "", toCursor: 0 });
      const firstGeneration = snapshots[0]?.generation;
      expect(firstGeneration).toBeTruthy();

      await manager.startShell(payload);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]).toMatchObject({
        processState: "running",
        generation: manager.shellSessions.get(shellId)?.instanceId,
      });
      expect(snapshots[1]?.generation).not.toBe(firstGeneration);
    } finally {
      await manager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
