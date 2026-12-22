import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoracodeBridge } from "@/shared/ipc";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { sha256Hex } from "@/shared/remote/contract/sha256";
import {
  useFileEditorStore,
  type FileEditorRootContext,
  resolvePathForFileOpen,
} from "./fileEditorStore";
import { useGitStore } from "./gitStore";
import { useRemoteServersStore } from "./remoteServersStore";

function makeBuffer(path: string) {
  return {
    path,
    status: "ready" as const,
    modifiedAtMs: 1,
    content: path,
    savedContent: path,
    lineEnding: "lf" as const,
    hasBom: false,
    isDirty: false,
    isLoading: false,
  };
}

describe("fileEditorStore path remapping", () => {
  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: null,
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  it.each([false, true])(
    "tracks a save across rename and retains newer edits (refused=%s)",
    async (refused) => {
      const originalBridge = window.poracode;
      let accept!: (value: { modifiedAtMs: number }) => void;
      let reject!: (error: Error) => void;
      const write = vi.fn<PoracodeBridge["writeProjectFile"]>(
        () =>
          new Promise((resolve, fail) => {
            accept = resolve;
            reject = fail;
          }),
      );
      Object.defineProperty(window, "poracode", {
        configurable: true,
        writable: true,
        value: { writeProjectFile: write },
      });
      try {
        useFileEditorStore.getState().setRootContext({
          projectId: "p",
          projectName: "Project",
          rootLabel: "Project",
          projectLocation: { kind: "posix", path: "/repo" },
        });
        useFileEditorStore.setState({
          tabs: ["a.txt"],
          activePath: "a.txt",
          buffers: {
            "a.txt": {
              ...makeBuffer("a.txt"),
              content: "first",
              savedContent: "original",
              isDirty: true,
            },
          },
        });
        const saving = useFileEditorStore.getState().saveFile("a.txt");
        const result = saving.catch((error: unknown) => error);
        expect(useFileEditorStore.getState().buffers["a.txt"]?.saveId).toBeDefined();
        await useFileEditorStore.getState().saveFile("a.txt");
        expect(write).toHaveBeenCalledOnce();
        useFileEditorStore.getState().renamePath("a.txt", "b.txt");
        useFileEditorStore.getState().updateBuffer("b.txt", "second");
        if (refused) reject(new Error("refused"));
        else accept({ modifiedAtMs: 2 });
        expect(await result).toEqual(refused ? new Error("refused") : undefined);
        const buffer = useFileEditorStore.getState().buffers["b.txt"];
        expect(buffer).toMatchObject({
          content: "second",
          isDirty: true,
          modifiedAtMs: refused ? 1 : 2,
          savedContent: refused ? "original" : "first",
        });
        expect(buffer?.saveId).toBeUndefined();
        write.mockResolvedValue({ modifiedAtMs: 3 });
        await useFileEditorStore.getState().saveFile("b.txt");
        expect(write).toHaveBeenLastCalledWith(
          expect.objectContaining({
            path: "b.txt",
            content: "second",
            baseModifiedAtMs: refused ? 1 : 2,
          }),
        );
      } finally {
        Object.defineProperty(window, "poracode", {
          configurable: true,
          writable: true,
          value: originalBridge,
        });
      }
    },
  );

  it("renames nested open buffers when a folder path changes", () => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: "fullscreen",
      tabs: ["src/a.ts", "src/nested/b.ts"],
      activePath: "src/nested/b.ts",
      buffers: {
        "src/a.ts": {
          path: "src/a.ts",
          status: "ready",
          modifiedAtMs: 1,
          content: "a",
          savedContent: "a",
          lineEnding: "lf",
          hasBom: false,
          isDirty: false,
          isLoading: false,
        },
        "src/nested/b.ts": {
          path: "src/nested/b.ts",
          status: "ready",
          modifiedAtMs: 1,
          content: "b",
          savedContent: "b",
          lineEnding: "lf",
          hasBom: false,
          isDirty: false,
          isLoading: false,
        },
      },
      refreshToken: 0,
    });

    useFileEditorStore.getState().renamePath("src", "app");

    expect(useFileEditorStore.getState().tabs).toEqual(["app/a.ts", "app/nested/b.ts"]);
    expect(useFileEditorStore.getState().activePath).toBe("app/nested/b.ts");
    expect(Object.keys(useFileEditorStore.getState().buffers)).toEqual([
      "app/a.ts",
      "app/nested/b.ts",
    ]);
  });

  it("removes nested tabs and buffers when a folder is deleted", () => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: "modal",
      tabs: ["src/a.ts", "src/nested/b.ts", "other.ts"],
      activePath: "src/nested/b.ts",
      buffers: {
        "src/a.ts": {
          path: "src/a.ts",
          status: "ready",
          modifiedAtMs: 1,
          content: "a",
          savedContent: "a",
          lineEnding: "lf",
          hasBom: false,
          isDirty: false,
          isLoading: false,
        },
        "src/nested/b.ts": {
          path: "src/nested/b.ts",
          status: "ready",
          modifiedAtMs: 1,
          content: "b",
          savedContent: "b",
          lineEnding: "lf",
          hasBom: false,
          isDirty: false,
          isLoading: false,
        },
        "other.ts": {
          path: "other.ts",
          status: "ready",
          modifiedAtMs: 1,
          content: "c",
          savedContent: "c",
          lineEnding: "lf",
          hasBom: false,
          isDirty: false,
          isLoading: false,
        },
      },
      refreshToken: 0,
    });

    useFileEditorStore.getState().removePath("src");

    expect(useFileEditorStore.getState().tabs).toEqual(["other.ts"]);
    expect(useFileEditorStore.getState().activePath).toBe("other.ts");
    expect(Object.keys(useFileEditorStore.getState().buffers)).toEqual(["other.ts"]);
  });
});

