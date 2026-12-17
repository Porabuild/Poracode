import "fake-indexeddb/auto";
import { composerDraftStorage } from "./composerDraftStorage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readRawBrowserMetadataRecordForTest } from "./browserMetadataCacheRecords";
import { HOME_PROJECT_ID, HOME_PROJECT_NAME } from "@/shared/homeScope";
import { findPaneSlotId, normalizePaneSlots, type PaneLayout } from "@/shared/paneLayout";
import {
  readStoredSizes,
  splitStorageKey,
  writeStoredSizes,
} from "@/renderer/components/layout/paneSizeStorage";
import { useAppStore, type AppStoreState } from "./appStore";
import type { SessionConfigOptions } from "@/shared/contracts/sessionConfigOptions";
import { MAX_KEEP_ALIVE_PANES } from "./slices/paneCacheSlice";
import { selectHiddenHostedAgentTerminalIds } from "@/renderer/components/terminal/hostedAgentTerminalIds";
import { usePanelStore } from "./panelStore";
import { initializeAdaptiveLayout, resetAdaptiveLayoutForTest } from "@/renderer/adaptiveLayout";
import { installBrowserClientRuntime, resetClientRuntimeForTest } from "@/renderer/clientRuntime";
import type { PoracodeBridge } from "@/shared/ipc";
import { useThreadFollowUpQueueStore } from "./threadFollowUpQueueStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
} from "./threadBackgroundTasksDockStore";
import { setOwnWindowThreadIds } from "./auxiliaryThreadWindows";

const volatileInventory: SessionConfigOptions = [
  {
    id: "reasoning",
    type: "select",
    role: "effort",
    currentValue: "high",
    values: [{ value: "high" }, { value: "low" }],
    groups: [],
  },
];

