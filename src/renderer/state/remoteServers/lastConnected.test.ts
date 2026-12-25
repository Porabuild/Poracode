import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { installLastConnectedStamp, noteConnectionHeard } from "./lastConnected";
import type { RemoteServerRecord, RemoteServersState, RemoteServerStatus } from "./types";

// Records saved before the timestamp existed carry no `lastConnectedAt`.
const record = (connectionId: string): RemoteServerRecord => ({
  connectionId,
  desktopId: connectionId,
  label: connectionId,
  endpoint: "http://127.0.0.1:1/",
  accessToken: "",
  scopes: [],
});

const setup = () => {
  const store = createStore<RemoteServersState>()(
    () => ({ servers: [record("a"), record("b")], runtime: {} }) as unknown as RemoteServersState,
  );
  installLastConnectedStamp(store);
  const go = async (status: RemoteServerStatus) => {
    store.setState({ runtime: { a: { status, projects: [], threads: [] } } });
    await Promise.resolve();
    return store.getState().servers.map((server) => server.lastConnectedAt);
  };
  return { store, go };
};

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

it("stamps a connection when it comes up, then when its host was last heard from", async () => {
  const { go } = setup();
  vi.setSystemTime(1_000);
  expect(await go("connecting")).toEqual([undefined, undefined]);
  expect(await go("online")).toEqual([1_000, undefined]);
  vi.setSystemTime(9_000);
  noteConnectionHeard("a");
  // The drop is only noticed much later, after this device wakes.
  vi.setSystemTime(90_000);
  expect(await go("connecting")).toEqual([9_000, undefined]);
  vi.setSystemTime(95_000);
  expect(await go("offline")).toEqual([9_000, undefined]);
});

it("does not bring back a connection removed in the same turn", async () => {
  const { store, go } = setup();
  await go("online");
  store.setState({ runtime: { a: { status: "offline", projects: [], threads: [] } } });
  store.setState({ servers: [record("b")] });
  await Promise.resolve();
  expect(store.getState().servers).toEqual([record("b")]);
});