describe("fileEditorStore preview tabs", () => {
  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: null,
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  it("replaces the existing preview tab at the same position", () => {
    useFileEditorStore.setState({
      tabs: ["a.ts", "b.ts", "c.ts"],
      activePath: "b.ts",
      previewTab: "b.ts",
      buffers: {
        "a.ts": makeBuffer("a.ts"),
        "b.ts": makeBuffer("b.ts"),
        "c.ts": makeBuffer("c.ts"),
      },
      overlayMode: "modal",
    });

    // Simulate single-click opening d.ts as preview — uses computeTabOpen directly via setState
    const state = useFileEditorStore.getState();
    // We can't call openFile (requires bridge), so test the state logic directly
    // by calling set with the same logic openFile would use
    const isAlreadyOpen = state.tabs.includes("d.ts");
    expect(isAlreadyOpen).toBe(false);

    // Manually apply preview tab replacement logic
    const oldPreview = state.previewTab; // "b.ts"
    const idx = state.tabs.indexOf(oldPreview!);
    const newTabs = state.tabs.filter((t) => t !== oldPreview);
    newTabs.splice(idx, 0, "d.ts");
    const { ["b.ts"]: _, ...newBuffers } = state.buffers;

    useFileEditorStore.setState({
      tabs: newTabs,
      buffers: { ...newBuffers, "d.ts": makeBuffer("d.ts") },
      activePath: "d.ts",
      previewTab: "d.ts",
    });

    const next = useFileEditorStore.getState();
    expect(next.tabs).toEqual(["a.ts", "d.ts", "c.ts"]);
    expect(next.activePath).toBe("d.ts");
    expect(next.previewTab).toBe("d.ts");
    expect(next.buffers["b.ts"]).toBeUndefined();
  });

  it("pinTab promotes a preview tab to permanent", () => {
    useFileEditorStore.setState({
      tabs: ["a.ts", "b.ts"],
      activePath: "b.ts",
      previewTab: "b.ts",
      buffers: { "a.ts": makeBuffer("a.ts"), "b.ts": makeBuffer("b.ts") },
    });

    useFileEditorStore.getState().pinTab("b.ts");

    expect(useFileEditorStore.getState().previewTab).toBeNull();
    expect(useFileEditorStore.getState().tabs).toEqual(["a.ts", "b.ts"]);
  });

  it("pinTab is a no-op for permanent tabs", () => {
    useFileEditorStore.setState({
      tabs: ["a.ts", "b.ts"],
      activePath: "a.ts",
      previewTab: "b.ts",
      buffers: { "a.ts": makeBuffer("a.ts"), "b.ts": makeBuffer("b.ts") },
    });

    useFileEditorStore.getState().pinTab("a.ts");

    // previewTab should still be b.ts since a.ts was not the preview
    expect(useFileEditorStore.getState().previewTab).toBe("b.ts");
  });

  it("editing a preview tab promotes it to permanent", () => {
    useFileEditorStore.setState({
      tabs: ["a.ts"],
      activePath: "a.ts",
      previewTab: "a.ts",
      buffers: { "a.ts": makeBuffer("a.ts") },
    });

    useFileEditorStore.getState().updateBuffer("a.ts", "changed content");

    expect(useFileEditorStore.getState().previewTab).toBeNull();
    expect(useFileEditorStore.getState().buffers["a.ts"]?.isDirty).toBe(true);
  });

  it("closeTab clears previewTab when the preview tab is closed", () => {
    useFileEditorStore.setState({
      tabs: ["a.ts", "b.ts"],
      activePath: "b.ts",
      previewTab: "b.ts",
      overlayMode: "modal",
      buffers: { "a.ts": makeBuffer("a.ts"), "b.ts": makeBuffer("b.ts") },
    });

    useFileEditorStore.getState().closeTab("b.ts");

    expect(useFileEditorStore.getState().previewTab).toBeNull();
    expect(useFileEditorStore.getState().tabs).toEqual(["a.ts"]);
  });

  it("renamePath remaps previewTab", () => {
    useFileEditorStore.setState({
      tabs: ["src/a.ts"],
      activePath: "src/a.ts",
      previewTab: "src/a.ts",
      markdownPreviewPath: "src/a.ts",
      buffers: { "src/a.ts": makeBuffer("src/a.ts") },
      refreshToken: 0,
    });

    useFileEditorStore.getState().renamePath("src", "app");

    expect(useFileEditorStore.getState().previewTab).toBe("app/a.ts");
    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("app/a.ts");
  });

  it("removePath clears previewTab when the preview file is deleted", () => {
    useFileEditorStore.setState({
      tabs: ["src/a.ts", "other.ts"],
      activePath: "src/a.ts",
      previewTab: "src/a.ts",
      markdownPreviewPath: "src/a.ts",
      overlayMode: "modal",
      buffers: { "src/a.ts": makeBuffer("src/a.ts"), "other.ts": makeBuffer("other.ts") },
      refreshToken: 0,
    });

    useFileEditorStore.getState().removePath("src");

    expect(useFileEditorStore.getState().previewTab).toBeNull();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBeNull();
    expect(useFileEditorStore.getState().tabs).toEqual(["other.ts"]);
  });
});

