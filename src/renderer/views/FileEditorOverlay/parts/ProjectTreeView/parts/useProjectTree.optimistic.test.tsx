import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation, ProjectTreeEntry } from "@/shared/contracts";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { resetProjectTreeStore, useProjectTreeStore } from "@/renderer/state/projectTreeStore";
import { useProjectTree } from "./useProjectTree";

type TreeResult = { directoryPath: string; entries: ProjectTreeEntry[] };
const bridge = vi.hoisted(() => ({
  listProjectTree:
    vi.fn<
      (args: { projectLocation: ProjectLocation; directoryPath: string }) => Promise<TreeResult>
    >(),
  deleteProjectEntry: vi.fn<() => Promise<void>>(),
  createProjectEntry: vi.fn<() => Promise<void>>(),
  renameProjectEntry: vi.fn<() => Promise<void>>(),
  moveProjectEntry: vi.fn<() => Promise<void>>(),
  searchProjectTree: vi.fn<() => Promise<{ entries: ProjectTreeEntry[] }>>(),
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge }));

const file = (path: string): ProjectTreeEntry => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  type: "file",
});
const dir = (path: string): ProjectTreeEntry => ({ ...file(path), type: "directory" });
const initialTree: Record<string, ProjectTreeEntry[]> = {
  "": [dir("src"), file("old.txt")],
  src: [file("src/a.txt")],
};
const names = (path: string) =>
  (useProjectTreeStore.getState().directoryEntries[path] ?? []).map((entry) => entry.path);

async function mountLoaded(projectId: string) {
  bridge.listProjectTree.mockImplementation(({ directoryPath }) =>
    Promise.resolve({ directoryPath, entries: initialTree[directoryPath] ?? [] }),
  );
  const hook = renderHook(useProjectTree, {
    initialProps: {
      rootContext: {
        projectId,
        projectName: projectId,
        rootLabel: projectId,
        remoteServerId: "paired-host",
        projectLocation: {
          kind: "posix" as const,
          path: `/fixture/${projectId}`,
          remoteServerId: "paired-host",
        },
      },
      onSelectFile: vi.fn<(path: string) => void>(),
    },
  });
  await waitFor(() => expect(names("")).toEqual(["src", "old.txt"]));
  await act(async () => hook.result.current.toggleDirectory("src"));
  await waitFor(() => expect(names("src")).toEqual(["src/a.txt"]));
  return hook;
}

