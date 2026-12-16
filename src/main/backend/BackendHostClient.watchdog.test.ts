import { framedPeerPrelude } from "@/shared/ipc/transport/framedProcess.testFixtures";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackendHostClient } from "./BackendHostClient";
import { BACKEND_HOST_FORCE_KILL_GRACE_MS } from "./backendShutdownBudget";

// Plan D5: the desktop main process is the external watchdog for its backend
// child. This suite uses a real fork (no mocked processTree) with a child that
// registers a SIGTERM handler and then blocks its event loop synchronously on
// `dispose`: only a bounded SIGKILL escalation can release the child's
// resources, and the test verifies the actual process death and port release.
const FIXTURE_SOURCE =
  framedPeerPrelude +
  `
const net = require("node:net");
const fs = require("node:fs");
const portFile = process.env.PORACODE_TEST_WEDGE_PORT_FILE;
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  if (portFile) fs.writeFileSync(portFile, String(server.address().port));
});
process.on("SIGTERM", () => {
  // Registered exactly like the real backend host; a synchronously blocked
  // loop can never run this handler, so SIGTERM alone cannot stop the child.
});
channel.onMessage( (message) => {
  if (!message || typeof message !== "object") return;
  if (message.operation === "dispose") {
    // Pid-keyed marker proves the child received dispose and entered the
    // wedge loop before the test advances the fake force-kill window.
    try {
      fs.writeFileSync(portFile + ".blocked." + process.pid, String(process.pid));
    } catch {
      // Marker is best-effort; the test bounds the wait itself.
    }
    const until = Date.now() + 60_000;
    while (Date.now() < until) {}
    return;
  }
  channel.send({ version: message.version, kind: "reply", replyTo: message.id, ok: true, data: null });
});
`;

const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function awaitWithRealDeadline(
  operation: Promise<void>,
  label: string,
  budgetMs = 3_000,
): Promise<void> {
  const deadline = new AbortController();
  try {
    await Promise.race([
      operation,
      delay(budgetMs, undefined, { signal: deadline.signal }).then(() => {
        throw new Error(`Timed out waiting for ${label}.`);
      }),
    ]);
  } finally {
    deadline.abort();
  }
}

async function waitForPortFile(path: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const raw = await readFile(path, "utf8");
      const port = Number(raw);
      if (Number.isSafeInteger(port) && port > 0) return port;
    } catch {
      // not written yet
    }
    if (Date.now() > deadline) throw new Error("Fixture did not report its listening port.");
    await delay(20);
  }
}

async function waitForMarkerFile(path: string, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      await access(path);
      return;
    } catch {
      // not written yet
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    await delay(20);
  }
}

async function waitForDeath(pid: number): Promise<void> {
  const deadline = Date.now() + 6_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error(`Child ${pid} is still alive after disposal.`);
    await delay(20);
  }
}

async function bindPort(port: number): Promise<void> {
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", resolve);
    });
  } finally {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
}

describe.skipIf(process.platform === "win32")("BackendHostClient external watchdog", () => {
  it("force-kills a child that ignores dispose with a blocked event loop and frees its port", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poracode-backend-watchdog-"));
    directories.push(directory);
    const script = join(directory, "backend-host-wedge.cjs");
    const portFile = join(directory, "port");
    await writeFile(script, FIXTURE_SOURCE);
    process.env.PORACODE_TEST_WEDGE_PORT_FILE = portFile;
    let childPid = 0;
    const client = new BackendHostClient({
      backendHostPath: script,
      initialize: {
        baseDir: directory,
        dbPath: join(directory, "state.sqlite"),
        supervisor: {
          appVersion: "test",
          isDev: true,
          supervisorPath: join(directory, "supervisor.cjs"),
          wslHelpersDir: join(directory, "wsl"),
          secretStorageKey: "secret",
          preferUiResponsiveness: false,
        },
      },
      resolveExtraEnv: () => ({}),
      assignPid: async (pid) => {
        childPid = pid;
      },
      onReset() {},
    });
    try {
      await awaitWithRealDeadline(client.startSupervisor(), "backend startup", 10_000);
      const port = await waitForPortFile(portFile);
      // Only setTimeout/clearTimeout are faked: the bounded SIGTERM -> SIGKILL
      // grace becomes advanceable, while node:timers/promises delay and Date
      // stay real for the I/O joins and the elapsed-time assertion.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const started = Date.now();
      const disposal = client.disposeAsync({ timeoutMs: 150 });
      void disposal.catch(() => undefined);
      // Prove the child took dispose and is inside its wedge loop on real I/O
      // before flushing the zero drain budget and advancing the grace.
      await waitForMarkerFile(`${portFile}.blocked.${childPid}`, 10_000);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(BACKEND_HOST_FORCE_KILL_GRACE_MS + 100);
      await awaitWithRealDeadline(disposal, "watchdog disposal");
      await waitForDeath(childPid);
      // Bounded escalation, not the 60s wedge and not an orphaned child.
      expect(Date.now() - started).toBeLessThan(6_000);
      await expect(bindPort(port)).resolves.toBeUndefined();
    } finally {
      delete process.env.PORACODE_TEST_WEDGE_PORT_FILE;
      vi.useRealTimers();
      // Kill the owned child before disposal: restoring real timers discards
      // pending fake force/deadline timers, so an in-flight retirement join
      // could otherwise wait forever for a SIGKILL that is never scheduled.
      // SIGKILL first lets the exit join resolve on real events.
      if (childPid > 0) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      await awaitWithRealDeadline(client.disposeAsync({ timeoutMs: 0 }), "cleanup disposal").catch(
        () => undefined,
      );
    }
  }, 60_000);
});