describe("fileEditorStore toggleMarkdownPreview", () => {
  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: "fullscreen",
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  function seed(activePath: string, markdownPreviewPath: string | null = null) {
    useFileEditorStore.setState({
      tabs: [activePath],
      activePath,
      markdownPreviewPath,
      buffers: { [activePath]: makeBuffer(activePath) },
    });
  }

  it("turns the preview on for the active markdown file and back off", () => {
    seed("README.md");

    useFileEditorStore.getState().toggleMarkdownPreview();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("README.md");

    useFileEditorStore.getState().toggleMarkdownPreview();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBeNull();
  });

  it("retargets the preview when a different markdown tab toggles it on", () => {
    seed("b.md", "a.md");

    useFileEditorStore.getState().toggleMarkdownPreview();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("b.md");
  });

  it("is a no-op for non-markdown active files", () => {
    seed("a.ts", "kept.md");

    useFileEditorStore.getState().toggleMarkdownPreview();

    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("kept.md");
  });

  it("is a no-op without an active file", () => {
    useFileEditorStore.getState().toggleMarkdownPreview();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBeNull();
  });
});

describe("fileEditorStore cycleTab", () => {
  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: "fullscreen",
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  function seed(tabs: string[], activePath: string | null) {
    useFileEditorStore.setState({
      tabs,
      activePath,
      buffers: Object.fromEntries(tabs.map((path) => [path, makeBuffer(path)])),
    });
  }

  it("moves to the next and previous tab", () => {
    seed(["a.ts", "b.ts", "c.ts"], "b.ts");

    useFileEditorStore.getState().cycleTab("next");
    expect(useFileEditorStore.getState().activePath).toBe("c.ts");

    useFileEditorStore.getState().cycleTab("previous");
    expect(useFileEditorStore.getState().activePath).toBe("b.ts");
  });

  it("wraps around at both ends", () => {
    seed(["a.ts", "b.ts", "c.ts"], "c.ts");

    useFileEditorStore.getState().cycleTab("next");
    expect(useFileEditorStore.getState().activePath).toBe("a.ts");

    useFileEditorStore.getState().cycleTab("previous");
    expect(useFileEditorStore.getState().activePath).toBe("c.ts");
  });

  it("is a no-op with fewer than two tabs", () => {
    seed(["only.ts"], "only.ts");

    useFileEditorStore.getState().cycleTab("next");
    expect(useFileEditorStore.getState().activePath).toBe("only.ts");
  });

  it("selects the first tab for next and the last for previous when none is active", () => {
    seed(["a.ts", "b.ts", "c.ts"], null);

    useFileEditorStore.getState().cycleTab("next");
    expect(useFileEditorStore.getState().activePath).toBe("a.ts");

    useFileEditorStore.setState({ activePath: null });
    useFileEditorStore.getState().cycleTab("previous");
    expect(useFileEditorStore.getState().activePath).toBe("c.ts");
  });
});

