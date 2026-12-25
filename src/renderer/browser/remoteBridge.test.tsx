import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { PrWatch, PrWatchInput, PrWatchKey, ProjectNotes } from "@/shared/contracts";
import { agentStatusSchema } from "@/shared/contracts";
import { REMOTE_PROCEDURE_SPECS, pickRemoteSettings } from "@/shared/remote";
import { defaultSharedSettings } from "@/shared/settings";
import { applyDesktopSettings, resetDesktopSettings } from "./remoteSettingsSync";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { RemoteEnvironmentClient } from "@/shared/remote/clientEnvironments";
import { DEFAULT_KEYBINDINGS } from "@/shared/keybindings";
import { resolveLocalImageDisplayUrl } from "@/shared/localImageDisplay";
import { toLocalFileUrl } from "@/shared/promptContent";
import {
  admitRemoteBridgeUploadedLocalImage,
  getRemoteBridgeClient,
  getRemoteBridgeImageReadiness,
  installRemoteBridge,
  setRemoteBridgeClient,
  subscribeRemoteBridgeClient,
  subscribeRemoteBridgeImages,
} from "./remoteBridge";
import { useRemoteBridgeImageReadiness } from "./useRemoteBridgeImages";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { fetchSlashCommandCatalog } from "@/renderer/state/remoteServers/slashCommandCatalogs";
import {
  beginBrowserPresentation,
  projectBrowserPresentation,
} from "@/renderer/state/browserPresentationIntents";