describe("project tree optimistic mutations", () => {
  beforeEach(() => {
    resetProjectTreeStore();
    useFileEditorStore.setState({ refreshToken: 0, buffers: {}, tabs: [], activePath: null });
    for (const mock of Object.values(bridge)) mock.mockReset();
    bridge.searchProjectTree.mockResolvedValue({ entries: [] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("closes the draft and shows a created entry before the host answers", async () => {
    const pending = Promise.withResolvers<void>();
    bridge.createProjectEntry.mockReturnValue(pending.promise);
    const hook = await mountLoaded("create-pending");
    act(() =>
      hook.result.current.setDraft({ mode: "create", type: "file", parentPath: "src", value: "b" }),
    );
    let result: Promise<void> | undefined;
    act(() => {
      result = hook.result.current.handleCreateEntry("src", "file", "b.txt");
    });
    expect(hook.result.current.draft).toBeNull();
    expect(names("src")).toEqual(["src/a.txt", "src/b.txt"]);
    await act(async () => {
      pending.resolve();
      await result;
    });
    expect(names("src")).toContain("src/b.txt");
  });

  it("rolls back a failed create, reopens the draft, and rethrows", async () => {
    bridge.createProjectEntry.mockRejectedValue(new Error("exists"));
    const hook = await mountLoaded("create-fail");
    await act(async () => {
      await expect(hook.result.current.handleCreateEntry("src", "file", "b.txt")).rejects.toThrow(
        "exists",
      );
    });
    expect(names("src")).toEqual(["src/a.txt"]);
    expect(hook.result.current.draft).toEqual({
      mode: "create",
      type: "file",
      parentPath: "src",
      value: "b.txt",
    });
  });

  it("renames locally before the host answers, preserves open tabs until confirmed, and rolls back on failure", async () => {
    const pending = Promise.withResolvers<void>();
    bridge.renameProjectEntry.mockReturnValue(pending.promise);
    const hook = await mountLoaded("rename");
    useFileEditorStore.setState({
      tabs: ["old.txt", "new.txt"],
      activePath: "old.txt",
      buffers: {
        "new.txt": {
          path: "new.txt",
          content: "unsaved target edits",
          savedContent: "original",
          isDirty: true,
        } as never,
      },
    });
    let result: Promise<void> | undefined;
    act(() => {
      result = hook.result.current.handleRenameEntry("old.txt", "new.txt");
    });
    expect(names("")).toEqual(["src", "new.txt"]);
    // Open tabs/buffers stay untouched until the host confirms so EEXIST cannot destroy edits.
    expect(useFileEditorStore.getState().tabs).toEqual(["old.txt", "new.txt"]);
    expect(useFileEditorStore.getState().buffers["new.txt"]?.content).toBe("unsaved target edits");
    const settled = result!.catch((error: unknown) => error);
    await act(async () => {
      pending.reject(new Error("EEXIST"));
      await settled;
    });
    expect(names("")).toEqual(["src", "old.txt"]);
    expect(useFileEditorStore.getState().tabs).toEqual(["old.txt", "new.txt"]);
    expect(useFileEditorStore.getState().buffers["new.txt"]?.content).toBe("unsaved target edits");
    expect(useFileEditorStore.getState().activePath).toBe("old.txt");
  });

  it("remaps open tabs once a rename is confirmed by the host", async () => {
    bridge.renameProjectEntry.mockResolvedValue(undefined);
    const hook = await mountLoaded("rename-ok");
    useFileEditorStore.setState({ tabs: ["old.txt"], activePath: "old.txt" });
    await act(async () => hook.result.current.handleRenameEntry("old.txt", "new.txt"));
    expect(names("")).toEqual(["src", "new.txt"]);
    expect(useFileEditorStore.getState().tabs).toEqual(["new.txt"]);
    expect(useFileEditorStore.getState().activePath).toBe("new.txt");
  });

  it("removes a deleted entry immediately and restores it when the host fails", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending = Promise.withResolvers<void>();
    bridge.deleteProjectEntry.mockReturnValue(pending.promise);
    const hook = await mountLoaded("delete");
    useFileEditorStore.setState({ tabs: ["old.txt"], activePath: "old.txt" });
    let result: Promise<void> | undefined;
    act(() => {
      result = hook.result.current.handleEntryAction(file("old.txt"), "delete");
    });
    expect(names("")).toEqual(["src"]);
    // Tabs stay open until the host confirms so a failed delete cannot discard edits.
    expect(useFileEditorStore.getState().tabs).toEqual(["old.txt"]);
    await act(async () => {
      pending.reject(new Error("denied"));
      await result;
    });
    expect(names("")).toEqual(["src", "old.txt"]);
    expect(useFileEditorStore.getState().tabs).toEqual(["old.txt"]);
  });

  it("closes tabs of a deleted entry after the host confirms", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    bridge.deleteProjectEntry.mockResolvedValue(undefined);
    const hook = await mountLoaded("delete-ok");
    useFileEditorStore.setState({ tabs: ["old.txt"], activePath: "old.txt" });
    await act(async () => hook.result.current.handleEntryAction(file("old.txt"), "delete"));
    expect(useFileEditorStore.getState().tabs).toEqual([]);
  });

  it("moves an entry into a loaded folder immediately and rolls back on failure", async () => {
    const pending = Promise.withResolvers<void>();
    bridge.moveProjectEntry.mockReturnValue(pending.promise);
    const hook = await mountLoaded("move");
    useFileEditorStore.setState({ tabs: ["old.txt"], activePath: "old.txt" });
    let result: Promise<void> | undefined;
    act(() => {
      result = hook.result.current.handleMovePath("old.txt", "src");
    });
    expect(names("")).toEqual(["src"]);
    expect(names("src")).toEqual(["src/a.txt", "src/old.txt"]);
    // Open tabs stay untouched until the host confirms so a conflicting move cannot clobber buffers.
    expect(useFileEditorStore.getState().tabs).toEqual(["old.txt"]);
    const settled = result!.catch((error: unknown) => error);
    await act(async () => {
      pending.reject(new Error("denied"));
      await settled;
    });
    expect(names("")).toEqual(["src", "old.txt"]);
    expect(names("src")).toEqual(["src/a.txt"]);
    expect(useFileEditorStore.getState().tabs).toEqual(["old.txt"]);
  });

  it("remaps a renamed folder's cached children and expansion", async () => {
    bridge.renameProjectEntry.mockReturnValue(new Promise(() => {}));
    const hook = await mountLoaded("rename-dir");
    act(() => {
      void hook.result.current.handleRenameEntry("src", "lib");
    });
    expect(names("")).toEqual(["lib", "old.txt"]);
    expect(names("lib")).toEqual(["lib/a.txt"]);
    expect(useProjectTreeStore.getState().directoryEntries["src"]).toBeUndefined();
    expect(useProjectTreeStore.getState().expandedPaths["lib"]).toBe(true);
  });
});