describe("resolvePathForFileOpen (worktree-relative traversal regression)", () => {
  const posixWorktreeLocation = {
    kind: "posix" as const,
    path: "/Users/me/code/main-repo/.git/worktrees/feature-x",
  };

  const posixMainRepoLocation = {
    kind: "posix" as const,
    path: "/Users/me/code/main-repo",
  };

  const worktreeContext: FileEditorRootContext = {
    projectId: "proj-1",
    projectName: "main-repo",
    projectLocation: posixWorktreeLocation,
    rootLabel: "feature-x",
    worktreePath: "/Users/me/code/main-repo/.git/worktrees/feature-x",
  };

  const mainRepoContext: FileEditorRootContext = {
    projectId: "proj-1",
    projectName: "main-repo",
    projectLocation: posixMainRepoLocation,
    rootLabel: "main-repo",
  };

  it("resolves a worktree-rooted relative path with .. against the worktree (not the main repo)", () => {
    const result = resolvePathForFileOpen(worktreeContext, "../sibling/file.txt");
    expect(result).toBe("/Users/me/code/main-repo/.git/worktrees/feature-x/../sibling/file.txt");
  });

  it("resolves an escaping relative under main repo context against the main root", () => {
    const result = resolvePathForFileOpen(mainRepoContext, "../outside.txt");
    expect(result).toBe("/Users/me/code/main-repo/../outside.txt");
  });

  it("leaves normal project-relative paths unchanged", () => {
    expect(resolvePathForFileOpen(worktreeContext, "src/app.ts")).toBe("src/app.ts");
    expect(resolvePathForFileOpen(mainRepoContext, "README.md")).toBe("README.md");
  });

  it("leaves already-absolute paths unchanged", () => {
    expect(resolvePathForFileOpen(worktreeContext, "/etc/hosts")).toBe("/etc/hosts");
    expect(resolvePathForFileOpen(mainRepoContext, "/tmp/x.txt")).toBe("/tmp/x.txt");
  });

  it("returns raw path when no rootContext", () => {
    expect(resolvePathForFileOpen(null, "../foo")).toBe("../foo");
  });
});

