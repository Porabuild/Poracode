import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

export const FIXTURE_REGISTRATION_DIR = "fixture-owners";
export const FIXTURE_CLOSED_REGISTRATION_DIR = "fixture-owners.closed";

// One shared monotonic deadline bounds the whole teardown: guards and gates
// close synchronously up front, then child joins and owner-exit polls run
// concurrently, so the hook never spends two sequential timeout waits.
const CLEANUP_DEADLINE_MS = 10_000;
const OWNER_POLL_INTERVAL_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Waits until every registered owner pid is gone, proven by signal-0 liveness
// probes only — an actual signal is never sent to a recorded pid. EPERM or a
// pid still alive at the shared cleanup deadline fails closed so the home is
// retained.
async function waitForPidsGone(pids: readonly number[], deadline: number): Promise<void> {
  const pending = new Set(pids);
  while (pending.size > 0) {
    for (const pid of pending) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          pending.delete(pid);
        } else {
          throw error;
        }
      }
    }
    if (pending.size === 0) return;
    if (performance.now() >= deadline) {
      throw new Error(
        `registered fixture owners still alive at the cleanup deadline: ${[...pending].join(", ")}`,
      );
    }
    await delay(OWNER_POLL_INTERVAL_MS);
  }
}

// Bounded exit waiter: resolves only once exitCode or signalCode confirms the
// child is gone, rejects on 'error' or timeout, and always clears its timer
// and detaches its listeners. Listeners attach before the state check so an
// exit racing the call cannot be missed.
export async function waitForFixtureExit(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(onTimeout, timeoutMs);
    const onExit = () => {
      if (child.exitCode !== null || child.signalCode !== null) finish(resolve);
    };
    const onError = (error: Error) => finish(() => reject(error));
    function onTimeout() {
      finish(() =>
        reject(
          new Error(
            `fixture child pid=${child.pid} did not exit within ${timeoutMs}ms (exitCode=${child.exitCode}, signalCode=${child.signalCode})`,
          ),
        ),
      );
    }
    function finish(settle: () => void) {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      settle();
    }
    child.on("exit", onExit);
    child.on("error", onError);
    onExit();
  });
}

export interface SshFixtureLifecycle {
  registerHome(home: string): void;
  watchChildClose(child: ChildProcess): void;
  trackFixtureChild(child: ChildProcess): ChildProcess;
  stopFixtureChild(child: ChildProcess, deadline?: number): Promise<void>;
  closeRegistrationGate(home: string): number[];
  cleanupFixtures(timeoutMs?: number): Promise<void>;
}