describe("appStore runtime config sync", () => {
  beforeEach(() => {
    vi.useRealTimers();
    resetClientRuntimeForTest();
    localStorage.clear();
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      pendingLaunchUserMessageItemIds: {},
      provisioningWorktreeThreadIds: {},
      connectingThreadIds: {},
      view: { kind: "home" },
      keepAlivePaneIds: [],
    }));
    usePanelStore.getState().setGitHubActionsContext(null);
    useThreadFollowUpQueueStore.getState().reset();
  });

  it("repairs v5 active and saved group slot collisions during hydration", () => {
    const paneLayout: PaneLayout = {
      kind: "split",
      axis: "vertical",
      children: [
        { kind: "leaf", paneId: "b", slotId: "a" },
        { kind: "leaf", paneId: "a" },
        { kind: "leaf", paneId: "c" },
      ],
    };
    const persisted = {
      view: { kind: "thread", panes: ["b", "a", "c"], paneLayout },
      groupLayouts: { group: { panes: ["b", "a", "c"], paneLayout } },
    };
    const merge = useAppStore.persist.getOptions().merge!;
    const merged = merge(persisted, { ...useAppStore.getState(), groupLayouts: {} });
    expect(merged.view.kind).toBe("thread");
    if (merged.view.kind !== "thread") throw new Error("Expected restored panes");
    expect(merged.view.paneLayout).toMatchObject({
      children: [{ paneId: "b", slotId: "a" }, { paneId: "a", slotId: "a:1" }, { paneId: "c" }],
    });
    expect(merged.groupLayouts.group?.paneLayout).toEqual(merged.view.paneLayout);
    expect(merge(persisted, merged).view).toEqual(merged.view);
    expect(paneLayout.children[1]).toEqual({ kind: "leaf", paneId: "a" });
    expect(useAppStore.persist.getOptions().version).toBe(5);
  });

  it("commits app metadata to the async cache when only a draft changes", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    // Hydration replaces persisted row arrays asynchronously; let it settle so
    // the revision assertions below only see writes caused by this test.
    if (!useAppStore.persist.hasHydrated()) {
      await new Promise<void>((resolve) => useAppStore.persist.onFinishHydration(() => resolve()));
    }
    const project = useAppStore
      .getState()
      .addProject({ kind: "posix", path: "/draft-write-probe" });
    const projectsOf = (record: Awaited<ReturnType<typeof readRawBrowserMetadataRecordForTest>>) =>
      (record?.value as { state?: { projects?: Array<{ id: string; name: string }> } } | undefined)
        ?.state?.projects;
    const waitForSnapshot = async (
      predicate: (
        record: NonNullable<Awaited<ReturnType<typeof readRawBrowserMetadataRecordForTest>>>,
      ) => boolean,
    ) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const record = await readRawBrowserMetadataRecordForTest("poracode-app-v2");
        if (record && predicate(record)) return record;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("timed out waiting for the app snapshot commit");
    };

    // The project reaches the IndexedDB cache and its revision settles.
    let previousRevision: number | undefined;
    const initial = await waitForSnapshot((record) => {
      const settled = record.revision === previousRevision;
      previousRevision = record.revision;
      return (
        settled && projectsOf(record)?.some((candidate) => candidate.id === project.id) === true
      );
    });

    const writes = vi.spyOn(Storage.prototype, "setItem");
    try {
      for (const text of ["a", "ab", "abc"]) {
        useAppStore.getState().saveDraftContent(project.id, {
          segments: [{ kind: "text", content: text }],
          attachments: [],
        });
      }
      await composerDraftStorage()?.flushRequired();
      expect(writes.mock.calls.filter(([name]) => name === "poracode-app-v2")).toHaveLength(0);
      expect(
        writes.mock.calls.filter(([name]) => name.startsWith("poracode-composer-draft-v2:")),
      ).toHaveLength(1);
      // Draft-only changes never re-commit the full app metadata.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect((await readRawBrowserMetadataRecordForTest("poracode-app-v2"))?.revision).toBe(
        initial.revision,
      );

      useAppStore.getState().renameProject(project.id, "Renamed");
      const renamed = await waitForSnapshot(
        (record) =>
          record.revision === initial.revision + 1 &&
          projectsOf(record)?.some(
            (candidate) => candidate.id === project.id && candidate.name === "Renamed",
          ) === true,
      );
      expect(renamed.value).toMatchObject({
        state: { projects: expect.arrayContaining([expect.objectContaining({ id: project.id })]) },
      });
      // The app snapshot never goes through the synchronous localStorage path.
      expect(writes.mock.calls.filter(([name]) => name === "poracode-app-v2")).toHaveLength(0);
    } finally {
      writes.mockRestore();
      useAppStore.getState().clearDraftContent(project.id);
    }
  });

  it.each(["thread", "project"] as const)("removes durable drafts when deleting a %s", (kind) => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/draft-fixture" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "test-model" },
      prompt: "fixture",
    });
    const draft = { segments: [{ kind: "text" as const, content: "unsent" }], attachments: [] };
    useAppStore.getState().saveDraftContent(project.id, draft);
    useAppStore.getState().saveThreadDraftContent(thread.id, draft);
    composerDraftStorage()?.flush();
    // Include a newer checkpoint still awaiting its timer.
    useAppStore.getState().saveThreadDraftContent(thread.id, draft);
    if (kind === "project") useAppStore.getState().deleteProject(project.id);
    else useAppStore.getState().deleteThread(thread.id);
    composerDraftStorage()?.flush();
    expect(composerDraftStorage()?.load("thread")[thread.id]).toBeUndefined();
    expect(composerDraftStorage()?.load("project")[project.id]).toEqual(
      kind === "project" ? undefined : draft,
    );
    useAppStore.getState().clearDraftContent(project.id);
  });

  it("keeps a newer reconnect marker when an older launch finishes", () => {
    const firstToken = useAppStore.getState().beginThreadConnecting("thread-1");
    const secondToken = useAppStore.getState().beginThreadConnecting("thread-1");

    useAppStore.getState().finishThreadConnecting("thread-1", firstToken);

    expect(useAppStore.getState().connectingThreadIds["thread-1"]).toBe(secondToken);

    useAppStore.getState().finishThreadConnecting("thread-1", secondToken);

    expect(useAppStore.getState().connectingThreadIds["thread-1"]).toBeUndefined();
  });

  it("keeps prompt anchors and scroll requests transient and across thread reopen until cleared", () => {
    useAppStore.getState().requestChatScrollToPrompt("first");
    useAppStore.setState({ chatPromptAnchorIds: { first: "prompt-1", second: "prompt-2" } });
    const partialize = useAppStore.persist.getOptions().partialize!;
    expect(partialize(useAppStore.getState())).not.toHaveProperty("chatPromptAnchorIds");
    expect(partialize(useAppStore.getState())).not.toHaveProperty("chatScrollToPromptRequests");

    useAppStore.getState().requestChatScrollToBottom("first");
    expect(useAppStore.getState().chatPromptAnchorIds).toEqual({
      first: "prompt-1",
      second: "prompt-2",
    });
    expect(useAppStore.getState().chatScrollToPromptRequests.first).toBeUndefined();

    useAppStore.getState().applyRuntimeEvent("first", {
      type: "item.started",
      threadId: "first",
      itemId: "prompt-1",
      itemType: "user_message",
    });
    useAppStore.getState().applyRuntimeEvent("first", {
      type: "item.started",
      threadId: "first",
      itemId: "other-item",
      itemType: "assistant_message",
    });
    useAppStore.getState().removeThreadRuntimeItem("first", "other-item");
    expect(useAppStore.getState().chatPromptAnchorIds.first).toBe("prompt-1");

    useAppStore.getState().removeThreadRuntimeItem("first", "prompt-1");
    expect(useAppStore.getState().chatPromptAnchorIds).toEqual({ second: "prompt-2" });
  });

  it("reuses an existing project when the same location is added again", () => {
    const first = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo\\" });
    const second = useAppStore
      .getState()
      .addProject({ kind: "windows", path: "c:/REPO" }, "Renamed");

    expect(second.id).toBe(first.id);
    expect(useAppStore.getState().projects).toHaveLength(1);
    expect(second.name).toBe("Renamed");
  });

  it("updates only the label and workspace when reusing a project", () => {
    const first = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    useAppStore.getState().updateProjectScripts(first.id, {
      setupScript: "pnpm install",
      actions: [{ id: "test", name: "Test", command: "pnpm test" }],
    });

    const second = useAppStore
      .getState()
      .addProject({ kind: "windows", path: "c:/REPO/" }, "Renamed", "workspace-2");

    expect(second).toMatchObject({ id: first.id, name: "Renamed", workspaceId: "workspace-2" });
    expect(second.scripts).toEqual({
      setupScript: "pnpm install",
      actions: [{ id: "test", name: "Test", command: "pnpm test" }],
    });
  });

  it("repairs persisted duplicate projects and rehomes their threads", () => {
    const first = {
      ...useAppStore.getState().addProject({ kind: "posix", path: "/repo" }),
      createdAt: "2024-01-01T00:00:00.000Z",
      scripts: {
        setupScript: "custom setup",
        actions: [{ id: "test", name: "Test", command: "test" }],
      },
    };
    const duplicate = {
      ...first,
      id: "duplicate",
      name: "Duplicate",
      createdAt: "2026-01-01T00:00:00.000Z",
      scripts: { setupScript: "auto-detected setup", actions: [] },
    };
    const thread = useAppStore.getState().createThread({
      projectId: first.id,
      agentKind: "codex",
      config: { model: "auto" },
      prompt: "hello",
    });
    useAppStore.setState({ view: { kind: "home" } });
    const merge = useAppStore.persist.getOptions().merge!;
    const hydrated = merge(
      {
        projects: [duplicate, first],
        threads: [{ ...thread, projectId: duplicate.id }],
        view: { kind: "draft", projectId: duplicate.id },
      },
      useAppStore.getState(),
    ) as AppStoreState;

    expect(hydrated.projects.map((project) => project.id)).toEqual([first.id]);
    expect(hydrated.projects[0]?.scripts).toEqual(first.scripts);
    expect(hydrated.threads[0]?.projectId).toBe(first.id);
    expect(hydrated.view).toEqual({ kind: "draft", projectId: first.id });
  });

  it("applies resolved runtime config onto the stored thread", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: {
        model: "gpt-5.4",
        effort: "low",
      },
      prompt: "hello",
    });

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      config: {
        model: "gpt-5.4",
        effort: "high",
      },
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]?.config.effort).toBe("high");
  });

  it("tags an existing thread with worktree metadata (set-worktree command path)", () => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "sonnet" },
      prompt: "hi",
    });
    expect(useAppStore.getState().threads[0]?.worktreePath).toBeUndefined();

    useAppStore.getState().setThreadWorktree(thread.id, "/repo/wt", "feature/x");

    const updated = useAppStore.getState().threads.find((t) => t.id === thread.id);
    expect(updated?.worktreePath).toBe("/repo/wt");
    expect(updated?.worktreeBranch).toBe("feature/x");
  });

  it("desktop persisted state is preferences-only (no catalog rows at all)", () => {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
      worktreeBranch: "poracode/feature",
      worktreeProvisioning: true,
    });
    useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "compare it",
      worktreeBranch: "poracode/experiment-feature",
      groupId: "experiment-1",
      focus: false,
    });
    const partialize = useAppStore.persist.getOptions().partialize!;

    const unresolved = partialize(useAppStore.getState()) as {
      view: AppStoreState["view"];
      threads?: unknown;
      projects?: unknown;
    };
    // The catalog is host-owned: no row ever reaches desktop persistence.
    expect(unresolved.threads).toBeUndefined();
    expect(unresolved.projects).toBeUndefined();
    // A view that points at the unresolved provisioning row is not restorable
    // after restart, so the preference falls back to home.
    expect(unresolved.view).toEqual({ kind: "home" });

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "error",
      attention: "error",
      canResumeWithConfig: false,
    });
    const failed = partialize(useAppStore.getState()) as { threads?: unknown };
    expect(failed.threads).toBeUndefined();

    useAppStore
      .getState()
      .setThreadWorktree(thread.id, "C:\\worktrees\\feature", "poracode/feature");
    const resolved = partialize(useAppStore.getState()) as {
      view: AppStoreState["view"];
      threads?: unknown;
    };
    expect(resolved.threads).toBeUndefined();
    expect(useAppStore.getState().provisioningWorktreeThreadIds[thread.id]).toBeUndefined();
    expect(resolved.view).toMatchObject({ kind: "thread", panes: [thread.id] });
    expect(useAppStore.persist.getOptions().version).toBe(5);
  });

  it("desktop persisted state carries no threads regardless of archive/projection", () => {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const local = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "local",
    });
    useAppStore.setState({
      threads: [
        { ...local, archived: true, archivedAt: local.updatedAt },
        {
          ...local,
          id: "remote:d1:thread:archived",
          remoteServerId: "d1",
          remoteId: "archived",
          archived: true,
          archivedAt: local.updatedAt,
        },
      ],
    });

    const partialize = useAppStore.persist.getOptions().partialize!;
    const persisted = partialize(useAppStore.getState()) as { threads?: unknown };

    expect(persisted.threads).toBeUndefined();
  });

  it("migrates legacy archived threads to store version 5", async () => {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "legacy",
    });
    const migrate = useAppStore.persist.getOptions().migrate!;

    const migrated = (await migrate({ threads: [{ ...thread, archived: true }] }, 4)) as Pick<
      AppStoreState,
      "threads"
    >;

    expect(migrated.threads[0]?.archivedAt).toBe(thread.updatedAt);
  });

  it("persists remote rows and the open transcript route in the browser runtime", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    const partialize = useAppStore.persist.getOptions().partialize!;
    useAppStore.setState({
      projects: [
        {
          id: "remote-project",
          remoteId: "project-1",
          remoteServerId: "desktop-1",
          name: "Remote",
          location: { kind: "posix", path: "/remote" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      threads: [
        {
          id: "remote-thread",
          remoteId: "thread-1",
          remoteServerId: "desktop-1",
          projectId: "remote-project",
          title: "Cached thread",
          agentKind: "codex",
          config: { model: "gpt-5.4" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          archived: false,
          done: false,
          starred: false,
          presentationMode: "gui",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      view: { kind: "thread", panes: ["remote-thread"] },
    });

    const persisted = partialize(useAppStore.getState()) as Pick<
      AppStoreState,
      "projects" | "threads" | "view"
    >;
    expect(persisted.projects).toHaveLength(1);
    expect(persisted.threads).toHaveLength(1);
    expect(persisted.view).toEqual({ kind: "thread", panes: ["remote-thread"] });
  });

  it("persists browser rows without the volatile session-config inventory", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    const partialize = useAppStore.persist.getOptions().partialize!;
    useAppStore.setState({
      projects: [
        {
          id: "remote-project",
          remoteId: "project-1",
          remoteServerId: "desktop-1",
          name: "Remote",
          location: { kind: "posix", path: "/remote" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      threads: [
        {
          id: "remote-thread",
          remoteId: "thread-1",
          remoteServerId: "desktop-1",
          projectId: "remote-project",
          title: "Cached thread",
          agentKind: "codex",
          config: { model: "gpt-5.4" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          archived: false,
          done: false,
          starred: false,
          presentationMode: "gui",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          sessionConfigOptions: volatileInventory,
        },
      ],
      view: { kind: "thread", panes: ["remote-thread"] },
    });

    const persisted = partialize(useAppStore.getState()) as Pick<AppStoreState, "threads">;
    const row = persisted.threads![0]!;
    // The live session inventory never reaches durable browser storage.
    expect("sessionConfigOptions" in row).toBe(false);
    // Everything the user owns survives the strip.
    expect(row).toMatchObject({
      id: "remote-thread",
      remoteId: "thread-1",
      remoteServerId: "desktop-1",
      config: { model: "gpt-5.4" },
      title: "Cached thread",
    });
    // The strip clones; the live store row keeps its event-delivered inventory.
    expect(useAppStore.getState().threads[0]?.sessionConfigOptions).toEqual(volatileInventory);
  });

  it("rehydrates a same-version persisted row without stale session-config inventory", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    const merge = useAppStore.persist.getOptions().merge!;
    const persisted = {
      projects: [
        {
          id: "remote-project",
          remoteId: "project-1",
          remoteServerId: "desktop-1",
          name: "Remote",
          location: { kind: "posix", path: "/remote" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      threads: [
        {
          id: "remote-thread",
          remoteId: "thread-1",
          remoteServerId: "desktop-1",
          projectId: "remote-project",
          title: "Cached thread",
          agentKind: "codex",
          config: { model: "gpt-5.4" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          archived: false,
          done: false,
          starred: false,
          presentationMode: "gui",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          sessionConfigOptions: volatileInventory,
        },
      ],
      view: { kind: "thread", panes: ["remote-thread"] },
      groupLayouts: {},
    };

    const hydrated = merge(persisted, useAppStore.getState()) as AppStoreState;
    const row = hydrated.threads[0]!;
    expect("sessionConfigOptions" in row).toBe(false);
    expect(row).toMatchObject({
      id: "remote-thread",
      config: { model: "gpt-5.4" },
      title: "Cached thread",
      status: "inactive",
    });
  });

  it("keeps live rows' session-config inventory when persisted rows carry none", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    const merge = useAppStore.persist.getOptions().merge!;
    const liveThread: AppStoreState["threads"][number] = {
      id: "remote-thread",
      remoteId: "thread-1",
      remoteServerId: "desktop-1",
      projectId: "remote-project",
      title: "Cached thread",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "gui",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sessionConfigOptions: volatileInventory,
    };
    useAppStore.setState({ threads: [liveThread] });
    // A catalog-bearing persisted value without a threads array must not strip
    // the store rows it falls back to.
    const persisted = {
      projects: [
        {
          id: "remote-project",
          remoteId: "project-1",
          remoteServerId: "desktop-1",
          name: "Remote",
          location: { kind: "posix", path: "/remote" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      view: { kind: "thread", panes: ["remote-thread"] },
      groupLayouts: {},
    };

    const hydrated = merge(persisted, useAppStore.getState()) as AppStoreState;

    expect(hydrated.threads[0]?.sessionConfigOptions).toEqual(volatileInventory);
    // The live object itself was never mutated by the hydrate.
    expect(useAppStore.getState().threads[0]?.sessionConfigOptions).toEqual(volatileInventory);
  });

  it("clears provisional worktree launch state when deleting its project", () => {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
      worktreeProvisioning: true,
    });
    useAppStore.setState({
      pendingLaunchUserMessageItemIds: { [thread.id]: "user-message" },
    });
    useThreadFollowUpQueueStore.getState().setQueue(thread.id, {
      paused: true,
      items: [{ id: "queued", prompt: "Unsent", stagedAt: 1 }],
    });

    useAppStore.getState().deleteProject(project.id);

    expect(useAppStore.getState().provisioningWorktreeThreadIds[thread.id]).toBeUndefined();
    expect(useAppStore.getState().pendingLaunchUserMessageItemIds[thread.id]).toBeUndefined();
    expect(useThreadFollowUpQueueStore.getState().byThread[thread.id]?.queue).toBeNull();
  });

  it("rehydrates the previous v4 shape without provisional launch maps", () => {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
    });
    const merge = useAppStore.persist.getOptions().merge!;
    const previousV4State = {
      projects: [project],
      threads: [thread],
      view: { kind: "thread", panes: [thread.id] },
      groupLayouts: {},
    };

    const hydrated = merge(previousV4State, useAppStore.getState()) as AppStoreState;

    expect(hydrated.projects).toEqual([project]);
    expect(hydrated.threads).toEqual([
      expect.objectContaining({ ...thread, status: "inactive", doneAt: undefined }),
    ]);
    expect(hydrated.view).toEqual({ kind: "thread", panes: [thread.id] });
    expect(hydrated.pendingLaunchUserMessageItemIds).toEqual({});
    expect(hydrated.provisioningWorktreeThreadIds).toEqual({});
  });

  it("bumps the draft visit on every open so per-visit content re-rolls", () => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
    const before = useAppStore.getState().draftVisit;

    useAppStore.getState().openDraft(project.id);
    expect(useAppStore.getState().draftVisit).toBe(before + 1);
    useAppStore.getState().openDraft(project.id);
    expect(useAppStore.getState().draftVisit).toBe(before + 2);
  });

  it("moves the open draft within its visit and starts one from other views", () => {
    const first = useAppStore.getState().addProject({ kind: "posix", path: "/repo-a" });
    const second = useAppStore.getState().addProject({ kind: "posix", path: "/repo-b" });
    useAppStore.getState().openDraft(first.id);
    const visit = useAppStore.getState().draftVisit;

    useAppStore.getState().moveDraft(second.id);
    expect(useAppStore.getState().view).toEqual({ kind: "draft", projectId: second.id });
    expect(useAppStore.getState().draftVisit).toBe(visit);

    useAppStore.getState().openHome();
    useAppStore.getState().moveDraft(first.id);
    expect(useAppStore.getState().view).toEqual({ kind: "draft", projectId: first.id });
    expect(useAppStore.getState().draftVisit).toBe(visit + 1);
  });

  it("tracks the last open draft across navigation and clears it on launch or delete", () => {
    const first = useAppStore.getState().addProject({ kind: "posix", path: "/repo-a" });
    const second = useAppStore.getState().addProject({ kind: "posix", path: "/repo-b" });

    useAppStore.getState().openDraft(first.id);
    expect(useAppStore.getState().lastDraftProjectId).toBe(first.id);

    useAppStore.getState().moveDraft(second.id);
    expect(useAppStore.getState().lastDraftProjectId).toBe(second.id);

    useAppStore.getState().openHome();
    expect(useAppStore.getState().lastDraftProjectId).toBe(second.id);

    useAppStore.getState().createThread({
      projectId: second.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "launch second",
    });
    expect(useAppStore.getState().lastDraftProjectId).toBeNull();

    useAppStore.getState().openDraftSideBySide(first.id);
    expect(useAppStore.getState().lastDraftProjectId).toBe(first.id);
    const firstView = useAppStore.getState().view;
    const firstDraftPaneId = firstView.kind === "thread" ? firstView.panes[1]! : "";

    useAppStore.getState().replacePaneId(firstDraftPaneId, `draft:${second.id}`);
    expect(useAppStore.getState().lastDraftProjectId).toBe(second.id);

    useAppStore.getState().closePane(`draft:${second.id}`);
    expect(useAppStore.getState().lastDraftProjectId).toBeNull();

    useAppStore.getState().openDraft(first.id);
    useAppStore.getState().setProjectDisabled(first.id, true);
    expect(useAppStore.getState().lastDraftProjectId).toBeNull();

    useAppStore.getState().setProjectDisabled(first.id, false);
    useAppStore.getState().openDraft(first.id);
    useAppStore.getState().deleteProject(first.id);
    expect(useAppStore.getState().lastDraftProjectId).toBeNull();

    const partialize = useAppStore.persist.getOptions().partialize!;
    useAppStore.setState({
      projects: [
        {
          id: "remote-p",
          remoteId: "rp",
          remoteServerId: "d1",
          name: "Remote",
          location: { kind: "posix", path: "/remote" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      view: { kind: "home" },
      lastDraftProjectId: "remote-p",
    });
    expect(
      (partialize(useAppStore.getState()) as { lastDraftProjectId?: string | null })
        .lastDraftProjectId,
    ).toBeNull();
  });

  it("rehydrates pre-existing v5 state without lastDraftProjectId and remaps duplicate draft targets", () => {
    const merge = useAppStore.persist.getOptions().merge!;
    const canonical = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
    const duplicate = {
      ...canonical,
      id: "duplicate-repo",
      createdAt: "2099-01-01T00:00:00.000Z",
    };

    const fromThread = merge(
      {
        projects: [canonical],
        threads: [],
        view: { kind: "home" },
        groupLayouts: {},
      },
      { ...useAppStore.getState(), view: { kind: "home" }, lastDraftProjectId: null },
    ) as AppStoreState;
    expect(fromThread.lastDraftProjectId).toBeNull();

    const fromDraft = merge(
      {
        projects: [canonical, duplicate],
        threads: [],
        view: { kind: "draft", projectId: duplicate.id },
        groupLayouts: {},
      },
      { ...useAppStore.getState(), view: { kind: "home" }, lastDraftProjectId: null },
    ) as AppStoreState;
    expect(fromDraft.lastDraftProjectId).toBe(canonical.id);

    const fromPersistedLastDraft = merge(
      {
        projects: [canonical, duplicate],
        threads: [],
        view: { kind: "home" },
        lastDraftProjectId: duplicate.id,
        groupLayouts: {},
      },
      { ...useAppStore.getState(), view: { kind: "home" }, lastDraftProjectId: null },
    ) as AppStoreState;
    expect(fromPersistedLastDraft.lastDraftProjectId).toBe(canonical.id);
  });

  it("resets persisted v5 open-thread view on compact browser startup while keeping deep links and rows", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );
    try {
      initializeAdaptiveLayout();
      const canonical = useAppStore.getState().addProject({ kind: "posix", path: "/repo-v5" });
      const thread = useAppStore.getState().createThread({
        projectId: canonical.id,
        agentKind: "claude",
        config: { model: "claude-sonnet-4-6" },
        prompt: "Legacy task",
      });
      const legacyV5 = {
        projects: [canonical],
        threads: [thread],
        view: { kind: "thread", panes: [thread.id] },
        groupLayouts: {},
      };
      const merge = useAppStore.persist.getOptions().merge!;

      const refreshedToHome = merge(legacyV5, {
        ...useAppStore.getState(),
        projects: [],
        threads: [],
        view: { kind: "home" },
        lastDraftProjectId: null,
        groupLayouts: {},
      }) as AppStoreState;
      expect(refreshedToHome.view).toEqual({ kind: "home" });
      expect(refreshedToHome.projects.map((project) => project.id)).toContain(canonical.id);
      expect(refreshedToHome.threads.map((item) => item.id)).toContain(thread.id);

      const deepLinked = merge(legacyV5, {
        ...useAppStore.getState(),
        projects: [],
        threads: [],
        view: { kind: "thread", panes: [thread.id] },
        lastDraftProjectId: null,
        groupLayouts: {},
      }) as AppStoreState;
      expect(deepLinked.view).toEqual({ kind: "thread", panes: [thread.id] });
    } finally {
      resetAdaptiveLayoutForTest();
      vi.unstubAllGlobals();
      resetClientRuntimeForTest();
    }
  });

  it.each([
    ["Home", (state: AppStoreState, _projectId: string, _threadId: string) => state.openHome()],
    [
      "Schedules",
      (state: AppStoreState, _projectId: string, _threadId: string) => state.openSchedules(),
    ],
    [
      "draft",
      (state: AppStoreState, projectId: string, _threadId: string) => state.openDraft(projectId),
    ],
    [
      "close",
      (state: AppStoreState, _projectId: string, threadId: string) => state.closePane(threadId),
    ],
  ] as const)("keeps a restored selected terminal alive after navigating to %s", (_name, leave) => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "terminal-agent",
      config: { model: "m" },
      prompt: "hello",
    });
    const persisted = {
      projects: [project],
      threads: [thread],
      view: { kind: "thread", panes: [thread.id] },
      groupLayouts: {},
    };
    const merge = useAppStore.persist.getOptions().merge!;
    const hydrated = merge(persisted, {
      ...useAppStore.getState(),
      view: { kind: "home" },
      keepAlivePaneIds: [],
    }) as AppStoreState;
    useAppStore.setState(hydrated);

    leave(useAppStore.getState(), project.id, thread.id);

    expect(selectHiddenHostedAgentTerminalIds(useAppStore.getState())).toEqual([thread.id]);
  });

  it("ensures the hidden Home project without replacing its draft config", () => {
    const location = { kind: "windows" as const, path: "C:\\Users\\demo" };
    const first = useAppStore.getState().ensureHomeProject(location);

    expect(first).toMatchObject({
      id: HOME_PROJECT_ID,
      name: HOME_PROJECT_NAME,
      location,
      disabled: true,
    });

    useAppStore.getState().updateProjectDraftConfig(HOME_PROJECT_ID, {
      agentKind: "codex",
      model: "gpt-5.5",
      effort: "high",
      mode: "agent",
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
      worktreeMode: false,
    });

    const second = useAppStore.getState().ensureHomeProject(location);
    expect(second.lastDraftConfig?.model).toBe("gpt-5.5");
    expect(useAppStore.getState().projects).toHaveLength(1);
  });

  it("does not bump updatedAt when the composer changes config without sending", () => {
    // Changing effort/model/mode is not thread activity: bumping `updatedAt`
    // reshuffled the sidebar and advanced the relative-time label before the
    // user had sent anything.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4", effort: "low" },
      prompt: "hello",
    });
    const originalUpdatedAt = thread.updatedAt;

    vi.setSystemTime(new Date("2026-05-10T13:00:00.000Z"));
    useAppStore.getState().updateThreadConfig(thread.id, {
      model: "gpt-5.4",
      effort: "high",
    });

    expect(useAppStore.getState().threads[0]?.config.effort).toBe("high");
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe(originalUpdatedAt);

    // Sending is what marks the thread as active.
    useAppStore.getState().touchThread(thread.id);
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe("2026-05-10T13:00:00.000Z");
    vi.useRealTimers();
  });

  it("preserves a user's pending composer change when runtime echoes the prior config", () => {
    // Reproduces the bug where a thread-state event from the supervisor (which
    // re-sends `session.config` on every status update) clobbered a pending
    // composer change made while the agent was working.
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4", effort: "low" },
      prompt: "hello",
    });

    // Initial runtime sync seeds the supervisor's known config.
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      config: { model: "gpt-5.4", effort: "low" },
      canResumeWithConfig: false,
    });

    // User flips effort in the composer mid-run.
    useAppStore.getState().updateThreadConfig(thread.id, {
      model: "gpt-5.4",
      effort: "high",
    });
    expect(useAppStore.getState().threads[0]?.config.effort).toBe("high");

    // Supervisor emits another status update echoing the *old* session.config.
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "needs_approval",
      attention: "needs_approval",
      config: { model: "gpt-5.4", effort: "low" },
      canResumeWithConfig: false,
    });

    expect(useAppStore.getState().threads[0]?.config.effort).toBe("high");
  });

  it("keeps updatedAt stable and uses doneAt when marking old threads done before auto-archive", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
    });
    useAppStore.setState((state) => ({
      threads: state.threads.map((t) =>
        t.id === thread.id ? { ...t, updatedAt: "2026-04-01T00:00:00.000Z" } : t,
      ),
    }));

    useAppStore.getState().markThreadDone(thread.id);
    useAppStore.getState().archiveOldDoneThreads(7);

    const stored = useAppStore.getState().threads.find((t) => t.id === thread.id);
    expect(stored?.done).toBe(true);
    expect(stored?.archived).toBe(false);
    expect(stored?.updatedAt).toBe("2026-04-01T00:00:00.000Z");
    expect(stored?.doneAt).toBe("2026-05-10T12:00:00.000Z");
  });

  it("records the actual automatic archive time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
    });
    useAppStore.setState((state) => ({
      threads: state.threads.map((candidate) =>
        candidate.id === thread.id
          ? {
              ...candidate,
              done: true,
              doneAt: "2026-04-01T00:00:00.000Z",
              updatedAt: "2026-04-01T00:00:00.000Z",
            }
          : candidate,
      ),
    }));

    useAppStore.getState().archiveOldDoneThreads(7);

    expect(useAppStore.getState().threads[0]).toMatchObject({
      archived: true,
      archivedAt: "2026-05-10T12:00:00.000Z",
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
  });

  it("preserves updatedAt when renaming a thread", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
    });
    useAppStore.setState((state) => ({
      threads: state.threads.map((entry) =>
        entry.id === thread.id ? { ...entry, updatedAt: "2026-04-01T00:00:00.000Z" } : entry,
      ),
    }));

    useAppStore.getState().renameThread(thread.id, "Renamed");

    expect(useAppStore.getState().threads[0]).toMatchObject({
      title: "Renamed",
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
  });

  it("accepts a real runtime config change after the pending edit is submitted", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4", effort: "low" },
      prompt: "hello",
    });

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      config: { model: "gpt-5.4", effort: "low" },
      canResumeWithConfig: false,
    });

    // Once the user submits, the supervisor's session.config catches up and
    // the next echo carries the new effort — that should land.
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      config: { model: "gpt-5.4", effort: "high" },
      canResumeWithConfig: false,
    });

    expect(useAppStore.getState().threads[0]?.config.effort).toBe("high");
  });

  it("preserves the existing thread config when runtime sync omits it", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: {
        model: "gpt-5.4",
        effort: "low",
      },
      prompt: "hello",
    });

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]?.config.effort).toBe("low");
  });

  it("updates the saved draft config when only context size, fast, and thinking change", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    useAppStore.getState().updateProjectDraftConfig(project.id, {
      agentKind: "claude",
      model: "claude-opus-4-7",
      effort: "high",
      contextSize: "1m",
      mode: "agent",
    });

    useAppStore.getState().updateProjectDraftConfig(project.id, {
      agentKind: "claude",
      model: "claude-opus-4-7",
      effort: "high",
      contextSize: "200k",
      fast: true,
      thinking: true,
      mode: "agent",
    });

    expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
      contextSize: "200k",
      fast: true,
      thinking: true,
    });
  });

  it("createThread sets view to single pane", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
    });

    const view = useAppStore.getState().view;
    expect(view).toEqual({ kind: "thread", panes: [thread.id] });
    expect(useAppStore.getState().keepAlivePaneIds).toEqual([thread.id]);
  });

  it("keeps the outgoing terminal pane alive when switching threads", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const first = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "first",
    });
    const second = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "second",
    });

    expect(useAppStore.getState().keepAlivePaneIds).toEqual([first.id, second.id]);

    useAppStore.getState().openThread(first.id);
    expect(useAppStore.getState().keepAlivePaneIds).toEqual([second.id, first.id]);
    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    expect(view.kind === "thread" && view.panes).toEqual([first.id]);
  });

  it("does not evict parked terminals when creating GUI threads", () => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
    const terminal = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "terminal-agent",
      config: { model: "m" },
      prompt: "terminal",
    });

    for (let index = 0; index < MAX_KEEP_ALIVE_PANES + 1; index++) {
      useAppStore.getState().createThread({
        projectId: project.id,
        agentKind: "chat-agent",
        config: { model: "m" },
        prompt: "chat",
        presentationMode: "gui",
      });
    }

    expect(useAppStore.getState().keepAlivePaneIds).toEqual([terminal.id]);
    expect(selectHiddenHostedAgentTerminalIds(useAppStore.getState())).toEqual([terminal.id]);
  });

  it("does not keep-alive a background createThread", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const visible = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "visible",
    });
    useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "background",
      focus: false,
    });

    expect(useAppStore.getState().keepAlivePaneIds).toEqual([visible.id]);
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [visible.id] });
  });

  it("opens schedules as a main view", () => {
    useAppStore.getState().openSchedules();
    expect(useAppStore.getState().view).toEqual({ kind: "schedules" });

    useAppStore.getState().openHome();
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
  });

  it("opens pull requests as a main view", () => {
    useAppStore.getState().openPullRequests();
    expect(useAppStore.getState().view).toEqual({ kind: "pullRequests" });
  });

  it("opens GitHub Actions for a project as an overlay", () => {
    useAppStore.getState().openGitHubActions("project-1");
    expect(usePanelStore.getState().githubActionsContext).toEqual({
      projectId: "project-1",
    });
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
  });

  it("opens a GitHub Actions run from another surface", () => {
    useAppStore.getState().openGitHubActions("project-1", 501);
    expect(usePanelStore.getState().githubActionsContext).toEqual({
      projectId: "project-1",
      runId: 501,
    });
  });

  it("openThread replaces panes[0] and keeps secondary panes", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });

    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    const t2 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "b",
    });

    // Set up split view manually
    useAppStore.setState((s) => ({
      ...s,
      view: { kind: "thread", panes: [t1.id, t2.id] as [string, ...string[]] },
    }));

    const threadThree = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "c",
    });

    // createThread replaces entirely
    expect(useAppStore.getState().view).toEqual({
      kind: "thread",
      panes: [threadThree.id],
    });

    // Set up split again, then openThread replaces panes[0]
    useAppStore.setState((s) => ({
      ...s,
      view: { kind: "thread", panes: [t1.id, t2.id] as [string, ...string[]] },
    }));

    useAppStore.getState().openThread(threadThree.id);
    const view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.panes).toEqual([threadThree.id, t2.id]);
    expect(view.kind === "thread" && view.paneLayout).toBeTruthy();
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(findPaneSlotId(view.paneLayout, threadThree.id)).toBe(t1.id);
  });

  it("openThread is no-op when thread is already in panes", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    useAppStore.getState().openThread(t1.id);
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [t1.id] });
  });

  it("openThreadSideBySide adds a second pane", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    const t2 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "b",
    });

    // t2 is now the sole pane (createThread replaces)
    useAppStore.getState().openThreadSideBySide(t1.id);
    expect(useAppStore.getState().view).toEqual({
      kind: "thread",
      panes: [t2.id, t1.id],
    });
  });

  it("openThreadSideBySide allows more than 3 panes", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        useAppStore.getState().createThread({
          projectId: project.id,
          agentKind: "codex",
          config: { model: "m" },
          prompt: `t${i}`,
        }).id,
      );
    }

    // Set up 3 panes manually, then add a 4th and 5th
    useAppStore.setState((s) => ({
      ...s,
      view: { kind: "thread", panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]] },
    }));

    useAppStore.getState().openThreadSideBySide(ids[3]!);
    expect(useAppStore.getState().view).toEqual({
      kind: "thread",
      panes: [ids[0], ids[1], ids[2], ids[3]],
    });

    useAppStore.getState().openThreadSideBySide(ids[4]!);
    expect(useAppStore.getState().view).toEqual({
      kind: "thread",
      panes: [ids[0], ids[1], ids[2], ids[3], ids[4]],
    });
  });

  it("openThreadSideBySide is no-op for already visible thread", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    useAppStore.getState().openThreadSideBySide(t1.id);
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [t1.id] });
  });

  it("closePane removes a pane and preserves remaining", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    const t2 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "b",
    });

    useAppStore.setState((s) => ({
      ...s,
      view: { kind: "thread", panes: [t1.id, t2.id] as [string, ...string[]] },
    }));

    useAppStore.getState().closePane(t1.id);
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [t2.id] });
  });

  it("closePane navigates home when last pane is closed", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    useAppStore.getState().closePane(t1.id);
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
  });

  it("deleteThread removes from panes array", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    const t2 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "b",
    });

    useAppStore.setState((s) => ({
      ...s,
      view: { kind: "thread", panes: [t1.id, t2.id] as [string, ...string[]] },
    }));

    const queue = { paused: true, items: [{ id: "queued", prompt: "Unsent", stagedAt: 1 }] };
    useThreadFollowUpQueueStore.getState().setQueue(t1.id, queue);
    useThreadFollowUpQueueStore.getState().setQueue(t2.id, queue);
    useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished(
        t1.id,
        [{ task: { taskId: "job-1", kind: "command", description: "done" }, endedBy: "completed" }],
        100,
      );
    useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished(
        t2.id,
        [{ task: { taskId: "job-2", kind: "command", description: "keep" }, endedBy: "completed" }],
        100,
      );
    useAppStore.getState().deleteThread(t1.id);
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [t2.id] });
    expect(useThreadFollowUpQueueStore.getState().byThread[t1.id]?.queue).toBeNull();
    expect(useThreadFollowUpQueueStore.getState().byThread[t2.id]?.queue).toEqual(queue);
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread[t1.id]).toBeUndefined();
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread[t2.id]).toHaveLength(1);
    useThreadBackgroundTasksDockStore.getState().clearThread(t2.id);
  });

  it("deleteProject and purgeStaleArchivedThreads clear finished background tasks for removed threads", () => {
    resetThreadBackgroundTasksDockStore();
    const p1 = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo-a" });
    const p2 = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo-b" });
    const t1 = useAppStore.getState().createThread({
      projectId: p1.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    const t2 = useAppStore.getState().createThread({
      projectId: p2.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "b",
    });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    useAppStore.setState((s) => ({
      threads: s.threads.map((t) =>
        t.id === t2.id ? { ...t, archived: true, archivedAt: oldDate } : t,
      ),
    }));
    const dockStore = useThreadBackgroundTasksDockStore.getState();
    dockStore.recordFinished(
      t1.id,
      [{ task: { taskId: "j1", kind: "command", description: "t1" }, endedBy: "completed" }],
      100,
    );
    dockStore.recordFinished(
      t2.id,
      [{ task: { taskId: "j2", kind: "command", description: "t2" }, endedBy: "completed" }],
      100,
    );

    useAppStore.getState().deleteProject(p1.id);
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread[t1.id]).toBeUndefined();
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread[t2.id]).toHaveLength(1);

    useAppStore.getState().purgeStaleArchivedThreads(30);
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread[t2.id]).toBeUndefined();
  });

  it("working→idle on non-visible thread sets finished", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    // Switch view away from t1
    useAppStore.setState((s) => ({ ...s, view: { kind: "home" } }));

    // Simulate working → idle
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("working");
    expect(useAppStore.getState().threads[0]?.activeTurnStartedAt).toBe("2026-05-01T12:00:00.000Z");

    vi.setSystemTime(new Date("2026-05-01T12:01:15.000Z"));
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("finished");
    expect(useAppStore.getState().threads[0]?.activeTurnStartedAt).toBeUndefined();
    expect(useAppStore.getState().threads[0]?.lastTurnStartedAt).toBe("2026-05-01T12:00:00.000Z");
    expect(useAppStore.getState().threads[0]?.lastTurnEndedAt).toBe("2026-05-01T12:01:15.000Z");
  });

  it("working→idle on a thread open in its own window stays idle", () => {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    useAppStore.setState((s) => ({ ...s, view: { kind: "home" } }));
    setOwnWindowThreadIds([t1.id]);
    try {
      useAppStore.getState().updateThreadRuntime(t1.id, {
        status: "working",
        attention: "working",
        canResumeWithConfig: false,
      });
      useAppStore.getState().updateThreadRuntime(t1.id, {
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
      });
      expect(useAppStore.getState().threads[0]?.status).toBe("idle");
    } finally {
      setOwnWindowThreadIds([]);
    }
  });

  it("working→idle on visible thread stays idle", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    // t1 is visible (createThread sets view to its pane)
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("idle");
  });

  it("preserves the stored session ref when runtime re-emits the same provider id", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "gemini",
      config: { model: "gemini-test" },
      prompt: "a",
    });

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef: {
        providerSessionId: "gemini-session-1",
        discoveredAt: "2026-05-01T12:00:00.000Z",
      },
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef: {
        providerSessionId: "gemini-session-1",
        discoveredAt: "2026-05-01T12:05:00.000Z",
      },
    });

    expect(useAppStore.getState().threads[0]?.sessionRef).toEqual({
      providerSessionId: "gemini-session-1",
      discoveredAt: "2026-05-01T12:00:00.000Z",
    });
  });

  it("retains opaque execution metadata when the live reference keeps its native session id", () => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/fixture" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "fixture",
      config: { model: "model" },
      prompt: "",
    });
    const reference = { providerSessionId: "session-1", discoveredAt: "2026-10-07T10:00:00Z" };
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef: reference,
    });
    const bound = { ...reference, executionIdentity: "opaque-account-scope" };
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef: bound,
    });
    expect(
      useAppStore.getState().threads.find((entry) => entry.id === thread.id)?.sessionRef,
    ).toEqual(bound);
  });

  it("openThread on finished thread transitions to idle", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    // Make finished: switch away, then working→idle
    useAppStore.setState((s) => ({ ...s, view: { kind: "home" } }));
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("finished");

    // Open the thread — should transition to idle
    useAppStore.getState().openThread(t1.id);
    expect(useAppStore.getState().threads[0]?.status).toBe("idle");
  });

  it("supervisor re-emit of idle preserves finished for non-visible thread", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const t1 = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    // Make finished
    useAppStore.setState((s) => ({ ...s, view: { kind: "home" } }));
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("finished");

    // Supervisor re-emits idle — should stay finished
    useAppStore.getState().updateThreadRuntime(t1.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("finished");
  });

  it("new live runtime overwrites stale active turn timing", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-02T09:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    useAppStore.setState((state) => ({
      ...state,
      threads: state.threads.map((current) =>
        current.id === thread.id
          ? {
              ...current,
              status: "inactive",
              attention: "none",
              activeTurnStartedAt: "2026-04-01T08:00:00.000Z",
            }
          : current,
      ),
    }));

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]?.activeTurnStartedAt).toBe("2026-05-02T09:00:00.000Z");
  });

  it("reconcileRuntimeSnapshots preserves the live turn start across hydration", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-02T09:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    useAppStore.setState((state) => ({
      ...state,
      threads: state.threads.map((current) =>
        current.id === thread.id
          ? {
              ...current,
              status: "inactive",
              attention: "none",
              activeTurnStartedAt: "2026-05-02T08:57:00.000Z",
            }
          : current,
      ),
    }));

    useAppStore.getState().reconcileRuntimeSnapshots([
      {
        threadId: thread.id,
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
      },
    ]);

    expect(useAppStore.getState().threads[0]?.status).toBe("working");
    expect(useAppStore.getState().threads[0]?.activeTurnStartedAt).toBe("2026-05-02T08:57:00.000Z");
  });

  it("clears a runtime error reason when a thread recovers", () => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/error-recovery" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    const update = useAppStore.getState().updateThreadRuntime;

    update(thread.id, {
      status: "error",
      attention: "error",
      canResumeWithConfig: false,
      errorMessage: "boom",
    });
    update(thread.id, { status: "working", attention: "working", canResumeWithConfig: false });
    update(thread.id, { status: "error", attention: "error", canResumeWithConfig: false });

    expect(
      useAppStore.getState().threads.find((current) => current.id === thread.id),
    ).not.toHaveProperty("errorMessage");
  });

  it("keeps the current runtime error reason on an error update without a message", () => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/error-repeat" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "error",
      attention: "error",
      canResumeWithConfig: false,
      errorMessage: "boom",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "error",
      attention: "error",
      canResumeWithConfig: false,
    });

    expect(
      useAppStore.getState().threads.find((current) => current.id === thread.id)?.errorMessage,
    ).toBe("boom");
  });

  it("reconciles runtime error reasons without retaining stale messages or recreating equal threads", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-02T09:00:00.000Z"));
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/error-snapshot" });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    const reconcile = (status: "error" | "idle", errorMessage?: string) =>
      useAppStore.getState().reconcileRuntimeSnapshots([
        {
          threadId: thread.id,
          status,
          attention: status === "error" ? "error" : "none",
          canResumeWithConfig: false,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
        },
      ]);
    const currentThread = () =>
      useAppStore.getState().threads.find((current) => current.id === thread.id)!;

    reconcile("error", "boom");
    expect(currentThread().errorMessage).toBe("boom");

    reconcile("idle");
    expect(currentThread()).not.toHaveProperty("errorMessage");

    reconcile("error", "boom");
    reconcile("error");
    expect(currentThread().errorMessage).toBe("boom");
    const unchangedThread = currentThread();

    reconcile("error");
    expect(currentThread()).toBe(unchangedThread);
  });

  it("does not reconcile a thread created after the snapshot request began", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const existingThread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "existing",
    });
    const requestedThreadIds = new Set([existingThread.id]);
    const newThread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "new",
    });
    useAppStore.getState().updateThreadRuntime(newThread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });

    useAppStore.getState().reconcileRuntimeSnapshots([], requestedThreadIds);

    expect(
      useAppStore.getState().threads.find((thread) => thread.id === newThread.id)?.status,
    ).toBe("working");
  });

  it("markThreadExited finalizes an active turn", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:30.000Z"));
    useAppStore.getState().markThreadExited(thread.id);

    expect(useAppStore.getState().threads[0]?.status).toBe("inactive");
    expect(useAppStore.getState().threads[0]?.lastTurnStartedAt).toBe("2026-05-01T12:00:00.000Z");
    expect(useAppStore.getState().threads[0]?.lastTurnEndedAt).toBe("2026-05-01T12:00:30.000Z");
  });

  it("markThreadExited drops the thread's background-task list and records exited tasks as stopped", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    resetThreadBackgroundTasksDockStore();
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        [thread.id]: [{ taskId: "b1", kind: "command", description: "pnpm test" }],
      },
    });

    useAppStore.getState().markThreadExited(thread.id);

    // A session can exit without a draining `background_tasks.changed` (CLI
    // crash, close, unload); the dock must not outlive the process.
    expect(thread.id in useAppStore.getState().runtimeBackgroundTasksByThread).toBe(false);
    expect(
      useThreadBackgroundTasksDockStore
        .getState()
        .finishedByThread[thread.id]?.map((entry) => [entry.taskId, entry.status]),
    ).toEqual([["b1", "stopped"]]);
    useThreadBackgroundTasksDockStore.getState().clearThread(thread.id);
  });

  it("closes visible GUI idle updates even before assistant output", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "user-1",
      itemType: "user_message",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "user-1",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:01.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "idle",
      attention: "none",
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:00:01.000Z",
    });
    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toEqual([
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:00:01.000Z").getTime(),
        anchorItemId: null,
      },
    ]);
  });

  it("closes an offscreen GUI thread when the transcript has not been hydrated", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });

    useAppStore.setState((state) => ({ ...state, view: { kind: "home" } }));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:05.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "finished",
      attention: "none",
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:00:05.000Z",
    });
  });

  it("lets a forced GUI idle close an interrupted turn before assistant output", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "generic-gui",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "user-1",
      itemType: "user_message",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "user-1",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:01.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
      forceCloseActiveTurn: true,
    });

    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "idle",
      attention: "none",
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:00:01.000Z",
    });
  });

  it("anchors completed turns to assistant output when present", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "user-1",
      itemType: "user_message",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "user-1",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:30.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]?.[0]).toMatchObject({
      anchorItemId: "assistant-1",
    });
  });

  it("skips trailing goal items chat never renders when anchoring a completed turn", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "grok",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "content.delta",
      threadId: thread.id,
      itemId: "assistant-1",
      stream: "assistant_text",
      delta: "Done.",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "assistant-1",
    });
    // ACP providers close a turn with a final plan/goal update; goals render in
    // the composer dock, never as a chat row.
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "goal-1",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:30.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]?.[0]).toMatchObject({
      anchorItemId: "assistant-1",
    });
  });

  it("reopens a GUI turn when structured runtime activity arrives after a premature idle", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:50.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "idle",
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:00:50.000Z",
    });
    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toHaveLength(1);

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "reasoning-1",
      itemType: "reasoning",
    });

    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "working",
      attention: "working",
      activeTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: undefined,
    });
    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toBeUndefined();

    vi.setSystemTime(new Date("2026-05-01T12:01:15.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]?.[0]).toMatchObject({
      startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
      endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
      anchorItemId: "reasoning-1",
    });
  });

  it("does not reopen a settled GUI turn when trailing activity arrives after turn.completed", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "turn.started",
      threadId: thread.id,
      turnId: "turn-1",
    });
    // An item that stays open across the turn boundary, mirroring the persistent
    // plan/todo item that `closeClaudeOpenItems` deliberately leaves open.
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "plan-1",
      itemType: "reasoning",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    // Turn settles: turn.completed is flushed before the idle status.
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "turn.completed",
      threadId: thread.id,
      turnId: "turn-1",
      state: "completed",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("idle");

    // A trailing live event for the already-settled turn lands after idle (the
    // post-idle IPC race). It must NOT flip the thread back to "working".
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.updated",
      threadId: thread.id,
      itemId: "plan-1",
      payload: {},
    });

    expect(useAppStore.getState().threads[0]?.status).toBe("idle");
  });

  it("still reopens a GUI turn for live activity while the turn is still open", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    // Turn is open (turn.started, no turn.completed yet) but a premature idle
    // arrives — the safety net must still reopen when real activity follows.
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "turn.started",
      threadId: thread.id,
      turnId: "turn-1",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.status).toBe("idle");

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });

    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "working",
      attention: "working",
    });
  });

  it("does not reopen a completed GUI turn for a trailing goal update", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "turn.started",
      threadId: thread.id,
      turnId: "turn-1",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });

    vi.setSystemTime(new Date("2026-05-01T12:03:34.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    const completedTurns = useAppStore.getState().runtimeCompletedTurnsByThread[thread.id];

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Done", status: "completed" }] },
    });

    expect(useAppStore.getState().threads[0]).toMatchObject({
      status: "idle",
      attention: "none",
      activeTurnStartedAt: undefined,
      lastTurnEndedAt: "2026-05-01T12:03:34.000Z",
    });
    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toBe(completedTurns);
  });

  it("records sub-second completed turns for forking", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:00.700Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]?.status).toBe("idle");
    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toMatchObject([
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:00:00.700Z").getTime(),
      },
    ]);
  });

  it("does not record a later close that lands on the same hangable row", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "grok",
      config: { model: "m" },
      prompt: "a",
      presentationMode: "gui",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "assistant-1",
      itemType: "assistant_message",
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "content.delta",
      threadId: thread.id,
      itemId: "assistant-1",
      stream: "assistant_text",
      delta: "Done.",
    });

    vi.setSystemTime(new Date("2026-05-01T12:00:22.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toHaveLength(1);

    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
    });
    vi.setSystemTime(new Date("2026-05-01T12:00:44.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().runtimeCompletedTurnsByThread[thread.id]).toEqual([
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:00:22.000Z").getTime(),
        anchorItemId: "assistant-1",
      },
    ]);
  });
});