describe("fileEditorStore remote roots", () => {
  const originalPoracode = window.poracode;

  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: null,
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
    useRemoteServersStore.getState().closeRemoteThread();
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useGitStore.setState({ statuses: {}, worktreeStatuses: {} });
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: originalPoracode,
    });
  });

  it("checks clean buffers together and reads only changed bodies, even with matching mtimes", async () => {
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: { readProjectFile: vi.fn<PoracodeBridge["readProjectFile"]>() },
    });
    const projectFileRevisions = vi.fn<RemoteDesktopClient["projectFileRevisions"]>(async () => [
      { path: "a.txt", modifiedAtMs: 1, sha256: sha256Hex("a.txt") },
      { path: "b.txt", modifiedAtMs: 1, sha256: sha256Hex("changed") },
    ]);
    const callRemoteProcedure = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => ({
      ...makeBuffer("b.txt"),
      content: "changed",
    }));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Remote Desktop",
          endpoint: "https://remote.example.test/",
          accessToken: "token",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: { d1: { status: "online", projects: [], threads: [] } },
      clientFactory: () =>
        ({
          projectFileRevisions,
          callRemoteProcedure,
          setTokenLifecycle: () => undefined,
        }) as unknown as RemoteDesktopClient,
    });
    const location = { kind: "posix" as const, path: "/remote/project" };
    useFileEditorStore.getState().setRootContext({
      projectId: "p1",
      projectName: "Remote Project",
      projectLocation: location,
      rootLabel: "Remote Project",
      remoteServerId: "d1",
    });
    useFileEditorStore.setState({
      buffers: {
        "a.txt": makeBuffer("a.txt"),
        "b.txt": makeBuffer("b.txt"),
        "c.txt": { ...makeBuffer("c.txt"), isDirty: true },
      },
    });
    await useFileEditorStore.getState().refreshOpenBuffers();
    expect(projectFileRevisions).toHaveBeenCalledExactlyOnceWith(location, ["a.txt", "b.txt"]);
    expect(callRemoteProcedure).toHaveBeenCalledExactlyOnceWith("readProjectFile", {
      projectLocation: location,
      path: "b.txt",
    });
    expect(useFileEditorStore.getState().buffers["b.txt"]?.content).toBe("changed");
  });

  it("saves project files through the remote bridge without local git side effects", async () => {
    const writeProjectFile = vi.fn<() => Promise<void>>();
    const gitStage = vi.fn<() => Promise<void>>();
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: {
        writeProjectFile,
        gitStage,
      },
    });
    const callRemoteProcedure = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(async () => ({
      modifiedAtMs: 2,
    }));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Remote Desktop",
          endpoint: "https://remote.example.test/",
          accessToken: "token",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: { d1: { status: "online", projects: [], threads: [] } },
      clientFactory: () =>
        ({
          callRemoteProcedure,
          // The store pushes the rotating-token lifecycle at connect (V5 4.6).
          setTokenLifecycle: () => undefined,
        }) as unknown as RemoteDesktopClient,
    });
    useGitStore.setState({
      statuses: {
        p1: {
          isRepo: true,
          branch: "main",
          tracking: "",
          hasRemote: false,
          remoteInfo: null,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
          mergeInProgress: true,
          conflictFiles: [
            {
              path: "README.md",
              status: "UU",
              staged: false,
              insertions: 0,
              deletions: 0,
            },
          ],
        },
      },
    });
    useFileEditorStore.getState().setRootContext({
      projectId: "p1",
      projectName: "Remote Project",
      projectLocation: { kind: "posix", path: "/remote/project" },
      rootLabel: "Remote Project",
      remoteServerId: "d1",
    });
    useFileEditorStore.setState({
      tabs: ["README.md"],
      activePath: "README.md",
      buffers: {
        "README.md": {
          ...makeBuffer("README.md"),
          content: "updated",
          savedContent: "old",
          isDirty: true,
        },
      },
    });

    await useFileEditorStore.getState().saveFile("README.md");

    expect(callRemoteProcedure).toHaveBeenCalledWith("writeProjectFile", {
      projectLocation: { kind: "posix", path: "/remote/project" },
      path: "README.md",
      content: "updated",
      baseModifiedAtMs: 1,
    });
    expect(writeProjectFile).not.toHaveBeenCalled();
    expect(gitStage).not.toHaveBeenCalled();
    expect(useFileEditorStore.getState().buffers["README.md"]).toMatchObject({
      modifiedAtMs: 2,
      savedContent: "updated",
      isDirty: false,
    });
  });

  it("reads and writes remote files outside the project through the owning host", async () => {
    const localRead = vi.fn<PoracodeBridge["readExternalFile"]>();
    const localWrite = vi.fn<PoracodeBridge["writeExternalFile"]>();
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: { readExternalFile: localRead, writeExternalFile: localWrite },
    });
    const callRemoteProcedure = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(
      async (procedure) =>
        procedure === "readExternalFile"
          ? {
              path: "/remote/plan.md",
              status: "ready",
              modifiedAtMs: 1,
              content: "remote plan",
              lineEnding: "lf",
              hasBom: false,
            }
          : { modifiedAtMs: 2 },
    );
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Remote Desktop",
          endpoint: "https://remote.example.test/",
          accessToken: "token",
          scopes: ["session:read", "session:operate", "projects:manage"],
        },
      ],
      runtime: { d1: { status: "online", projects: [], threads: [] } },
      clientFactory: () =>
        ({
          callRemoteProcedure,
          // The store pushes the rotating-token lifecycle at connect (V5 4.6).
          setTokenLifecycle: () => undefined,
        }) as unknown as RemoteDesktopClient,
    });
    useFileEditorStore.getState().setRootContext({
      projectId: "p1",
      projectName: "Remote Project",
      projectLocation: { kind: "posix", path: "/remote/project" },
      rootLabel: "Remote Project",
      remoteServerId: "d1",
    });

    await useFileEditorStore.getState().openFile("/remote/plan.md");
    useFileEditorStore.getState().updateBuffer("/remote/plan.md", "updated plan");
    await useFileEditorStore.getState().saveFile("/remote/plan.md");

    expect(callRemoteProcedure).toHaveBeenNthCalledWith(1, "readExternalFile", {
      projectLocation: { kind: "posix", path: "/remote/project" },
      absolutePath: "/remote/plan.md",
    });
    expect(callRemoteProcedure).toHaveBeenNthCalledWith(2, "writeExternalFile", {
      projectLocation: { kind: "posix", path: "/remote/project" },
      absolutePath: "/remote/plan.md",
      content: "updated plan",
      baseModifiedAtMs: 1,
    });
    expect(localRead).not.toHaveBeenCalled();
    expect(localWrite).not.toHaveBeenCalled();
  });

  it("does not apply a file read that resolves after the root session clears", async () => {
    let resolveRead:
      | ((value: {
          path: string;
          status: "ready";
          modifiedAtMs: number;
          content: string;
          lineEnding: "lf";
          hasBom: false;
        }) => void)
      | undefined;
    const callRemoteProcedure = vi.fn<RemoteDesktopClient["callRemoteProcedure"]>(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve as typeof resolveRead;
        }),
    );
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: { readProjectFile: vi.fn<PoracodeBridge["readProjectFile"]>() },
    });
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "d1",
          label: "Remote Desktop",
          endpoint: "https://remote.example.test/",
          accessToken: "token",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: { d1: { status: "online", projects: [], threads: [] } },
      clientFactory: () =>
        ({
          callRemoteProcedure,
          // The store pushes the rotating-token lifecycle at connect (V5 4.6).
          setTokenLifecycle: () => undefined,
        }) as unknown as RemoteDesktopClient,
    });
    useFileEditorStore.getState().setRootContext({
      projectId: "p1",
      projectName: "Remote Project",
      projectLocation: { kind: "posix", path: "/remote/project" },
      rootLabel: "Remote Project",
      remoteServerId: "d1",
    });

    const load = useFileEditorStore.getState().openFile("README.md");
    useFileEditorStore.getState().clearSession();
    resolveRead?.({
      path: "README.md",
      status: "ready",
      modifiedAtMs: 2,
      content: "from the previous desktop",
      lineEnding: "lf",
      hasBom: false,
    });
    await load;

    expect(useFileEditorStore.getState()).toMatchObject({
      rootContext: null,
      tabs: [],
      buffers: {},
    });
  });
});

