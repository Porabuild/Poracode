import {
  launchFramedFixture,
  sendFramedFixture,
  managedSupervisorPrelude,
} from "@/shared/ipc/transport/framedProcess.testFixtures";
import { hostServiceCapabilities } from "@/shared/hostControlProtocol";
import { HostOwnerController } from "./ownership/HostOwnerController";
import { DESKTOP_HOST_CONTROL_VERSION } from "@/shared/desktopHostControl";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BACKEND_HOST_PROTOCOL_VERSION,
  type BackendHostReply,
  type BackendHostRequest,
} from "@/shared/backendHostProtocol";
import { HostDataFence, HostDataFenceInUseError } from "./ownership/hostDataFence";
import { sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";

/** The real backend child entry is forked in-process-tree so the initialize
 * wire contract is exercised end to end: the desktop payload's dataFencePath
 * must make the CHILD hold `<ns>.host-data.sqlite` for its lifetime, and
 * release it only when its runtime disposes. */
describe("backend child data custody fence (forked entry)", () => {
  let root: string;
  let owner: HostOwnerController | undefined;
  let children: ChildProcess[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "poracode-backend-fence-"));
  });

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
    await owner?.close();
    owner = undefined;
    await rm(root, { recursive: true, force: true });
  });

  function launch(): ChildProcess {
    const child = launchFramedFixture("src/backend/index.ts");
    children.push(child);
    child.stderr?.on("data", (chunk) => {
      process.stderr.write(`[backend-child] ${String(chunk)}`);
    });
    return child;
  }

  function send(child: ChildProcess, request: BackendHostRequest): Promise<BackendHostReply> {
    sendFramedFixture(child, request);
    return new Promise<BackendHostReply>((resolveReply, rejectReply) => {
      const onMessage = (message: unknown): void => {
        const reply = message as BackendHostReply;
        if (reply?.kind === "reply" && reply.replyTo === request.id) {
          child.off("message", onMessage);
          resolveReply(reply);
        }
      };
      child.on("message", onMessage);
      child.once("exit", (code) => rejectReply(new Error(`backend child exited: ${String(code)}`)));
    });
  }

  it.skipIf(!sqliteAvailable || process.platform === "win32")(
    "holds the data fence while initialized and releases it on dispose",
    async () => {
      owner = HostOwnerController.acquire(join(root, "profile"), "desktop");
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      const fencePath = lease.paths.dataFencePath;
      const supervisorPath = join(root, "supervisor.cjs");
      await writeFile(
        supervisorPath,
        managedSupervisorPrelude +
          "channel.onMessage(request=>channel.send({replyTo:request.id,ok:true,data:process.pid}));setInterval(()=>{},1000);",
      );
      const child = launch();
      const initializeReply = await send(child, {
        version: BACKEND_HOST_PROTOCOL_VERSION,
        id: "init-1",
        operation: "initialize",
        payload: {
          baseDir: paths.baseDir,
          dbPath: paths.dbPath,
          desktop: {
            channel: "stable",
            settingsPath: paths.settingsPath,
            hostCapabilities: hostServiceCapabilities(),
            localControl: {
              version: DESKTOP_HOST_CONTROL_VERSION,
              profileNamespace: lease.paths.profileNamespace,
              ownerGeneration: lease.generation,
            },
            dataFencePath: fencePath,
          },
          supervisor: {
            appVersion: "test",
            isDev: false,
            supervisorPath,
            wslHelpersDir: join(root, "wsl"),
            // The child validates and configures this key at initialize.
            secretStorageKey: randomBytes(32).toString("base64"),
          },
        },
      });
      expect(initializeReply, initializeReply.ok ? undefined : initializeReply.error).toMatchObject(
        { ok: true },
      );
      expect(existsSync(fencePath)).toBe(true);

      // The child holds the fence for its lifetime: a second acquirer is refused.
      expect(() => HostDataFence.acquire(fencePath)).toThrow(HostDataFenceInUseError);

      const disposeReply = await send(child, {
        version: BACKEND_HOST_PROTOCOL_VERSION,
        id: "dispose-1",
        operation: "dispose",
        payload: {},
      });
      expect(disposeReply.ok).toBe(true);
      // Only after the runtime disposes does the fence free up.
      const fence = HostDataFence.acquire(fencePath);
      fence.release();
    },
    120_000,
  );
});