describe("remote bridge", () => {
  it("projects the selected host version before notifying and clears it on disconnect", () => {
    installRemoteBridge();
    const versions: Array<string | undefined> = [];
    const unsubscribe = subscribeRemoteBridgeClient(() =>
      versions.push(window.poracode?.appVersion),
    );
    setRemoteBridgeClient({} as RemoteDesktopClient, "darwin", "first-owner", "1.8.2");
    expect(window.poracode?.appVersion).toBe("1.8.2");
    setRemoteBridgeClient({} as RemoteDesktopClient, "linux", "second-owner", "1.9.0");
    expect(window.poracode?.appVersion).toBe("1.9.0");
    setRemoteBridgeClient(null);
    expect(window.poracode?.appVersion).toBe("0.0.0");
    expect(versions).toEqual(["1.8.2", "1.9.0", "0.0.0"]);
    unsubscribe();
  });
  it("notifies subscribers after the active client changes", () => {
    const first = {} as RemoteDesktopClient;
    const second = {} as RemoteDesktopClient;
    const listener = vi.fn<() => ReturnType<typeof getRemoteBridgeClient>>(() =>
      getRemoteBridgeClient(),
    );
    const unsubscribe = subscribeRemoteBridgeClient(listener);

    setRemoteBridgeClient(first);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getRemoteBridgeClient()).toBe(first);
    setRemoteBridgeClient(first);
    expect(listener).toHaveBeenCalledTimes(1);
    setRemoteBridgeClient(second);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.results.map(({ value }) => value)).toEqual([first, second]);
    unsubscribe();
    setRemoteBridgeClient(null);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("retires browser presentation and selection intents when the owner client changes", () => {
    setRemoteBridgeClient({} as RemoteDesktopClient);
    const lease = beginBrowserPresentation({ kind: "bookmark-bar", visible: true });
    lease.dispatch();
    useBrowserPanelStore.getState().beginActivation("old-owner-tab");
    setRemoteBridgeClient({} as RemoteDesktopClient);
    expect(useBrowserPanelStore.getState().activationIntent).toBeNull();
    expect(
      projectBrowserPresentation({ tabs: [], activeTabId: null, bookmarkBarVisible: false })
        .bookmarkBarVisible,
    ).toBe(false);
    expect(lease.settle(false)).toBe(false);
  });
  afterEach(() => {
    setRemoteBridgeClient(null);
    resetDesktopSettings();
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    vi.restoreAllMocks();
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  it("refreshes used catalogs in both the browser and owning host projections", async () => {
    const endpoint = "http://browser-catalog-refresh.test/";
    const status = agentStatusSchema.parse({
      kind: "claude",
      label: "Claude",
      installed: true,
      authState: "authenticated",
      capabilities: {},
    });
    const oldCommands = [{ id: "review", label: "review" }];
    const commands = [{ id: "goal", label: "goal" }];
    await fetchSlashCommandCatalog(endpoint, "claude", async () => oldCommands);
    const agentSlashCommands = vi
      .fn<RemoteDesktopClient["agentSlashCommands"]>()
      .mockResolvedValue({ kind: "claude", commands });
    const client = {
      endpoint,
      agentStatuses: async () => ({ windows: [status], wsl: [], updatedAt: "now" }),
      agentSlashCommands,
    } as unknown as RemoteDesktopClient;
    useRemoteServersStore.setState({
      servers: [
        { desktopId: "catalog-host", label: "Host", endpoint, accessToken: "token", scopes: [] },
      ],
      runtime: {
        "catalog-host": {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: { windows: [status], wsl: [], updatedAt: "before" },
        },
      },
    });
    setRemoteBridgeClient(client);
    installRemoteBridge();
    const result = await window.poracode.refreshAgentStatuses();
    expect(result.windows[0]?.capabilities.slashCommands).toEqual(commands);
    expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities.slashCommands).toEqual(
      commands,
    );
    expect(
      useRemoteServersStore.getState().runtime["catalog-host"]?.agentStatuses?.windows[0]
        ?.capabilities.slashCommands,
    ).toEqual(commands);
    expect(agentSlashCommands.mock.calls).toEqual([["claude"]]);
  });

  it("does not install a catalog refresh after switching browser hosts", async () => {
    let resolveStatuses!: (value: { windows: []; wsl: []; updatedAt: string }) => void;
    const agentStatuses = vi.fn<RemoteDesktopClient["agentStatuses"]>(
      () => new Promise((resolve) => (resolveStatuses = resolve)),
    );
    const first = { endpoint: "http://retired-catalog-host.test/", agentStatuses };
    setRemoteBridgeClient(first as unknown as RemoteDesktopClient);
    installRemoteBridge();
    const pending = window.poracode.refreshAgentStatuses();
    await vi.waitFor(() => expect(agentStatuses).toHaveBeenCalledOnce());
    setRemoteBridgeClient({ endpoint: "http://new-catalog-host.test/" } as RemoteDesktopClient);
    const previous = useAgentStatusesStore.getState().agentStatuses;
    resolveStatuses({ windows: [], wsl: [], updatedAt: "retired" });
    await pending;
    expect(useAgentStatusesStore.getState().agentStatuses).toBe(previous);
  });

  it("performs a real usage refresh through the generic host procedure and preserves its payload", async () => {
    const callRemoteProcedure = vi
      .fn<RemoteDesktopClient["callRemoteProcedure"]>()
      .mockResolvedValue({ snapshots: [], fromCache: false });
    const providerUsage = vi.fn<RemoteDesktopClient["providerUsage"]>();
    setRemoteBridgeClient({ callRemoteProcedure, providerUsage } as unknown as RemoteDesktopClient);
    installRemoteBridge();
    const payload = { providerIds: ["provider:profile"], force: true };
    await window.poracode!.getProviderUsage(payload);
    await window.poracode!.refreshProviderUsage(payload);
    expect(callRemoteProcedure.mock.calls).toEqual([
      ["getProviderUsage", payload],
      ["refreshProviderUsage", payload],
    ]);
    expect(providerUsage).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "honors independent preference writes while preserving the default host sync (%s)",
    async (writeThrough) => {
      const initial = pickRemoteSettings(defaultSharedSettings);
      const updateSettings = vi
        .fn<RemoteDesktopClient["updateSettings"]>()
        .mockResolvedValue(initial);
      setRemoteBridgeClient({ updateSettings } as unknown as RemoteDesktopClient);
      installRemoteBridge(writeThrough ? {} : { hostSettingsWriteThrough: false });
      applyDesktopSettings(initial);
      await window.poracode!.setSharedSettings({
        ...defaultSharedSettings,
        enabledMcpServers: { chrome: true },
      });
      expect(updateSettings.mock.calls).toEqual(
        writeThrough ? [[{ enabledMcpServers: { chrome: true } }]] : [],
      );
    },
  );

  it("publishes a fetched attachment blob to the thumbnail and lightbox resolver", async () => {
    const createDescriptor = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const revoke = vi.fn<(url: string) => void>();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn<(blob: Blob) => string>(() => "blob:attachment-preview"),
    });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
    try {
      const fetchTicketedImageBytes = vi.fn<RemoteDesktopClient["fetchTicketedImageBytes"]>(
        async () => ({
          bytes: new Uint8Array([137, 80, 78, 71]),
          contentType: "image/png",
        }),
      );
      setRemoteBridgeClient(
        { fetchTicketedImageBytes } as unknown as RemoteDesktopClient,
        "darwin",
      );
      const path = "/tmp/attachment.png";
      const readiness = getRemoteBridgeImageReadiness();
      expect(readiness?.resolvePath(path)).toBe("");
      readiness?.requestPath(path);
      await vi.waitFor(() => expect(readiness?.resolvePath(path)).toBe("blob:attachment-preview"));
      expect(fetchTicketedImageBytes).toHaveBeenCalledTimes(1);
      expect(resolveLocalImageDisplayUrl(toLocalFileUrl(path))).toBe("blob:attachment-preview");
      const changes = vi.fn<() => void>();
      const unsubscribe = subscribeRemoteBridgeImages(changes);
      setRemoteBridgeClient(null);
      expect(revoke).toHaveBeenCalledWith("blob:attachment-preview");
      expect(changes).toHaveBeenCalledOnce();
      unsubscribe();
    } finally {
      if (createDescriptor) Object.defineProperty(URL, "createObjectURL", createDescriptor);
      else Reflect.deleteProperty(URL, "createObjectURL");
      if (revokeDescriptor) Object.defineProperty(URL, "revokeObjectURL", revokeDescriptor);
      else Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("rebinds mounted image consumers when the browser connection changes", () => {
    const { result, unmount } = renderHook(useRemoteBridgeImageReadiness);
    expect(result.current).toBeUndefined();
    act(() => setRemoteBridgeClient({} as RemoteDesktopClient, "darwin"));
    const first = result.current;
    expect(first).toBeDefined();
    act(() => setRemoteBridgeClient(null));
    expect(result.current).toBeUndefined();
    act(() => setRemoteBridgeClient({} as RemoteDesktopClient, "darwin"));
    expect(result.current).toBeDefined();
    expect(result.current).not.toBe(first);
    unmount();
  });

  it("uploads browser-selected files and returns paired-desktop paths", async () => {
    const uploadAttachmentBlob = vi.fn<
      (input: { threadId: string; fileName: string; blob: Blob }) => Promise<string>
    >(async () => "C:\\attachments\\notes.md");
    setRemoteBridgeClient({ uploadAttachmentBlob } as unknown as RemoteDesktopClient, "win32");
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    installRemoteBridge();
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      const file = new File(["hello"], "notes.md", { type: "text/markdown" });
      Object.defineProperty(this, "files", { configurable: true, value: [file] });
      this.dispatchEvent(new Event("change"));
    });

    await expect(window.poracode.pickFiles({ attachmentThreadId: "thread-1" })).resolves.toEqual([
      "C:\\attachments\\notes.md",
    ]);
    expect(uploadAttachmentBlob).toHaveBeenCalledTimes(1);
    const input = uploadAttachmentBlob.mock.calls[0]?.[0];
    if (!input) throw new Error("missing upload input");
    expect(input.threadId).toBe("thread-1");
    expect(input.fileName).toBe("notes.md");
    expect(new Uint8Array(await input.blob.arrayBuffer())).toEqual(
      new Uint8Array([104, 101, 108, 108, 111]),
    );
  });

  it("leaves unavailable optional bridge metadata undefined", () => {
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    installRemoteBridge();

    expect(window.poracode.homeDir).toBeUndefined();
    expect(window.poracode.windowKind).toBe("main");
    expect(window.poracode.onRemoteAccessPairingChanged(() => undefined)).toBeTypeOf("function");
    expect(window.poracode.onQuickComposerSubmit(() => undefined)).toBeTypeOf("function");
    expect(window.poracode.onQuickComposerDismissRequested(() => undefined)).toBeTypeOf("function");
    expect(window.poracode.onQuickComposerShown(() => undefined)).toBeTypeOf("function");
  });

  it("tracks the paired desktop platform after bridge installation", () => {
    setRemoteBridgeClient({} as RemoteDesktopClient, "darwin");
    installRemoteBridge();
    expect(window.poracode.platform).toBe("darwin");

    setRemoteBridgeClient({} as RemoteDesktopClient, "win32");
    expect(window.poracode.platform).toBe("win32");
  });

  it("persists browser-local keybindings without a desktop RPC", async () => {
    installRemoteBridge();

    await expect(window.poracode.getKeybindings()).resolves.toEqual({
      path: "browser-storage://keybindings.json",
      file: DEFAULT_KEYBINDINGS,
    });
    const file = {
      version: 1 as const,
      keybindings: [{ command: "settings.open", key: "Ctrl+Alt+," }],
    };
    await expect(window.poracode.setKeybindings(file)).resolves.toEqual({
      path: "browser-storage://keybindings.json",
      file,
    });
    await expect(window.poracode.getKeybindings()).resolves.toEqual({
      path: "browser-storage://keybindings.json",
      file,
    });
  });

  it("migrates saved browser thread-search chords and removals into editable Search bindings", async () => {
    const storageKey = "poracode.browser.keybindings.v1";
    const custom = {
      command: "thread.search.open",
      key: "Ctrl+Alt+G",
      mac: "Meta+Alt+G",
      windows: "Ctrl+Shift+G",
      linux: "Ctrl+Alt+Shift+G",
      when: "hasProject",
      args: { source: "custom" },
    };
    const unrelated = { command: "settings.open", key: "Ctrl+Alt+," };
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        keybindings: [custom, { command: "thread.search.open" }, unrelated],
      }),
    );
    try {
      installRemoteBridge();
      const migrated = {
        version: 1 as const,
        keybindings: [
          { ...custom, command: "palette.open" },
          { command: "palette.open" },
          unrelated,
        ],
      };
      await expect(window.poracode.getKeybindings()).resolves.toMatchObject({ file: migrated });
      expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual(migrated);
      await window.poracode.setKeybindings({ version: 1, keybindings: [unrelated] });
      await expect(window.poracode.getKeybindings()).resolves.toMatchObject({
        file: { version: 1, keybindings: [unrelated] },
      });
    } finally {
      window.localStorage.removeItem(storageKey);
    }
  });

  it("preserves an unknown future browser keymap instead of migrating its bytes", async () => {
    const storageKey = "poracode.browser.keybindings.v1";
    const future = JSON.stringify({ version: 2, keybindings: [{ command: "thread.search.open" }] });
    window.localStorage.setItem(storageKey, future);
    try {
      installRemoteBridge();
      await window.poracode.getKeybindings();
      expect(window.localStorage.getItem(storageKey)).toBe(future);
    } finally {
      window.localStorage.removeItem(storageKey);
    }
  });

  it("defers startup schedule reads until the paired client is ready", async () => {
    const schedules = vi.fn<RemoteDesktopClient["schedules"]>(async () => []);
    installRemoteBridge();

    const request = window.poracode.getSchedules();
    const settled = vi.fn<() => void>();
    void request.then(settled);
    await Promise.resolve();

    expect(settled).not.toHaveBeenCalled();

    setRemoteBridgeClient({ schedules } as unknown as RemoteDesktopClient, "win32");

    await expect(request).resolves.toEqual([]);
    expect(schedules).toHaveBeenCalledOnce();
  });

  it("forwards project notes to the paired desktop", async () => {
    const notes: ProjectNotes = {
      projectId: "project-1",
      doc: null,
      todos: [],
      updatedAt: "2026-07-23T00:00:00.000Z",
    };
    const projectNotes = vi.fn<(projectId: string) => Promise<ProjectNotes | null>>(
      async () => notes,
    );
    const setProjectNotes = vi.fn<(next: ProjectNotes) => Promise<void>>(async () => undefined);
    setRemoteBridgeClient(
      { projectNotes, setProjectNotes } as unknown as RemoteDesktopClient,
      "darwin",
    );
    installRemoteBridge();

    await expect(window.poracode.dbGetProjectNotes("project-1")).resolves.toEqual(notes);
    await expect(window.poracode.dbSetProjectNotes(notes)).resolves.toBeUndefined();
    expect(projectNotes).toHaveBeenCalledWith("project-1");
    expect(setProjectNotes).toHaveBeenCalledWith(notes);
  });

  it("forwards every shared remote procedure through the generic client route", async () => {
    const callRemoteProcedure = vi.fn<(procedure: string, payload: unknown) => Promise<string>>(
      async (procedure) => procedure,
    );
    setRemoteBridgeClient({ callRemoteProcedure } as unknown as RemoteDesktopClient, "linux");
    installRemoteBridge();
    const bridge = window.poracode as unknown as Record<
      string,
      (payload: unknown) => Promise<unknown>
    >;

    // V6 B.2 made the db* mirrors remote-routable, but the BROWSER bridge
    // deliberately serves runtime/thread hydration from the local sync cache
    // (the selected thread's tail arrives with its snapshot) and browser app
    // state from createDbStorage — those overrides are asserted by their own
    // tests, so the generic-route sweep skips them. Agent refresh also has a
    // dedicated override that hydrates both the browser and host projections.
    const locallyServiced = new Set([
      "dbGetThreadsPage",
      "readTerminalScrollback",
      "refreshAgentStatuses",
    ]);
    const forwarded = Object.keys(REMOTE_PROCEDURE_SPECS).filter(
      (procedure) => !locallyServiced.has(procedure),
    );
    for (const procedure of forwarded) {
      await expect(bridge[procedure]?.({ procedure })).resolves.toBe(procedure);
    }
    expect(callRemoteProcedure.mock.calls).toEqual(
      forwarded.map((procedure) => [procedure, { procedure }]),
    );
  });

  it("refuses the unbounded transcript read instead of serving empty data as success (R1)", async () => {
    setRemoteBridgeClient({} as unknown as RemoteDesktopClient, "linux");
    installRemoteBridge();
    await expect(window.poracode.dbGetThreadRuntimeItems("t1")).rejects.toThrow(
      /not available in a remote session/u,
    );
  });

  it("forwards the bounded thread-history reads through the adapter client (R1)", async () => {
    const latestThreadGoalItem = vi.fn<(threadId: string) => Promise<unknown>>(async () => null);
    const threadCompletedTurns = vi.fn<(threadId: string) => Promise<unknown>>(async () => []);
    const threadContextUsage = vi.fn<(threadId: string) => Promise<unknown>>(async () => null);
    setRemoteBridgeClient(
      {
        latestThreadGoalItem,
        threadCompletedTurns,
        threadContextUsage,
      } as unknown as RemoteDesktopClient,
      "linux",
    );
    installRemoteBridge();

    await expect(window.poracode.dbGetLatestThreadGoalItem({ threadId: "t1" })).resolves.toBeNull();
    await expect(window.poracode.dbGetThreadCompletedTurns("t1")).resolves.toEqual([]);
    await expect(window.poracode.dbGetThreadContextUsage("t1")).resolves.toBeNull();
    expect(latestThreadGoalItem).toHaveBeenCalledWith("t1");
    expect(threadCompletedTurns).toHaveBeenCalledWith("t1");
    expect(threadContextUsage).toHaveBeenCalledWith("t1");
  });

  it("forwards PR automation to the paired desktop", async () => {
    const watch: PrWatch = {
      projectId: "project-1",
      prNumber: 42,
      headBranch: "feature/mobile",
      watchEnabled: true,
      autoMerge: true,
      agentKind: "codex",
      config: { model: "gpt-5.6-sol" },
      lastCommentCursor: null,
      lastReviewCommentCursor: null,
      lastReviewCursor: null,
      lastCheckKey: null,
      activeThreadId: null,
      lastError: null,
      blockedReason: null,
    };
    const getPrWatch = vi.fn<(input: PrWatchKey) => Promise<PrWatch | null>>(async () => watch);
    const checkPrWatch = vi.fn<(input: PrWatchKey) => Promise<void>>(async () => undefined);
    const upsertPrWatch = vi.fn<(input: PrWatchInput) => Promise<PrWatch>>(async () => watch);
    const deletePrWatch = vi.fn<(input: PrWatchKey) => Promise<void>>(async () => undefined);
    setRemoteBridgeClient(
      { getPrWatch, checkPrWatch, upsertPrWatch, deletePrWatch } as unknown as RemoteDesktopClient,
      "darwin",
    );
    installRemoteBridge();

    const key = { projectId: "project-1", prNumber: 42 };
    const input: PrWatchInput = {
      ...key,
      headBranch: "feature/mobile",
      watchEnabled: true,
      autoMerge: true,
      agentKind: "codex",
      config: { model: "gpt-5.6-sol" },
    };
    await expect(window.poracode.getPrWatch(key)).resolves.toEqual(watch);
    await expect(window.poracode.checkPrWatch(key)).resolves.toBeUndefined();
    await expect(window.poracode.upsertPrWatch(input)).resolves.toEqual(watch);
    await expect(window.poracode.deletePrWatch(key)).resolves.toBeUndefined();
    expect(getPrWatch).toHaveBeenCalledWith(key);
    expect(checkPrWatch).toHaveBeenCalledWith(key);
    expect(upsertPrWatch).toHaveBeenCalledWith(input);
    expect(deletePrWatch).toHaveBeenCalledWith(key);
  });

  it("closes bridge-started shells through the shell endpoint", async () => {
    const startShell = vi.fn<RemoteDesktopClient["startShell"]>(async () => undefined);
    const closeShell = vi.fn<RemoteDesktopClient["closeShell"]>(async () => undefined);
    const closeThread = vi.fn<RemoteDesktopClient["closeThread"]>(async () => undefined);
    setRemoteBridgeClient(
      { startShell, closeShell, closeThread } as unknown as RemoteDesktopClient,
      "linux",
    );
    installRemoteBridge();

    await window.poracode.startShell({
      shellId: "shell-1",
      projectLocation: { kind: "posix", path: "/repo" },
    });
    await window.poracode.closeThread({ threadId: "shell-1" });
    await window.poracode.closeThread({ threadId: "thread-1" });

    expect(closeShell).toHaveBeenCalledWith({ threadId: "shell-1" });
    expect(closeThread).toHaveBeenCalledWith("thread-1");
  });

  it("keeps shell ownership when a close fails so retry uses the shell endpoint", async () => {
    const startShell = vi.fn<RemoteDesktopClient["startShell"]>(async () => undefined);
    const closeShell = vi
      .fn<RemoteDesktopClient["closeShell"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    const closeThread = vi.fn<RemoteDesktopClient["closeThread"]>(async () => undefined);
    setRemoteBridgeClient(
      { startShell, closeShell, closeThread } as unknown as RemoteDesktopClient,
      "linux",
    );
    installRemoteBridge();

    await window.poracode.startShell({
      shellId: "shell-1",
      projectLocation: { kind: "posix", path: "/repo" },
    });
    await expect(window.poracode.closeThread({ threadId: "shell-1" })).rejects.toThrow("offline");
    await expect(window.poracode.closeThread({ threadId: "shell-1" })).resolves.toBeUndefined();

    expect(closeShell).toHaveBeenCalledTimes(2);
    expect(closeThread).not.toHaveBeenCalled();
  });

  it("forwards admitted uploaded local images to a bound RemoteEnvironmentClient", async () => {
    const envClient = Object.create(RemoteEnvironmentClient.prototype) as RemoteEnvironmentClient;
    const admit = vi
      .fn<RemoteEnvironmentClient["admitUploadedLocalImage"]>()
      .mockResolvedValue(undefined);
    envClient.admitUploadedLocalImage = admit;
    envClient.fetchTicketedImageBytes = vi.fn<RemoteDesktopClient["fetchTicketedImageBytes"]>();
    envClient.localImageUrl = () => "";
    envClient.imageRefUrl = () => "";

    setRemoteBridgeClient(envClient);
    try {
      const image = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
      await admitRemoteBridgeUploadedLocalImage(envClient, "/env/upload.png", image);
      expect(admit).toHaveBeenCalledExactlyOnceWith("/env/upload.png", image);
    } finally {
      setRemoteBridgeClient(null);
    }
  });

  it("checks live host browserState before creating an ifEmpty tab when local mirror is empty", async () => {
    installRemoteBridge();
    const existingTab = {
      tabId: "host-tab-1",
      url: "https://example.com/from-desktop",
      title: "From Desktop",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    const browserState = vi
      .fn<RemoteDesktopClient["browserState"]>()
      .mockResolvedValue({ tabs: [existingTab], activeTabId: existingTab.tabId });
    const browserCommand = vi.fn<RemoteDesktopClient["browserCommand"]>();
    const client = {
      browserState,
      browserCommand,
    } as unknown as RemoteDesktopClient;
    setRemoteBridgeClient(client);
    useBrowserPanelStore.setState({
      initialized: true,
      tabs: [],
      residentTabs: [],
      activeTabId: null,
    });

    const result = await window.poracode!.browserCreateTab({
      url: "https://duckduckgo.com",
      activate: true,
      ifEmpty: true,
    });

    expect(result.tabId).toBe(existingTab.tabId);
    expect(browserState).toHaveBeenCalledOnce();
    expect(browserCommand).not.toHaveBeenCalled();
    expect(useBrowserPanelStore.getState().tabs).toEqual([existingTab]);
  });
});