describe("markThreadDone / unmarkThreadDone", () => {
  beforeEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      view: { kind: "home" },
    }));
  });

  function createTestThread() {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    return useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      prompt: "hello",
    });
  }

  it("createThread initializes done as false", () => {
    const thread = createTestThread();
    expect(thread.done).toBe(false);
  });

  it("markThreadDone sets done to true", () => {
    const thread = createTestThread();
    useAppStore.getState().markThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);
  });

  it("markThreadDone preserves updatedAt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    const thread = createTestThread();
    useAppStore.setState((state) => ({
      threads: state.threads.map((t) =>
        t.id === thread.id ? { ...t, updatedAt: "2026-04-01T00:00:00.000Z" } : t,
      ),
    }));

    useAppStore.getState().markThreadDone(thread.id);

    const stored = useAppStore.getState().threads[0];
    expect(stored?.done).toBe(true);
    expect(stored?.updatedAt).toBe("2026-04-01T00:00:00.000Z");
    expect(stored?.doneAt).toBe("2026-05-10T12:00:00.000Z");
  });

  it("unmarkThreadDone sets done to false", () => {
    const thread = createTestThread();
    useAppStore.getState().markThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);
    useAppStore.getState().unmarkThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(false);
  });

  it("unmarkThreadDone preserves updatedAt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    const thread = createTestThread();
    useAppStore.setState((state) => ({
      threads: state.threads.map((t) =>
        t.id === thread.id
          ? {
              ...t,
              done: true,
              doneAt: "2026-05-01T00:00:00.000Z",
              updatedAt: "2026-04-01T00:00:00.000Z",
            }
          : t,
      ),
    }));

    useAppStore.getState().unmarkThreadDone(thread.id);

    const stored = useAppStore.getState().threads[0];
    expect(stored?.done).toBe(false);
    expect(stored?.updatedAt).toBe("2026-04-01T00:00:00.000Z");
    expect(stored?.doneAt).toBeUndefined();
  });

  it("markThreadDone is a no-op if already done", () => {
    const thread = createTestThread();
    useAppStore.getState().markThreadDone(thread.id);
    const before = useAppStore.getState().threads[0]?.updatedAt;
    useAppStore.getState().markThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe(before);
  });

  it("openThread preserves done when thread becomes visible in a pane", () => {
    const thread = createTestThread();
    useAppStore.getState().markThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);

    useAppStore.getState().openThread(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);
  });

  it("updateThreadRuntime clears done when the thread starts working", () => {
    const thread = createTestThread();
    useAppStore.getState().markThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "none",
      canResumeWithConfig: true,
    });

    const stored = useAppStore.getState().threads[0];
    expect(stored?.done).toBe(false);
    expect(stored?.doneAt).toBeUndefined();
  });

  it("updateThreadRuntime preserves done on non-working status updates", () => {
    const thread = createTestThread();
    useAppStore.getState().markThreadDone(thread.id);

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]?.done).toBe(true);
  });

  it("updateThreadRuntime preserves done on working rebroadcasts (not a turn start)", () => {
    const thread = createTestThread();
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "none",
      canResumeWithConfig: true,
    });
    // markThreadDone removes the pane; leave status working and mark done.
    useAppStore.setState((state) => ({
      threads: state.threads.map((t) =>
        t.id === thread.id
          ? { ...t, done: true, doneAt: "2026-05-01T00:00:00.000Z", status: "working" as const }
          : t,
      ),
    }));

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(useAppStore.getState().threads[0]?.done).toBe(true);
  });

  it("markThreadExited preserves done flag", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:00:00.000Z"));
    const thread = createTestThread();
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    useAppStore.getState().markThreadDone(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);

    vi.setSystemTime(new Date("2026-05-01T12:00:30.000Z"));
    useAppStore.getState().markThreadExited(thread.id);
    expect(useAppStore.getState().threads[0]?.done).toBe(true);
    expect(useAppStore.getState().threads[0]?.status).toBe("inactive");
  });
});

