import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsSubjectId, type SettingsMutation } from "@/shared/settingsTransactions";
import type { McpServer } from "@/shared/contracts";
import {
  type McpServersSink,
  readCurrentServers,
  removeServerRow,
  sharedSettingsServerPersistence,
  updateServerRow,
} from "./mcpServersMutation";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

const server: McpServer = {
  id: "memory-id",
  name: "memory",
  description: "Memory tools",
  enabled: true,
  timeoutMs: 30_000,
  transport: { type: "stdio", command: "npx", args: ["-y", "server-memory"], env: {} },
};

const teammate: McpServer = { ...server, id: "teammate-id", name: "teammate" };

function makeSink(options: {
  servers?: McpServer[];
  loadServers?: () => Promise<McpServer[]>;
  saveServers?: (servers: McpServer[]) => Promise<void>;
}) {
  return {
    servers: options.servers ?? [],
    ...(options.loadServers ? { loadServers: options.loadServers } : {}),
    saveServers: options.saveServers ?? (async () => undefined),
  };
}

describe("mcpServersMutation", () => {
  it("readCurrentServers prefers the fresh read over the captured list", async () => {
    const loadServers = vi.fn<() => Promise<McpServer[]>>(async () => [teammate]);
    const sink = makeSink({ servers: [server], loadServers });
    await expect(readCurrentServers(sink)).resolves.toEqual([teammate]);
    expect(loadServers).toHaveBeenCalledOnce();
  });

  it("updateServerRow applies the intent to the fresh list and preserves the rest", async () => {
    const saveServers = vi.fn<(servers: McpServer[]) => Promise<void>>(async () => undefined);
    // The fresh list carries the row's latest fields plus another client's
    // server; the captured display list has neither.
    const sink = makeSink({
      servers: [server],
      loadServers: async () => [{ ...server, timeoutMs: 99 }, teammate],
      saveServers,
    });
    await updateServerRow(sink, server.id, (item) => ({ ...item, enabled: false }));
    expect(saveServers).toHaveBeenCalledExactlyOnceWith(
      [{ ...server, timeoutMs: 99, enabled: false }, teammate],
      [{ ...server, timeoutMs: 99 }, teammate],
    );
  });

  it("updateServerRow writes nothing when the row is already gone", async () => {
    const saveServers = vi.fn<(servers: McpServer[]) => Promise<void>>(async () => undefined);
    const sink = makeSink({
      servers: [server],
      loadServers: async () => [teammate],
      saveServers,
    });
    await updateServerRow(sink, server.id, (item) => ({ ...item, enabled: false }));
    expect(saveServers).not.toHaveBeenCalled();
  });

  it("updateServerRow propagates a saveServers refusal", async () => {
    const saveServers = vi.fn<(servers: McpServer[]) => Promise<void>>(async () => {
      throw new Error("refused");
    });
    const sink = makeSink({ servers: [server], loadServers: async () => [server], saveServers });
    await expect(
      updateServerRow(sink, server.id, (item) => ({ ...item, enabled: false })),
    ).rejects.toThrow("refused");
    expect(saveServers).toHaveBeenCalledExactlyOnceWith([{ ...server, enabled: false }], [server]);
  });

  it("updateServerRow shows the edit before the fresh read resolves", async () => {
    let shown: McpServer[] = [server];
    const read = Promise.withResolvers<McpServer[]>();
    const saveServers = vi.fn<(servers: McpServer[]) => Promise<void>>(async () => undefined);
    const sink = {
      ...makeSink({ servers: [server], loadServers: () => read.promise, saveServers }),
      applyOptimistic: (edit: (servers: McpServer[]) => McpServer[]) => {
        shown = edit(shown);
        return () => undefined;
      },
    };
    const pending = updateServerRow(sink, server.id, (item) => ({ ...item, enabled: false }));
    expect(shown).toEqual([{ ...server, enabled: false }]);
    expect(saveServers).not.toHaveBeenCalled();
    read.resolve([server]);
    await pending;
    expect(saveServers).toHaveBeenCalledOnce();
  });

  it("updateServerRow reverts the optimistic edit on refusal or a vanished row", async () => {
    const revert = vi.fn<() => void>();
    const applyOptimistic = vi.fn<McpServersSink["applyOptimistic"] & object>(() => revert);
    const refusing = {
      ...makeSink({
        servers: [server],
        loadServers: async () => [server],
        saveServers: async () => {
          throw new Error("refused");
        },
      }),
      applyOptimistic,
    };
    await expect(
      updateServerRow(refusing, server.id, (item) => ({ ...item, enabled: false })),
    ).rejects.toThrow("refused");
    expect(revert).toHaveBeenCalledTimes(1);
    const vanished = {
      ...makeSink({ servers: [server], loadServers: async () => [teammate] }),
      applyOptimistic,
    };
    await updateServerRow(vanished, server.id, (item) => ({ ...item, enabled: false }));
    expect(revert).toHaveBeenCalledTimes(2);
  });

  it("removeServerRow removes only the targeted id from the fresh list", async () => {
    const saveServers = vi.fn<(servers: McpServer[]) => Promise<void>>(async () => undefined);
    const sink = makeSink({
      servers: [server],
      loadServers: async () => [teammate, server],
      saveServers,
    });
    await removeServerRow(sink, server.id);
    expect(saveServers).toHaveBeenCalledExactlyOnceWith([teammate], [teammate, server]);
  });

  it("removeServerRow writes nothing when the row is already gone", async () => {
    const saveServers = vi.fn<(servers: McpServer[]) => Promise<void>>(async () => undefined);
    const sink = makeSink({ servers: [server], loadServers: async () => [], saveServers });
    await removeServerRow(sink, server.id);
    expect(saveServers).not.toHaveBeenCalled();
  });
});

