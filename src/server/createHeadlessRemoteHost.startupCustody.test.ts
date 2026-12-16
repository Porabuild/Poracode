/**
 * Headless failed-startup custody regression (B1 durable-gap review follow-through):
 * `composeHeadlessRemoteHost` only assigns `backendHostRef` after the core
 * constructor returns. When the constructor throws after SQLite opened and its
 * cleanup close is refused, the failed instance is unreachable; the composition
 * must still retry that close through the core's retained-custody handoff and
 * must refuse to release the outer owner lease while the database stays open.
 *
 * Real path: real HostOwnerController + real `initDatabase`/`closeDatabase` +
 * real before-close hook; only the supervisor constructor is mocked to throw.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import type { HeadlessRemoteHost } from "./createHeadlessRemoteHost";
import type { ExecutionCustodyJournal } from "@/backend/executionCustody/ExecutionCustodyJournal";

const state = vi.hoisted(() => ({
  supervisorError: null as Error | null,
  refuseCloseAttempts: 0,
  closeAttempts: 0,
}));

vi.mock("@/host/supervisor/SupervisorClient", () => ({
  SupervisorClient: class {
    constructor() {
      throw state.supervisorError ?? new Error("supervisor-constructor-boom");
    }
  },
}));

// A sibling case deliberately retains the process-wide headless owner when its
// shutdown is unconfirmed. Each case must therefore run through a fresh module
// graph — host factory, real DB connection and its before-close hook, real owner
// and error classes — so that state can never leak into whichever case shuffle
// runs next and both cases stay on the same real custody path.
type ConnectionModule = typeof import("@/host/db/connection");
type FactoryModule = typeof import("./createHeadlessRemoteHost");
type OwnerModule = typeof import("@/backend/ownership/HostOwnerController");
type LeaseModule = typeof import("@/backend/ownership/hostOwnerLease");
type CompositionModule = typeof import("./headlessRemoteComposition");
type HostOwnerCtor = OwnerModule["HostOwnerController"];
type HostOwner = ReturnType<HostOwnerCtor["acquire"]>;
type ShutdownErrorInstance = InstanceType<CompositionModule["HeadlessCompositionShutdownError"]>;

let connection: ConnectionModule;
let createHeadlessRemoteHost: FactoryModule["createHeadlessRemoteHost"];
let HostOwnerController: HostOwnerCtor;
let HostRootInUseError: LeaseModule["HostRootInUseError"];
let HeadlessCompositionShutdownError: CompositionModule["HeadlessCompositionShutdownError"];

if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;

function refuseCloseHook(): void {
  state.closeAttempts++;
  if (state.refuseCloseAttempts > 0) {
    state.refuseCloseAttempts--;
    throw new Error("close-hook-refused");
  }
}

function makeHost(baseDir: string): Promise<HeadlessRemoteHost> {
  return createHeadlessRemoteHost({
    appVersion: "9.9.9-test",
    baseDir,
    supervisorPath: "/fixture/supervisor.cjs",
    wslHelpersDir: "/fixture/wsl",
    environmentKey: Buffer.alloc(32, 7).toString("base64"),
    host: "127.0.0.1",
    advertisedHost: "127.0.0.1",
    port: 0,
  });
}

describe.skipIf(!sqliteAvailable)("headless failed-startup custody handoff", () => {
  let root: string;
  let baseDir: string;
  let custody: ExecutionCustodyJournal | undefined;
  const owners: HostOwner[] = [];

  beforeEach(async () => {
    // Establish this case's disposable root and fixture state first, so its
    // afterEach always has the current root to tear down even if a fresh
    // module import below fails.
    root = mkdtempSync(join(tmpdir(), "poracode-headless-custody-"));
    baseDir = join(root, "profile");
    state.supervisorError = new Error("supervisor-constructor-boom");
    state.refuseCloseAttempts = 0;
    state.closeAttempts = 0;

    vi.resetModules();
    const journalModule = await import("@/backend/executionCustody/ExecutionCustodyJournal");
    const openJournal = journalModule.ExecutionCustodyJournal.openManaged;
    vi.spyOn(journalModule.ExecutionCustodyJournal, "openManaged").mockImplementation(
      async (options, writer) => {
        custody = await openJournal(options, writer);
        return custody;
      },
    );
    connection = await import("@/host/db/connection");
    ({ createHeadlessRemoteHost } = await import("./createHeadlessRemoteHost"));
    ({ HostOwnerController } = await import("@/backend/ownership/HostOwnerController"));
    ({ HostRootInUseError } = await import("@/backend/ownership/hostOwnerLease"));
    ({ HeadlessCompositionShutdownError } = await import("./headlessRemoteComposition"));
    connection.registerBeforeDatabaseClose(refuseCloseHook);

    const acquire = HostOwnerController.acquireHeadless;
    vi.spyOn(HostOwnerController, "acquireHeadless").mockImplementation(async (...args) => {
      const owner = await acquire(...args);
      owners.push(owner);
      return owner;
    });
  });

  afterEach(async () => {
    state.refuseCloseAttempts = 0;
    state.supervisorError = null;
    // The persistent-refusal case intentionally keeps its real handle until
    // here; every case is closed for real before the fixture directory goes.
    try {
      connection.closeDatabase();
    } catch {
      // No open handle left (the one-shot case already closed it).
    }
    custody?.close();
    custody = undefined;
    await Promise.all(owners.splice(0).map((owner) => owner.close()));
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("retries a one-shot refused constructor close and releases the owner cleanly", async () => {
    state.refuseCloseAttempts = 1; // the constructor's own cleanup close

    let failure: unknown;
    try {
      await makeHost(baseDir);
    } catch (error) {
      failure = error;
    }

    // The original construction failure is preserved (no shutdown wrap), the
    // retry through the dispose barrier actually closed the database, and the
    // namespace owner was released because shutdown confirmed.
    expect(failure).toBe(state.supervisorError);
    expect(state.closeAttempts).toBe(2);
    expect(() => connection.getProfileConnection()).toThrow("Database not initialized");
    const successor = HostOwnerController.acquire(baseDir, "desktop");
    await successor.close();
  });

  it("retains the owner lease and the live database when the refused close persists", async () => {
    state.refuseCloseAttempts = Number.POSITIVE_INFINITY;

    let failure: unknown;
    try {
      await makeHost(baseDir);
    } catch (error) {
      failure = error;
    }

    // Both the original failure and the unconfirmed shutdown are reported,
    // the outer owner keeps the lease, and the still-open handle stays the
    // only writer while the process lives.
    expect(failure).toBeInstanceOf(HeadlessCompositionShutdownError);
    expect((failure as ShutdownErrorInstance).errors[0]).toBe(state.supervisorError);
    expect(state.closeAttempts).toBe(2); // constructor attempt + barrier retry
    expect(() => connection.getProfileConnection()).not.toThrow();
    expect(() => HostOwnerController.acquire(baseDir, "desktop")).toThrow(HostRootInUseError);
  });
});