describe("grid layout actions", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      view: { kind: "home" },
    }));
  });

  function createThreads(count: number) {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        useAppStore.getState().createThread({
          projectId: project.id,
          agentKind: "codex",
          config: { model: "m" },
          prompt: `t${i}`,
        }).id,
      );
    }
    return ids;
  }

  it("replacePaneAtIndex replaces pane at any index", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]],
      },
    }));

    useAppStore.getState().replacePaneAtIndex(ids[3]!, 1);
    const view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[3], ids[2]]);
    expect(view.kind === "thread" && view.paneLayout).toBeTruthy();
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(findPaneSlotId(view.paneLayout, ids[3]!)).toBe(ids[1]);
  });

  it("movePaneToIndex reorders pane position", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!, ids[3]!] as [string, ...string[]],
      },
    }));

    useAppStore.getState().movePaneToIndex(ids[0]!, 4);
    const view = useAppStore.getState().view;
    expect(view).toEqual({
      kind: "thread",
      panes: [ids[1], ids[2], ids[3], ids[0]],
    });
  });

  it("insertPaneAtIndex with left/right edge adds to existing row", () => {
    const ids = createThreads(3);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!] as [string, ...string[]],
      },
    }));

    // Insert right → stays in same row
    useAppStore.getState().insertPaneAtIndex(ids[1]!, 1, "right");
    const view1 = useAppStore.getState().view;
    expect(view1).toEqual({ kind: "thread", panes: [ids[0], ids[1]] });
    // No rowLayout set yet (single row default)
  });

  it("insertPaneAtIndex with top/bottom edge creates new row", () => {
    const ids = createThreads(3);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!] as [string, ...string[]],
      },
    }));

    // Insert bottom → creates 2 rows
    useAppStore.getState().insertPaneAtIndex(ids[1]!, 1, "bottom");
    const view1 = useAppStore.getState().view;
    expect(view1.kind === "thread" && view1.rowLayout).toEqual([1, 1]);
    expect(view1.kind === "thread" && view1.panes).toEqual([ids[0], ids[1]]);

    // Insert right of top pane → row 0 grows to 2 cols
    useAppStore.getState().insertPaneAtIndex(ids[2]!, 1, "right");
    const view2 = useAppStore.getState().view;
    expect(view2.kind === "thread" && view2.rowLayout).toEqual([2, 1]);
    expect(view2.kind === "thread" && view2.panes).toEqual([ids[0], ids[2], ids[1]]);
  });

  it("closePane removes from correct row in rowLayout", () => {
    const ids = createThreads(3);
    // rowLayout [2, 1] = Row 0: [A,B], Row 1: [C]
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]],
        rowLayout: [2, 1],
      },
    }));

    // Close B (index 1) from row 0 → row 0 shrinks to 1 col
    useAppStore.getState().closePane(ids[1]!);
    const view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.rowLayout).toEqual([1, 1]);
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[2]]);
  });

  it("closePane removes empty rows from rowLayout", () => {
    const ids = createThreads(2);
    // rowLayout [1, 1] = 2 rows
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!] as [string, ...string[]],
        rowLayout: [1, 1],
      },
    }));

    useAppStore.getState().closePane(ids[0]!);
    const view = useAppStore.getState().view;
    // Row 0 removed, only row 1 remains
    expect(view.kind === "thread" && view.rowLayout).toEqual([1]);
    expect(view.kind === "thread" && view.panes).toEqual([ids[1]]);
  });

  it("openThreadSideBySide preserves rowLayout", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!] as [string, ...string[]],
        rowLayout: [1, 1],
      },
    }));

    // Appends to last row
    useAppStore.getState().openThreadSideBySide(ids[2]!);
    const view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.rowLayout).toEqual([1, 2]);
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[1], ids[2]]);
  });

  it("movePaneToIndex can split a full-width row into two columns", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!, ids[3]!] as [string, ...string[]],
        rowLayout: [3, 1],
      },
    }));

    useAppStore.getState().movePaneToIndex(ids[1]!, 3, "left");
    const view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.rowLayout).toEqual([2, 2]);
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[2], ids[1], ids[3]]);
  });

  it("movePaneToIndex can insert a row between two existing rows", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!, ids[3]!] as [string, ...string[]],
        rowLayout: [2, 2],
      },
    }));

    useAppStore.getState().movePaneToIndex(ids[3]!, 2, "top");
    const view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.rowLayout).toEqual([2, 1, 1]);
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[1], ids[3], ids[2]]);
  });

  it("splitPaneById can split only the middle pane into two rows", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]],
      },
    }));

    useAppStore.getState().splitPaneById(ids[3]!, ids[1]!, "bottom");
    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[1], ids[3], ids[2]]);
    expect(view.kind === "thread" && view.paneLayout).toEqual({
      kind: "split",
      axis: "vertical",
      children: [
        { kind: "leaf", paneId: ids[0] },
        {
          kind: "split",
          axis: "horizontal",
          children: [
            { kind: "leaf", paneId: ids[1] },
            { kind: "leaf", paneId: ids[3] },
          ],
        },
        { kind: "leaf", paneId: ids[2] },
      ],
    });
  });

  it("splitPaneById preserves ancestor split sizes", () => {
    const ids = createThreads(3);
    const initialLayout: PaneLayout = {
      kind: "split",
      axis: "vertical",
      children: [
        { kind: "leaf", paneId: ids[0]! },
        { kind: "leaf", paneId: ids[1]! },
      ],
    };
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!] as [string, ...string[]],
        paneLayout: initialLayout,
      },
    }));
    writeStoredSizes(splitStorageKey(initialLayout, "vertical"), [40, 60]);

    useAppStore.getState().splitPaneById(ids[2]!, ids[1]!, "bottom");

    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(readStoredSizes(splitStorageKey(view.paneLayout, "vertical"), 2)).toEqual([40, 60]);
  });

  it("closePane preserves ancestor split sizes", () => {
    const ids = createThreads(3);
    const initialLayout: PaneLayout = {
      kind: "split",
      axis: "vertical",
      children: [
        { kind: "leaf", paneId: ids[0]! },
        {
          kind: "split",
          axis: "horizontal",
          children: [
            { kind: "leaf", paneId: ids[1]! },
            { kind: "leaf", paneId: ids[2]! },
          ],
        },
      ],
    };
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]],
        paneLayout: initialLayout,
      },
    }));
    writeStoredSizes(splitStorageKey(initialLayout, "vertical"), [35, 65]);

    useAppStore.getState().closePane(ids[2]!);

    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(readStoredSizes(splitStorageKey(view.paneLayout, "vertical"), 2)).toEqual([35, 65]);
  });

  it("insertPaneAtLayoutTarget can create a global second row", () => {
    const ids = createThreads(4);
    useAppStore.setState((s) => ({
      ...s,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]],
      },
    }));

    useAppStore
      .getState()
      .insertPaneAtLayoutTarget(ids[3]!, { path: [], axis: "horizontal", index: 1 });
    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[1], ids[2], ids[3]]);
    expect(view.kind === "thread" && view.paneLayout).toEqual({
      kind: "split",
      axis: "horizontal",
      children: [
        {
          kind: "split",
          axis: "vertical",
          children: [
            { kind: "leaf", paneId: ids[0] },
            { kind: "leaf", paneId: ids[1] },
            { kind: "leaf", paneId: ids[2] },
          ],
        },
        { kind: "leaf", paneId: ids[3] },
      ],
    });
  });

  it("keeps a secondary pane slot through replacement, move, and swap", () => {
    const ids = createThreads(4);
    useAppStore.setState((state) => ({
      ...state,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!] as [string, ...string[]],
        paneLayout: {
          kind: "split",
          axis: "vertical",
          children: [
            { kind: "leaf", paneId: ids[0]!, slotId: "slot-a" },
            { kind: "leaf", paneId: ids[1]!, slotId: "slot-b" },
            { kind: "leaf", paneId: ids[2]!, slotId: "slot-c" },
          ],
        },
      },
    }));

    useAppStore.getState().replacePaneById(ids[3]!, ids[1]!);
    let view = useAppStore.getState().view;
    expect(view.kind === "thread" && view.paneLayout).toBeTruthy();
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(findPaneSlotId(view.paneLayout, ids[3]!)).toBe("slot-b");

    useAppStore.getState().movePaneToLayoutTarget(ids[3]!, { paneId: ids[2]!, edge: "right" });
    view = useAppStore.getState().view;
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(findPaneSlotId(view.paneLayout, ids[3]!)).toBe("slot-b");

    useAppStore.getState().swapPanes(ids[3]!, ids[0]!);
    view = useAppStore.getState().view;
    if (view.kind !== "thread" || !view.paneLayout) return;
    expect(findPaneSlotId(view.paneLayout, ids[3]!)).toBe("slot-b");
    expect(findPaneSlotId(view.paneLayout, ids[0]!)).toBe("slot-a");
  });
});