describe("sharedSettingsServerPersistence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useSharedSettings.setState({ mcpServers: [], sharedSettingsHydrated: true });
  });

  it("loadServers waits for hydration and returns the live store list", async () => {
    useSharedSettings.setState({ sharedSettingsHydrated: false, mcpServers: [] });
    const pending = sharedSettingsServerPersistence().loadServers();
    const states: string[] = [];
    void pending.then(() => states.push("resolved"));
    // Two microtask turns: a read that ignored hydration would have resolved
    // to the empty default list by now.
    await Promise.resolve();
    await Promise.resolve();
    expect(states).toEqual([]);
    useSharedSettings.setState({ mcpServers: [server], sharedSettingsHydrated: true });
    await pending;
    expect(states).toEqual(["resolved"]);
  });

  it("saveServers waits for hydration before committing to the store", async () => {
    useSharedSettings.setState({ sharedSettingsHydrated: false, mcpServers: [] });
    const pending = sharedSettingsServerPersistence().saveServers([server], []);
    const states: string[] = [];
    void pending.then(() => states.push("resolved"));
    await Promise.resolve();
    await Promise.resolve();
    // Unhydrated: neither a commit nor a confirmation — an unhydrated flush
    // would skip the bridge write, so this save could not be credited.
    expect(states).toEqual([]);
    expect(useSharedSettings.getState().mcpServers).toEqual([]);
    useSharedSettings.setState({ sharedSettingsHydrated: true });
    await pending;
    expect(states).toEqual(["resolved"]);
    expect(useSharedSettings.getState().mcpServers).toEqual([server]);
  });

  it("uses the managed host list and fences an intentional edit against its revision", async () => {
    const current = [server, teammate];
    const subject = { kind: "field", field: "mcpServers" } as const;
    const revision = "s1:" + "1".repeat(64);
    const authorityId = "bd2bbab3-e3d0-41fb-834c-dead8db3aa00";
    const snapshot = {
      authorityId,
      settings: { mcpServers: current },
      revisions: { [settingsSubjectId(subject)]: revision },
    };
    const mutate = vi
      .fn<(input: SettingsMutation) => Promise<{ status: "conflict" | "committed" }>>()
      .mockResolvedValueOnce({ status: "conflict" })
      .mockResolvedValueOnce({ status: "committed" });
    vi.stubGlobal("poracode", {
      getSharedSettings: async () => snapshot.settings,
      settingsTransactionSnapshot: async () => snapshot,
      settingsTransactionMutate: mutate,
    });
    useSharedSettings.setState({ sharedSettingsHydrated: true, mcpServers: [server] });
    const sink = sharedSettingsServerPersistence();
    expect(await sink.loadServers()).toEqual(current);
    // This older window never saw the teammate's server.
    await expect(sink.saveServers([], [server])).rejects.toThrow("Reload");
    expect(mutate).not.toHaveBeenCalled();
    // An intervening host commit after the snapshot refuses the write too.
    await expect(sink.saveServers([teammate], current)).rejects.toThrow("Reload");
    expect(useSharedSettings.getState().mcpServers).toEqual([server]);
    await sink.saveServers([teammate], current);
    expect(mutate).toHaveBeenLastCalledWith({
      version: 1,
      authorityId,
      edits: [{ subject, expectedRevision: revision, operation: "set", value: [teammate] }],
    });
    expect(useSharedSettings.getState().mcpServers).toEqual([teammate]);
  });

  it("applyOptimistic edits the store at once and its undo spares a newer list", () => {
    useSharedSettings.setState({ mcpServers: [server] });
    const sink = sharedSettingsServerPersistence();
    const undo = sink.applyOptimistic((servers) =>
      servers.map((item) => ({ ...item, enabled: false })),
    );
    expect(useSharedSettings.getState().mcpServers).toEqual([{ ...server, enabled: false }]);
    undo();
    expect(useSharedSettings.getState().mcpServers).toEqual([server]);
    const undoStale = sink.applyOptimistic((servers) =>
      servers.map((item) => ({ ...item, enabled: false })),
    );
    useSharedSettings.setState({ mcpServers: [teammate] });
    undoStale();
    expect(useSharedSettings.getState().mcpServers).toEqual([teammate]);
  });

  it("applyOptimistic layers overlapping edits and restores the authoritative base if both undo", () => {
    useSharedSettings.setState({ mcpServers: [server] });
    const sink = sharedSettingsServerPersistence();
    const undoFirst = sink.applyOptimistic((servers) =>
      servers.map((item) => ({ ...item, disabledTools: ["tool-a"] })),
    );
    const undoSecond = sink.applyOptimistic((servers) =>
      servers.map((item) => ({
        ...item,
        disabledTools: [...(item.disabledTools ?? []), "tool-b"],
      })),
    );
    expect(useSharedSettings.getState().mcpServers[0]?.disabledTools).toEqual(["tool-a", "tool-b"]);
    undoFirst();
    expect(useSharedSettings.getState().mcpServers[0]?.disabledTools).toEqual(["tool-b"]);
    undoSecond();
    expect(useSharedSettings.getState().mcpServers).toEqual([server]);
  });

  it("saveServers commits the store list once hydrated", async () => {
    await sharedSettingsServerPersistence().saveServers([teammate], []);
    expect(useSharedSettings.getState().mcpServers).toEqual([teammate]);
  });
});