// Test-only fixture lifecycle shared by the SSH bootstrap harnesses. Each
// factory call encloses independent temp-home, child, and close-wait state so
// suites never share teardown bookkeeping. The entire teardown is callable
// as cleanupFixtures so a test can run the exact same path the afterEach /
// afterAll hook runs. Order matters: every home's lifetime guard drops and
// its registration gate closes first, so no detached owner can start or
// register during teardown; then all tracked children are signalled and
// joined concurrently under one shared monotonic deadline; finally each home
// is deleted only after its registered owners are proven gone. Nothing here
// signals a pid read from a file. A fixture that starts only after its gate
// closed exits by itself but was never registered, so its exit cannot be
// joined — that late-start limitation is inherent and is not claimed closed.
export function createSshFixtureLifecycle(): SshFixtureLifecycle {
  const tempDirs: string[] = [];
  const fixtureChildren: ChildProcess[] = [];
  const fixtureChildClosed = new WeakMap<ChildProcess, Promise<void>>();

  function registerHome(home: string): void {
    tempDirs.push(home);
  }

  async function cleanupFixtures(timeoutMs = CLEANUP_DEADLINE_MS): Promise<void> {
    const homes = tempDirs.splice(0);
    const children = fixtureChildren.splice(0);
    const failures: unknown[] = [];
    const gatedHomes: { home: string; pids: number[] }[] = [];
    const deadline = performance.now() + timeoutMs;

    for (const home of homes) {
      try {
        rmSync(join(home, "fixture-alive"), { force: true });
        gatedHomes.push({ home, pids: closeRegistrationGate(home) });
      } catch (error) {
        failures.push(error);
        tempDirs.push(home);
      }
    }

    const [childResults, homeResults] = await Promise.all([
      Promise.allSettled(children.map((child) => stopFixtureChild(child, deadline))),
      Promise.allSettled(
        gatedHomes.map(({ home, pids }) => waitForPidsGone(pids, deadline).then(() => home)),
      ),
    ]);

    const childrenProven = childResults.every((result) => result.status === "fulfilled");
    childResults.forEach((result, index) => {
      if (result.status === "rejected") {
        failures.push(result.reason);
        fixtureChildren.push(children[index]!);
      }
    });

    homeResults.forEach((result, index) => {
      const { home } = gatedHomes[index]!;
      if (result.status === "rejected") {
        failures.push(result.reason);
        tempDirs.push(home);
        return;
      }
      if (!childrenProven) {
        // A tracked child that could not be proven exited may own files under
        // this home; retain it rather than deleting under a live process.
        tempDirs.push(home);
        return;
      }
      try {
        rmSync(home, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
        tempDirs.push(home);
      }
    });

    if (failures.length > 0) {
      throw new Error(
        `fixture cleanup failed: ${failures.map((failure) => String(failure)).join("; ")}`,
      );
    }
  }

  // Closes the per-home registration gate by renaming the directory aside and
  // returns the pids that registered before the close. A fixture that tries to
  // register afterwards finds no parent directory and exits instead of running
  // untracked; that late exit is never awaited because the process was never
  // registered — there is nothing to join. Both registry dirs absent is not
  // "nothing registered": the gate state is unknown, so this fails closed and
  // the home is retained. Every marker name must be a positive pid: an
  // unrecognized entry fails closed the same way.
  function closeRegistrationGate(home: string): number[] {
    const registrationDir = join(home, FIXTURE_REGISTRATION_DIR);
    const closedDir = join(home, FIXTURE_CLOSED_REGISTRATION_DIR);
    if (existsSync(registrationDir)) {
      renameSync(registrationDir, closedDir);
    }
    if (!existsSync(closedDir)) {
      throw new Error(`fixture owner registry missing for ${home}`);
    }
    const pids: number[] = [];
    for (const name of readdirSync(closedDir)) {
      const pid = Number(name);
      if (!/^\d+$/u.test(name) || !Number.isSafeInteger(pid) || pid <= 0) {
        throw new Error(`unrecognized fixture owner registration marker: ${name}`);
      }
      pids.push(pid);
    }
    return pids;
  }

  // The close listener is registered when the child is tracked so cleanup can
  // await a real 'close' instead of polling exit state. 'error' is consumed
  // only to keep the worker alive — it is not exit proof, since a child can
  // fail a signal and stay running; every spawn failure still ends in 'close'.
  // Already-exited children resolve at once; a signalled child resolves through
  // 'close' with signalCode set.
  function watchChildClose(child: ChildProcess): void {
    fixtureChildClosed.set(
      child,
      new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.on("error", () => undefined);
      }),
    );
  }

  function trackFixtureChild(child: ChildProcess): ChildProcess {
    watchChildClose(child);
    fixtureChildren.push(child);
    return child;
  }

  // Signals a tracked child through its own handle — only while the handle
  // still reports it live via exitCode and signalCode — then awaits the close
  // listener registered at spawn. A child that cannot be proven closed fails
  // the cleanup instead of being pretended away.
  async function stopFixtureChild(
    child: ChildProcess,
    deadline = performance.now() + CLEANUP_DEADLINE_MS,
  ): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone or never started.
      }
    }
    const closed = fixtureChildClosed.get(child);
    if (!closed) {
      throw new Error(`fixture child pid=${child.pid} has no registered close listener`);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => {
              reject(
                new Error(
                  `tracked fixture child pid=${child.pid} did not close before the cleanup deadline`,
                ),
              );
            },
            Math.max(0, deadline - performance.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    registerHome,
    watchChildClose,
    trackFixtureChild,
    stopFixtureChild,
    closeRegistrationGate,
    cleanupFixtures,
  };
}
