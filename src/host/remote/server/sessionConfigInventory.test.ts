import { describe, expect, it } from "vitest";
import type { SessionConfigOptions, Thread, ThreadRuntimeSnapshot } from "@/shared/contracts";
import { SessionConfigInventory } from "./sessionConfigInventory";

const expectedControls: SessionConfigOptions = [
  {
    type: "select",
    id: "model",
    name: "Model",
    role: "model",
    values: [{ value: "default", name: "Default" }],
    groups: [{ id: "main", name: "Main" }],
  },
];

function sessionControls(): SessionConfigOptions {
  return structuredClone(expectedControls);
}

function dbRow(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project",
    title: "Chat",
    agentKind: "acp-agent",
    config: { model: "default" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-10-08T00:00:00Z",
    updatedAt: "2026-10-08T00:00:00Z",
    ...overrides,
  };
}

function runtimeSnapshot(overrides: Partial<ThreadRuntimeSnapshot>): ThreadRuntimeSnapshot {
  return {
    threadId: "thread-1",
    agentKind: "acp-agent",
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    ...overrides,
  };
}

describe("SessionConfigInventory", () => {
  it("overlays an event-installed array inventory onto served rows", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    const enriched = store.enrichThreadRow(row);
    expect(enriched.sessionConfigOptions).toEqual(expectedControls);
    // The db row itself is never mutated; the overlay is per served copy.
    expect(row).not.toHaveProperty("sessionConfigOptions");
  });

  it("carries a null retirement visibly on pulls", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: null,
    });
    const enriched = store.enrichThreadRow(row);
    expect(enriched.sessionConfigOptions).toBeNull();
  });

  it("preserves the previous inventory when an event omits the field", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    store.observeThreadState({ threadId: row.id, agentKind: row.agentKind });
    expect(store.enrichThreadRow(row).sessionConfigOptions).toEqual(expectedControls);
  });

  it("keeps serving after a same-scalar re-observation", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const controls = sessionControls();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: controls,
    });
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: controls,
    });
    const enriched = store.enrichThreadRow(row);
    expect(enriched.sessionConfigOptions).toEqual(expectedControls);
  });

  it("returns rows without an entry untouched (older-host shape)", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    expect(store.enrichThreadRow(row)).toBe(row);
    expect(store.enrichThreadRow(row)).not.toHaveProperty("sessionConfigOptions");
  });

  it("refuses an entry without a known owner", () => {
    const store = new SessionConfigInventory();
    const row = dbRow({ agentKind: "other-agent" });
    store.observeThreadState({ threadId: row.id, sessionConfigOptions: sessionControls() });
    expect(store.enrichThreadRow(row)).toBe(row);
    expect(store.entryFor(row.id)).toBeUndefined();
  });

  it("rejects and retires an entry observed from a foreign owner", () => {
    const store = new SessionConfigInventory();
    const row = dbRow({ agentKind: "switched-agent" });
    store.observeThreadState({
      threadId: row.id,
      agentKind: "previous-agent",
      sessionConfigOptions: sessionControls(),
    });
    expect(store.enrichThreadRow(row)).toBe(row);
    // The stale-owner entry is retired, not merely bypassed for one read.
    expect(store.entryFor(row.id)).toBeUndefined();
  });

  it("keeps an entry whose owner matches the current db row", () => {
    const store = new SessionConfigInventory();
    const row = dbRow({ agentKind: "acp-agent" });
    store.observeThreadState({
      threadId: row.id,
      agentKind: "acp-agent",
      sessionConfigOptions: sessionControls(),
    });
    expect(store.enrichThreadRow(row).sessionConfigOptions).toEqual(expectedControls);
    expect(store.entryFor(row.id)).toBeDefined();
  });

  it("retires the inventory when the session exits", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    const other = dbRow({ id: "other-thread" });
    store.observeThreadState({
      threadId: other.id,
      agentKind: other.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    store.retireThread(row.id);
    expect(store.enrichThreadRow(row)).toBe(row);
    expect(store.entryFor(row.id)).toBeUndefined();
    expect(store.enrichThreadRow(other).sessionConfigOptions).toEqual(expectedControls);
  });

  it("drops entries for deleted threads on a full-list prune", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    store.retainThreads(new Set(["other-thread"]));
    expect(store.enrichThreadRow(row)).toBe(row);
  });

  it("keeps entries for threads the full list still contains", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    const deleted = dbRow({ id: "deleted-thread" });
    store.observeThreadState({
      threadId: deleted.id,
      agentKind: deleted.agentKind,
      sessionConfigOptions: null,
    });
    store.retainThreads(new Set([row.id]));
    expect(store.enrichThreadRow(row).sessionConfigOptions).toEqual(expectedControls);
    expect(store.enrichThreadRow(deleted)).toBe(deleted);
  });

  it("seeds a cold server from the opened-thread runtime snapshot", () => {
    const store = new SessionConfigInventory();
    const live = dbRow({ id: "live-thread" });
    const retired = dbRow({ id: "retired-thread" });
    const token = store.beginSeed();
    store.applySeed(token, [
      runtimeSnapshot({ threadId: live.id, sessionConfigOptions: sessionControls() }),
      runtimeSnapshot({ threadId: retired.id, sessionConfigOptions: null }),
      // An older supervisor (or a session that never negotiated) stores nothing.
      runtimeSnapshot({ threadId: "silent-thread" }),
    ]);
    expect(store.enrichThreadRow(live).sessionConfigOptions).toEqual(expectedControls);
    expect(store.enrichThreadRow(retired).sessionConfigOptions).toBeNull();
    expect(store.entryFor("silent-thread")).toBeUndefined();
  });

  it("fences a thread that saw an event while the seed was in flight", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const token = store.beginSeed();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    store.applySeed(token, [runtimeSnapshot({ threadId: row.id, sessionConfigOptions: null })]);
    expect(store.enrichThreadRow(row).sessionConfigOptions).toEqual(expectedControls);
  });
  it("seeds quiet threads while preserving another thread's newer controls", () => {
    const store = new SessionConfigInventory();
    const quietRow = dbRow({ id: "thread-a" });
    const fencedRow = dbRow({ id: "thread-b" });
    const token = store.beginSeed();
    store.observeThreadState({
      threadId: "thread-b",
      agentKind: "acp-agent",
      sessionConfigOptions: null,
    });
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: "thread-a", sessionConfigOptions: sessionControls() }),
        runtimeSnapshot({ threadId: "thread-b", sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    expect(store.entryFor("thread-a")).toEqual({
      agentKind: "acp-agent",
      options: expectedControls,
    });
    expect(store.entryFor("thread-b")).toEqual({ agentKind: "acp-agent", options: null });
    const quietServed = store.enrichThreadRow(quietRow);
    expect(quietServed).toEqual(dbRow({ id: "thread-a", sessionConfigOptions: expectedControls }));
    expect(quietServed).not.toBe(quietRow);
    const fencedServed = store.enrichThreadRow(fencedRow);
    expect(fencedServed).toEqual(dbRow({ id: "thread-b", sessionConfigOptions: null }));
    expect(fencedServed).not.toBe(fencedRow);
  });

  it("accepts a seed issued before a retirement and fences only that thread", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const other = dbRow({ id: "other-thread" });
    const token = store.beginSeed();
    store.retireThread(row.id);
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: row.id, sessionConfigOptions: sessionControls() }),
        runtimeSnapshot({ threadId: other.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    expect(store.enrichThreadRow(row)).toBe(row);
    expect(store.entryFor(other.id)).toEqual({
      agentKind: "acp-agent",
      options: expectedControls,
    });
    expect(store.enrichThreadRow(other)).toEqual(
      dbRow({ id: "other-thread", sessionConfigOptions: expectedControls }),
    );
  });

  it("accepts a seed issued before a prune and fences only that thread", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const quietRow = dbRow({ id: "quiet-thread" });
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    const token = store.beginSeed();
    store.retainThreads(new Set());
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: row.id, sessionConfigOptions: sessionControls() }),
        runtimeSnapshot({ threadId: quietRow.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    expect(store.enrichThreadRow(row)).toBe(row);
    expect(store.enrichThreadRow(quietRow)).toEqual(
      dbRow({ id: "quiet-thread", sessionConfigOptions: expectedControls }),
    );
  });

  it("keeps a pending seed when the prune removes nothing", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const token = store.beginSeed();
    store.retainThreads(new Set());
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: row.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    expect(store.enrichThreadRow(row)).toEqual(dbRow({ sessionConfigOptions: expectedControls }));
  });

  it("rejects a seed issued before a clear", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    store.observeThreadState({
      threadId: row.id,
      agentKind: row.agentKind,
      sessionConfigOptions: sessionControls(),
    });
    const token = store.beginSeed();
    store.clear();
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: row.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(false);
    expect(store.enrichThreadRow(row)).toBe(row);
  });

  it("consumes a seed token so a duplicate apply cannot rewrite entries", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const token = store.beginSeed();
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: row.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    expect(
      store.applySeed(token, [runtimeSnapshot({ threadId: row.id, sessionConfigOptions: null })]),
    ).toBe(false);
    expect(store.enrichThreadRow(row)).toEqual(dbRow({ sessionConfigOptions: expectedControls }));
  });

  it("ignores a seed payload that is not an array", () => {
    const store = new SessionConfigInventory();
    const row = dbRow();
    const token = store.beginSeed();
    expect(
      store.applySeed(token, [
        runtimeSnapshot({ threadId: row.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    // A same-generation apply with a malformed payload must not corrupt entries.
    expect(
      store.applySeed(store.beginSeed(), undefined as unknown as ThreadRuntimeSnapshot[]),
    ).toBe(true);
    expect(store.enrichThreadRow(row)).toEqual(dbRow({ sessionConfigOptions: expectedControls }));
  });

  it("skips seed entries without a string threadId", () => {
    const store = new SessionConfigInventory();
    const quietRow = dbRow();
    const token = store.beginSeed();
    expect(
      store.applySeed(token, [
        runtimeSnapshot({
          threadId: undefined as unknown as string,
          sessionConfigOptions: sessionControls(),
        }),
        runtimeSnapshot({ threadId: quietRow.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    const served = store.enrichThreadRow(quietRow);
    expect(served).toEqual(dbRow({ sessionConfigOptions: expectedControls }));
    expect(served).not.toBe(quietRow);
    expect(store.entryFor(quietRow.id)).toEqual({
      agentKind: "acp-agent",
      options: expectedControls,
    });
    expect(store.entryFor(undefined as unknown as string)).toBeUndefined();
    expect(store.entryFor("")).toBeUndefined();
  });
  it("does not seed an inventory that has no runtime owner", () => {
    const store = new SessionConfigInventory();
    const quietRow = dbRow();
    const ownerlessRow = dbRow({ id: "ownerless-thread" });
    const token = store.beginSeed();
    expect(
      store.applySeed(token, [
        (({ agentKind: _owner, ...snapshot }) => snapshot)(
          runtimeSnapshot({
            threadId: ownerlessRow.id,
            sessionConfigOptions: sessionControls(),
          }),
        ),
        runtimeSnapshot({ threadId: quietRow.id, sessionConfigOptions: sessionControls() }),
      ]),
    ).toBe(true);
    const served = store.enrichThreadRow(quietRow);
    expect(served).toEqual(dbRow({ sessionConfigOptions: expectedControls }));
    expect(served).not.toBe(quietRow);
    expect(store.entryFor(quietRow.id)).toEqual({
      agentKind: "acp-agent",
      options: expectedControls,
    });
    expect(store.entryFor(ownerlessRow.id)).toBeUndefined();
    expect(store.enrichThreadRow(ownerlessRow)).toBe(ownerlessRow);
  });
});