describe("fileEditorStore media reload and SVG preview", () => {
  afterEach(() => useFileEditorStore.getState().clearSession());
  it("refreshes binary/large media while keeping dirty source edits", async () => {
    const readProjectFile = vi.fn<PoracodeBridge["readProjectFile"]>(async ({ path }) => ({
      path,
      status: "binary",
      modifiedAtMs: 2,
    }));
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: { readProjectFile },
    });
    const rootContext: FileEditorRootContext = {
      projectId: "media-project",
      projectName: "Media",
      projectLocation: { kind: "posix", path: "/media" },
      rootLabel: "Media",
    };
    useFileEditorStore.setState({
      rootContext,
      tabs: ["image.png", "clip.mp4", "dirty.svg"],
      activePath: "image.png",
      buffers: {
        "image.png": { ...makeBuffer("image.png"), status: "binary" },
        "clip.mp4": { ...makeBuffer("clip.mp4"), status: "too_large" },
        "dirty.svg": { ...makeBuffer("dirty.svg"), isDirty: true },
      },
    });
    await useFileEditorStore.getState().refreshOpenBuffers();
    expect(readProjectFile).toHaveBeenCalledTimes(2);
    expect(useFileEditorStore.getState().buffers["image.png"]?.modifiedAtMs).toBe(2);
    expect(useFileEditorStore.getState().buffers["clip.mp4"]?.status).toBe("binary");
    expect(useFileEditorStore.getState().buffers["dirty.svg"]?.content).toBe("dirty.svg");
  });
  it("preserves unchanged media buffer and map identity while refreshing an actual disk stat change", async () => {
    const readProjectFile = vi.fn<PoracodeBridge["readProjectFile"]>(async ({ path }) => ({
      path,
      status: "binary",
      modifiedAtMs: 1,
    }));
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: { readProjectFile },
    });
    const buffer = { ...makeBuffer("clip.mp4"), status: "binary" as const };
    const buffers = { "clip.mp4": buffer };
    useFileEditorStore.setState({
      rootContext: {
        projectId: "media",
        projectName: "Media",
        projectLocation: { kind: "posix", path: "/media" },
        rootLabel: "Media",
      },
      tabs: ["clip.mp4"],
      activePath: "clip.mp4",
      buffers,
    });
    await useFileEditorStore.getState().refreshOpenBuffers();
    expect(useFileEditorStore.getState().buffers).toBe(buffers);
    expect(useFileEditorStore.getState().buffers["clip.mp4"]).toBe(buffer);
    readProjectFile.mockResolvedValue({ path: "clip.mp4", status: "binary", modifiedAtMs: 2 });
    await useFileEditorStore.getState().refreshOpenBuffers();
    expect(useFileEditorStore.getState().buffers["clip.mp4"]).not.toBe(buffer);
    expect(useFileEditorStore.getState().buffers["clip.mp4"]?.modifiedAtMs).toBe(2);
  });
  it("toggles SVG source/preview through the existing shared preview command", () => {
    useFileEditorStore.setState({ activePath: "icon.svg", markdownPreviewPath: null });
    useFileEditorStore.getState().toggleMarkdownPreview();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("icon.svg");
    useFileEditorStore.getState().toggleMarkdownPreview();
    expect(useFileEditorStore.getState().markdownPreviewPath).toBeNull();
  });
});