describe("group view layout restore", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      groupLayouts: {},
      focusedPaneId: null,
      view: { kind: "home" },
    }));
  });

  it.each([0, 1, 2])("selects clicked group member %i on first open and saved restore", (index) => {
    const project = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
    const ids = ["parent", "fork", "sibling"].map(
      (prompt) =>
        useAppStore.getState().createThread({
          projectId: project.id,
          agentKind: "codex",
          config: { model: "m" },
          prompt,
          groupId: "group-1",
        }).id,
    );
    useAppStore.setState({ view: { kind: "home" }, focusedPaneId: ids[(index + 1) % 3]! });

    useAppStore.getState().openThread(ids[index]!);

    const view = useAppStore.getState().view;
    expect(view).toMatchObject({ kind: "thread", activeGroupId: "group-1" });
    expect(view.kind === "thread" && view.panes).toEqual([...ids].reverse());
    expect(useAppStore.getState().focusedPaneId).toBe(ids[index]);

    useAppStore.getState().closeGroupView();
    useAppStore.getState().setFocusedPane("stale-pane");
    useAppStore.getState().openThread(ids[index]!);
    expect(useAppStore.getState().view).toEqual(view);
    expect(useAppStore.getState().focusedPaneId).toBe(ids[index]);

    for (const id of ids) {
      useAppStore.getState().openThread(id);
      expect(useAppStore.getState().view).toEqual(view);
      expect(useAppStore.getState().focusedPaneId).toBe(id);
    }

    useAppStore.getState().closePane(ids[index]!);
    useAppStore.getState().openThread(ids[index]!);
    const reopened = useAppStore.getState();
    expect(reopened.view.kind === "thread" && reopened.view.panes).toContain(ids[index]);
    expect(reopened.focusedPaneId).toBe(ids[index]);
  });

  it("opens four or more group threads in a balanced two-row grid", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const groupId = "group-grid";
    const ids = Array.from(
      { length: 5 },
      (_, index) =>
        useAppStore.getState().createThread({
          projectId: project.id,
          agentKind: "codex",
          config: { model: "m" },
          prompt: `t${index}`,
          groupId,
          groupName: "Grid",
        }).id,
    );

    useAppStore.getState().openGroupGrid(groupId);

    const view = useAppStore.getState().view;
    const expectedIds = [...ids].reverse();
    expect(view.kind).toBe("thread");
    expect(view.kind === "thread" && view.panes).toEqual(expectedIds);
    expect(view.kind === "thread" && view.activeGroupId).toBe(groupId);
    expect(view.kind === "thread" && view.paneLayout).toMatchObject({
      kind: "split",
      axis: "horizontal",
      children: [
        { kind: "split", axis: "vertical", children: [{}, {}, {}] },
        { kind: "split", axis: "vertical", children: [{}, {}] },
      ],
    });
  });

  it("restores the saved pane layout after closing and reopening a reordered group", () => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const groupId = "group-1";
    const ids = Array.from(
      { length: 4 },
      (_, index) =>
        useAppStore.getState().createThread({
          projectId: project.id,
          agentKind: "codex",
          config: { model: "m" },
          prompt: `t${index}`,
          groupId,
          groupName: "Group 1",
        }).id,
    );

    useAppStore.setState((state) => ({
      ...state,
      view: {
        kind: "thread",
        panes: [ids[0]!, ids[1]!, ids[2]!, ids[3]!] as [string, ...string[]],
        paneLayout: {
          kind: "split",
          axis: "horizontal",
          children: [
            {
              kind: "split",
              axis: "vertical",
              children: [
                { kind: "leaf", paneId: ids[0]! },
                { kind: "leaf", paneId: ids[1]! },
              ],
            },
            {
              kind: "split",
              axis: "vertical",
              children: [
                { kind: "leaf", paneId: ids[2]! },
                { kind: "leaf", paneId: ids[3]! },
              ],
            },
          ],
        },
        activeGroupId: groupId,
      },
    }));

    useAppStore.getState().reorderThreads(ids[3]!, ids[0]!, "before");
    useAppStore.getState().closeGroupView();
    useAppStore.getState().openGroupView(groupId);

    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[1], ids[2], ids[3]]);
    expect(view.kind === "thread" && view.paneLayout).toEqual({
      kind: "split",
      axis: "horizontal",
      children: [
        {
          kind: "split",
          axis: "vertical",
          children: [
            { kind: "leaf", paneId: ids[0] },
            { kind: "leaf", paneId: ids[1] },
          ],
        },
        {
          kind: "split",
          axis: "vertical",
          children: [
            { kind: "leaf", paneId: ids[2] },
            { kind: "leaf", paneId: ids[3] },
          ],
        },
      ],
    });
  });

  it.each([false, true])("restores a saved group layout with colliding slots: %s", (colliding) => {
    const project = useAppStore.getState().addProject({
      kind: "windows",
      path: "C:\\repo",
    });
    const groupId = "group-1";
    const ids = Array.from(
      { length: 4 },
      (_, index) =>
        useAppStore.getState().createThread({
          projectId: project.id,
          agentKind: "codex",
          config: { model: "m" },
          prompt: `t${index}`,
          groupId,
          groupName: "Group 1",
        }).id,
    );

    const savedLayout: PaneLayout = {
      kind: "split",
      axis: "horizontal",
      children: [
        {
          kind: "split",
          axis: "vertical",
          children: [
            { kind: "leaf", paneId: ids[0]!, ...(colliding ? { slotId: ids[1]! } : {}) },
            { kind: "leaf", paneId: ids[1]! },
          ],
        },
        {
          kind: "split",
          axis: "vertical",
          children: [
            { kind: "leaf", paneId: ids[2]! },
            { kind: "leaf", paneId: ids[3]! },
          ],
        },
      ],
    };

    useAppStore.setState((state) => ({
      ...state,
      view: { kind: "home" as const },
      groupLayouts: {
        [groupId]: {
          panes: [ids[0]!, ids[1]!, ids[2]!, ids[3]!],
          paneLayout: savedLayout,
        },
      },
    }));

    useAppStore.getState().openThread(ids[2]!);

    const view = useAppStore.getState().view;
    expect(view.kind).toBe("thread");
    expect(view.kind === "thread" && view.activeGroupId).toBe(groupId);
    expect(view.kind === "thread" && view.panes).toEqual([ids[0], ids[1], ids[2], ids[3]]);
    expect(view.kind === "thread" && view.paneLayout).toEqual(normalizePaneSlots(savedLayout));
    expect(useAppStore.getState().focusedPaneId).toBe(ids[2]);
  });

  it("adopts host updatedAt on working state and prevents local clock regression", () => {
    vi.useFakeTimers();
    const project = useAppStore.getState().addProject({
      kind: "posix",
      path: "/clock-skew",
    });
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    const thread = useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "codex",
      config: { model: "m" },
      prompt: "a",
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    // Client clock is ahead of host clock when optimistic working runs, then
    // the host thread-state delivers its authoritative updatedAt.
    vi.setSystemTime(new Date("2026-05-10T12:05:00.000Z"));
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe("2026-05-10T12:05:00.000Z");

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
      updatedAt: "2026-05-10T12:00:10.000Z",
    });
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe("2026-05-10T12:00:10.000Z");

    // Client clock behind host clock must not move updatedAt backwards on touch or legacy working.
    vi.setSystemTime(new Date("2026-05-10T11:59:00.000Z"));
    useAppStore.getState().touchThread(thread.id);
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe("2026-05-10T12:00:10.000Z");

    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    expect(useAppStore.getState().threads[0]?.updatedAt).toBe("2026-05-10T12:00:10.000Z");
    vi.useRealTimers();
  });
});
