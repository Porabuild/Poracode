import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { RemoteClientError, type RemoteDesktopClient } from "@/shared/remote/client";
import {
  __resetRuntimeHistoryNoticeCapabilityForTest,
  noteRuntimeHistoryNoticesCapability,
} from "../remote/historyNoticeCapability";
import {
  __resetThreadHistoryNoticeStoreForTest,
  readThreadHistoryNotice,
} from "../remote/historyNoticeStore";
import { useAppStore } from "../appStore";
import { removeConfirmedHostThread } from "../hostThreadRowRemoval";
import {
  forgetThreadRuntimeWindow,
  setOlderThreadHistoryContinuation,
  setOlderThreadHistoryInvalidation,
} from "../chatRuntimePersister";
import { remoteThreadId } from "../remoteProjection";
import { runtimeHistoryBoundary } from "../runtimeHistoryBoundary";
import type { RuntimeChatItem } from "../slices/runtimeEventSlice";
import { __resetBoundedCatalogForTest } from "./catalog/boundedCatalogController";
import { __resetBoundedHistoryForTest } from "./catalog/boundedHistory";
import {
  __resetEventSocketRegistryForTest,
  recordRemoteThreadAppliedSeq,
  setRemoteServerSnapshotSeq,
} from "./eventSocketRegistry";
import {
  createSnapshotProjectionActions,
  __resetOpenRemoteThreadRequestSeqForTest,
} from "./snapshotProjection";
import type { RemoteServerRecord, RemoteServersState } from "./types";

// This test supplies the store action's get/set bindings directly. Avoid
// constructing a second global remote store through catalog import cycles; the
// thread's host resolves through the harness state.
const remoteStore = vi.hoisted(() => ({
  state: null as unknown,
}));
vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: {
    getState: () => remoteStore.state ?? { servers: [], runtime: {}, openThread: null },
  },
}));