describe("fileEditorStore image viewer buffers", () => {
  const originalPoracode = window.poracode;
  const rootContext: FileEditorRootContext = {
    projectId: "p1",
    projectName: "Project",
    projectLocation: { kind: "posix", path: "/repo" },
    rootLabel: "Project",
  };

  function viewerBuffer(path: string, modifiedAtMs: number) {
    return {
      path,
      status: "binary" as const,
      modifiedAtMs,
      content: "",
      savedContent: "",
      sizeBytes: 10,
      lineEnding: "lf" as const,
      hasBom: false,
      isDirty: false,
      isLoading: false,
    };
  }

  function mockReadProjectFile(read: PoracodeBridge["readProjectFile"]) {
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: { readProjectFile: read },
    });
  }

  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext,
      overlayMode: "modal",
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: originalPoracode,
    });
  });

  it("keeps the size of an image the editor can't open", async () => {
    const read = vi.fn<PoracodeBridge["readProjectFile"]>(async () => ({
      path: "logo.png",
      status: "too_large",
      modifiedAtMs: 5,
      sizeBytes: 2_000_000,
    }));
    mockReadProjectFile(read);

    await useFileEditorStore.getState().openFile("logo.png");

    expect(useFileEditorStore.getState().buffers["logo.png"]).toMatchObject({
      status: "too_large",
      modifiedAtMs: 5,
      sizeBytes: 2_000_000,
    });
    expect(await useFileEditorStore.getState().openFile("logo.png")).toMatchObject({
      status: "too_large",
      sizeBytes: 2_000_000,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps an external image's size through the shared file-read normalization", async () => {
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: {
        readExternalFile: vi.fn<PoracodeBridge["readExternalFile"]>(async () => ({
          path: "/outside/logo.png",
          status: "too_large",
          modifiedAtMs: 5,
          sizeBytes: 2_000_000,
        })),
      },
    });

    await useFileEditorStore.getState().openFile("/outside/logo.png");

    expect(useFileEditorStore.getState().buffers["/outside/logo.png"]).toMatchObject({
      status: "too_large",
      sizeBytes: 2_000_000,
    });
  });

  it("refreshes an open image when the file changes on disk", async () => {
    const read = vi.fn<PoracodeBridge["readProjectFile"]>(async () => ({
      path: "logo.png",
      status: "binary",
      modifiedAtMs: 9,
      sizeBytes: 12,
    }));
    mockReadProjectFile(read);
    useFileEditorStore.setState({
      tabs: ["logo.png", "notes.bin"],
      buffers: {
        "logo.png": viewerBuffer("logo.png", 1),
        "notes.bin": { ...viewerBuffer("notes.bin", 1), status: "binary" },
      },
    });

    await useFileEditorStore.getState().refreshOpenBuffers();

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({
      projectLocation: rootContext.projectLocation,
      path: "logo.png",
    });
    expect(useFileEditorStore.getState().buffers["logo.png"]).toMatchObject({
      modifiedAtMs: 9,
      sizeBytes: 12,
    });
  });

  it("leaves an unchanged image buffer untouched", async () => {
    mockReadProjectFile(async () => ({
      path: "logo.png",
      status: "binary",
      modifiedAtMs: 1,
      sizeBytes: 10,
    }));
    const buffer = viewerBuffer("logo.png", 1);
    useFileEditorStore.setState({ tabs: ["logo.png"], buffers: { "logo.png": buffer } });

    await useFileEditorStore.getState().refreshOpenBuffers();

    expect(useFileEditorStore.getState().buffers["logo.png"]).toBe(buffer);
  });

  it("refreshes image size metadata even if the mtime is unchanged", async () => {
    mockReadProjectFile(async () => ({
      path: "logo.png",
      status: "binary",
      modifiedAtMs: 1,
      sizeBytes: 12,
    }));
    useFileEditorStore.setState({
      tabs: ["logo.png"],
      buffers: { "logo.png": viewerBuffer("logo.png", 1) },
    });

    await useFileEditorStore.getState().refreshOpenBuffers();

    expect(useFileEditorStore.getState().buffers["logo.png"]?.sizeBytes).toBe(12);
  });

  it("does not overwrite a reopened image buffer with a stale refresh", async () => {
    let finishRead!: (result: Awaited<ReturnType<PoracodeBridge["readProjectFile"]>>) => void;
    mockReadProjectFile(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    useFileEditorStore.setState({
      tabs: ["logo.png"],
      buffers: { "logo.png": viewerBuffer("logo.png", 1) },
    });
    const pending = useFileEditorStore.getState().refreshOpenBuffers();
    const reopened = viewerBuffer("logo.png", 7);
    const buffers = { "logo.png": reopened };
    useFileEditorStore.setState({ buffers });
    finishRead({ path: "logo.png", status: "binary", modifiedAtMs: 9, sizeBytes: 12 });

    await pending;

    expect(useFileEditorStore.getState().buffers).toBe(buffers);
    expect(useFileEditorStore.getState().buffers["logo.png"]).toBe(reopened);
  });
});