const original = useAppStore.getState();
const connection = "history-install-host";
const viewThread = remoteThreadId(connection, "thread");
const server: RemoteServerRecord = {
  desktopId: connection,
  label: "History",
  endpoint: "http://127.0.0.1:1",
  accessToken: "fixture",
  scopes: ["session:read"],
};
const thread: Thread = {
  id: "thread",
  projectId: "project",
  title: "History",
  agentKind: "",
  config: { model: "default" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function page(
  start: number,
  end: number,
  seq: number,
): Awaited<ReturnType<RemoteDesktopClient["boundedThreadHistory"]>> {
  const goal: RuntimeChatItem = {
    id: "goal",
    type: "goal",
    state: "completed",
    streams: {},
    payload: { action: "set", objective: "Keep going" },
  };
  const tail: RuntimeChatItem[] = Array.from({ length: end - start + 1 }, (_, i) => ({
    id: `row-${start + i}`,
    type: "assistant_message",
    state: "completed",
    streams: { assistant_text: `History row ${start + i}` },
  }));
  return {
    negotiation: "legacy",
    page: {
      thread,
      runtimeItems: [goal, ...tail],
      runtimeNextCursor: start,
      snapshotSeq: seq,
      completedTurns: [],
      contextUsage: null,
      updatedAt: thread.updatedAt,
    },
  };
}

function expectThreadHistory(firstRow: number, lastRow: number, cursor: number) {
  const { runtimeItemIdsByThread, runtimeItemsByIdByThread } = useAppStore.getState();
  const rows = Array.from({ length: lastRow - firstRow + 1 }, (_, i) => firstRow + i);
  const ids = rows.map((row) => `row-${row}`);
  const items = runtimeItemsByIdByThread[viewThread];
  expect(runtimeItemIdsByThread[viewThread]).toEqual(["goal", ...ids]);
  expect(items?.goal).toMatchObject({
    type: "goal",
    state: "completed",
    payload: { action: "set", objective: "Keep going" },
  });
  expect(ids.map((id) => items?.[id])).toMatchObject(
    rows.map((row) => ({
      type: "assistant_message",
      state: "completed",
      streams: { assistant_text: `History row ${row}` },
    })),
  );
  expect(runtimeHistoryBoundary(viewThread).cursor).toBe(cursor);
}

function harness() {
  const boundedThreadHistory = vi.fn<RemoteDesktopClient["boundedThreadHistory"]>();
  const client = { boundedThreadHistory } as unknown as RemoteDesktopClient;
  let state = {
    servers: [server],
    runtime: {},
    openThread: null,
    withClient: (_key: string, invoke: (client: RemoteDesktopClient) => Promise<unknown>) =>
      invoke(client),
    scheduleServerRefresh: () => {},
  } as unknown as RemoteServersState;
  remoteStore.state = state;
  const actions = createSnapshotProjectionActions({
    get: () => state,
    set: (partial) => {
      state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
      remoteStore.state = state;
    },
    withClient: (_key, invoke) => invoke(client),
    clientForServer: () => client,
    reportRemoteServerError: vi.fn<() => void>(),
    startRemoteServerEventStream: async () => {},
    activateRemoteTerminalFeed: () => {},
  });
  state = { ...state, ...actions };
  remoteStore.state = state;
  return { actions, boundedThreadHistory };
}

beforeEach(() => {
  useAppStore.setState({ runtimeItemIdsByThread: {}, runtimeItemsByIdByThread: {} });
  __resetOpenRemoteThreadRequestSeqForTest();
  __resetRuntimeHistoryNoticeCapabilityForTest();
  __resetThreadHistoryNoticeStoreForTest();
});

afterEach(() => {
  remoteStore.state = null;
  forgetThreadRuntimeWindow(viewThread);
  setOlderThreadHistoryContinuation(null);
  setOlderThreadHistoryInvalidation(null);
  __resetBoundedCatalogForTest();
  __resetBoundedHistoryForTest();
  __resetEventSocketRegistryForTest();
  useAppStore.setState(original, true);
});

it("installs the projected ordinary overlap and cursor together through the real open action", async () => {
  const { actions, boundedThreadHistory } = harness();
  boundedThreadHistory
    .mockResolvedValueOnce(page(80, 150, 1))
    .mockResolvedValueOnce(page(120, 160, 2));
  expect(await actions.openRemoteThread(connection, "thread", { focus: false })).toBe(true);
  const readerRow = useAppStore.getState().runtimeItemsByIdByThread[viewThread]!["row-80"];
  expect(await actions.openRemoteThread(connection, "thread", { focus: false })).toBe(true);
  expectThreadHistory(80, 160, 80);
  expect(useAppStore.getState().runtimeItemsByIdByThread[viewThread]!["row-80"]).toBe(readerRow);
});

it("retries an open whose history reply crossed a server epoch change", async () => {
  const { actions, boundedThreadHistory } = harness();
  setRemoteServerSnapshotSeq(connection, 5, "old-instance");
  const delayed =
    Promise.withResolvers<Awaited<ReturnType<RemoteDesktopClient["boundedThreadHistory"]>>>();
  boundedThreadHistory
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(page(120, 125, 3));
  const opened = actions.openRemoteThread(connection, "thread", { focus: false });
  setRemoteServerSnapshotSeq(connection, 3, "new-instance");
  delayed.resolve(page(80, 150, 500));

  await expect(opened).resolves.toBe(true);
  expect(boundedThreadHistory).toHaveBeenCalledTimes(2);
  expectThreadHistory(120, 125, 120);
});

it("discards a cold open whose history reply predates a confirmed deletion", async () => {
  const { actions, boundedThreadHistory } = harness();
  const reply = Promise.withResolvers<ReturnType<typeof page>>();
  boundedThreadHistory.mockReturnValueOnce(reply.promise);
  expect(useAppStore.getState().threads.some((row) => row.id === viewThread)).toBe(false);

  const opened = actions.openRemoteThread(connection, "thread", { focus: false });
  expect(boundedThreadHistory).toHaveBeenCalledOnce();
  removeConfirmedHostThread({
    viewThreadId: viewThread,
    hostThreadId: thread.id,
    visualHostId: undefined,
  });
  reply.resolve(page(80, 85, 1));

  await expect(opened).resolves.toBe(false);
  expect(useAppStore.getState().threads.some((row) => row.id === viewThread)).toBe(false);
  expect(useAppStore.getState().runtimeItemIdsByThread[viewThread]).toBeUndefined();
});

it.each([
  [503, "persistence_read_refused", false],
  [503, "persistence_busy", false],
  [503, "persistence_degraded", false],
  [503, "persistence_unavailable", false],
  [401, "unauthorized", false],
  [404, "not_found", false],
  [413, "response_too_large", false],
  [499, "cancelled", false],
  [500, "persistence_identity_invalid", false],
  [503, "persistence_contaminated", true],
  [409, "runtime_history_notice_unsupported", true],
] as const)(
  "only offers history recovery for a gap refusal (%s %s)",
  async (status, code, recovery) => {
    const { actions, boundedThreadHistory } = harness();
    noteRuntimeHistoryNoticesCapability(connection, true);
    boundedThreadHistory.mockRejectedValueOnce(new RemoteClientError("Read refused", status, code));
    expect(
      await actions.openRemoteThread(connection, "thread", { focus: false, quiet: true }),
    ).toBe(false);
    expect(readThreadHistoryNotice(viewThread)?.needsReview ?? false).toBe(recovery);
  },
);

it("clears an unconfirmed gap warning when reopening history succeeds", async () => {
  const { actions, boundedThreadHistory } = harness();
  noteRuntimeHistoryNoticesCapability(connection, true);
  boundedThreadHistory
    .mockRejectedValueOnce(new RemoteClientError("Open gap", 503, "persistence_contaminated"))
    .mockResolvedValueOnce(page(80, 90, 1));
  expect(await actions.openRemoteThread(connection, "thread", { focus: false, quiet: true })).toBe(
    false,
  );
  expect(readThreadHistoryNotice(viewThread)?.needsReview).toBe(true);
  expect(await actions.openRemoteThread(connection, "thread", { focus: false })).toBe(true);
  expect(readThreadHistoryNotice(viewThread)?.needsReview).toBe(false);
  expectThreadHistory(80, 90, 80);
});

it("does not pre-seed a stale projected snapshot's disjoint cursor before shared arbitration", async () => {
  const { actions, boundedThreadHistory } = harness();
  boundedThreadHistory
    .mockResolvedValueOnce(page(80, 90, 10))
    .mockResolvedValueOnce(page(120, 125, 5));
  await actions.openRemoteThread(connection, "thread", { focus: false });
  const generation = runtimeHistoryBoundary(viewThread).generation;
  recordRemoteThreadAppliedSeq(connection, "thread", 10);
  await actions.openRemoteThread(connection, "thread", { focus: false });
  expectThreadHistory(80, 90, 80);
  expect(runtimeHistoryBoundary(viewThread).generation).toBe(generation);
});

it("preserves a restored reader prefix while its first online attach awaits history", async () => {
  const { actions, boundedThreadHistory } = harness();
  const loaded = page(80, 150, 0).page.runtimeItems as RuntimeChatItem[];
  useAppStore.getState().hydrateThreadRuntimeItems(viewThread, loaded);
  const readerRow = useAppStore.getState().runtimeItemsByIdByThread[viewThread]!["row-80"];
  runtimeHistoryBoundary(viewThread).cursor = 80;
  let resolve!: (value: ReturnType<typeof page>) => void;
  boundedThreadHistory.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const attached = actions.openRemoteThread(connection, "thread", {
    focus: false,
  });
  expectThreadHistory(80, 150, 80);
  resolve(page(120, 160, 1));
  expect(await attached).toBe(true);
  expectThreadHistory(80, 160, 80);
  expect(useAppStore.getState().runtimeItemsByIdByThread[viewThread]!["row-80"]).toBe(readerRow);
});

it("replaces a restored reader with an authoritative disjoint tail", async () => {
  const { actions, boundedThreadHistory } = harness();
  useAppStore.setState({
    view: { kind: "thread", panes: ["other-thread", viewThread] },
    focusedPaneId: "other-thread",
  });
  useAppStore
    .getState()
    .hydrateThreadRuntimeItems(viewThread, page(80, 90, 0).page.runtimeItems as RuntimeChatItem[]);
  runtimeHistoryBoundary(viewThread).cursor = 80;
  boundedThreadHistory.mockResolvedValueOnce(page(120, 125, 1));
  expect(
    await actions.openRemoteThread(connection, "thread", {
      focus: false,
    }),
  ).toBe(true);
  expectThreadHistory(120, 125, 120);
  expect(useAppStore.getState()).toMatchObject({
    view: { kind: "thread", panes: ["other-thread", viewThread] },
    focusedPaneId: "other-thread",
  });
});

it("keeps an unwatched reader's cached history when its refresh fails", async () => {
  const { actions, boundedThreadHistory } = harness();
  useAppStore
    .getState()
    .hydrateThreadRuntimeItems(viewThread, page(80, 150, 0).page.runtimeItems as RuntimeChatItem[]);
  runtimeHistoryBoundary(viewThread).cursor = 80;
  boundedThreadHistory.mockRejectedValueOnce(
    new RemoteClientError("Host offline", 503, "unavailable"),
  );
  expect(await actions.openRemoteThread(connection, "thread", { focus: false, quiet: true })).toBe(
    false,
  );
  expectThreadHistory(80, 150, 80);
});

it("clears a failed first open's load warning once a retried open installs history", async () => {
  const { actions, boundedThreadHistory } = harness();
  boundedThreadHistory
    .mockRejectedValueOnce(new RemoteClientError("Host busy", 503, "unavailable"))
    .mockResolvedValueOnce(page(80, 90, 1));
  expect(await actions.openRemoteThread(connection, "thread", { focus: false, quiet: true })).toBe(
    false,
  );
  // The pane reader surfaces the failed first open.
  useAppStore.getState().setRuntimeHydrationStatus(viewThread, "failed");

  // The restored-pane lifecycle's quiet retry installs the authoritative tail.
  expect(await actions.openRemoteThread(connection, "thread", { focus: false, quiet: true })).toBe(
    true,
  );
  expectThreadHistory(80, 90, 80);
  expect(useAppStore.getState().runtimeHydrationStatus[viewThread]).toBeUndefined();
});