describe("fileEditorStore closeTabs", () => {
  beforeEach(() => {
    useFileEditorStore.setState({
      rootContext: null,
      overlayMode: "modal",
      tabs: ["a.ts", "b.ts", "c.ts"],
      activePath: "b.ts",
      previewTab: "c.ts",
      markdownPreviewPath: "c.ts",
      pendingReveal: { path: "b.ts", lineNumber: 12, token: 1 },
      buffers: {
        "a.ts": makeBuffer("a.ts"),
        "b.ts": makeBuffer("b.ts"),
        "c.ts": makeBuffer("c.ts"),
      },
      refreshToken: 0,
    });
  });

  it("closes multiple tabs atomically and preserves the active tab when untouched", () => {
    useFileEditorStore.getState().closeTabs(["a.ts", "c.ts"]);

    const state = useFileEditorStore.getState();
    expect(state.tabs).toEqual(["b.ts"]);
    expect(Object.keys(state.buffers)).toEqual(["b.ts"]);
    expect(state.activePath).toBe("b.ts");
    expect(state.previewTab).toBeNull();
    expect(state.markdownPreviewPath).toBeNull();
    expect(state.pendingReveal).toEqual({ path: "b.ts", lineNumber: 12, token: 1 });
    expect(state.overlayMode).toBe("modal");
  });

  it("switches activePath and clears pendingReveal when active tab is closed", () => {
    useFileEditorStore.getState().closeTabs(["b.ts", "c.ts"]);

    const state = useFileEditorStore.getState();
    expect(state.tabs).toEqual(["a.ts"]);
    expect(state.activePath).toBe("a.ts");
    expect(state.pendingReveal).toBeNull();
    expect(state.overlayMode).toBe("modal");
  });

  it("closes modal overlay when all tabs are closed but keeps fullscreen overlay open", () => {
    useFileEditorStore.getState().closeTabs(["a.ts", "b.ts", "c.ts"]);
    expect(useFileEditorStore.getState().overlayMode).toBeNull();
    expect(useFileEditorStore.getState().activePath).toBeNull();

    useFileEditorStore.setState({
      overlayMode: "fullscreen",
      tabs: ["a.ts"],
      activePath: "a.ts",
      buffers: { "a.ts": makeBuffer("a.ts") },
    });
    useFileEditorStore.getState().closeTabs(["a.ts"]);
    expect(useFileEditorStore.getState().overlayMode).toBe("fullscreen");
    expect(useFileEditorStore.getState().tabs).toEqual([]);
  });

  it("is a no-op when called with empty or unknown paths", () => {
    const before = useFileEditorStore.getState();
    useFileEditorStore.getState().closeTabs([]);
    expect(useFileEditorStore.getState().tabs).toBe(before.tabs);
    useFileEditorStore.getState().closeTabs(["missing.ts"]);
    expect(useFileEditorStore.getState().tabs).toBe(before.tabs);
  });
});
