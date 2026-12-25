/**
 * DEV-only bridge for the interactive-testing skill (CDP smoke tests).
 *
 * Exposes the renderer's Zustand stores plus a few navigation/state helpers on
 * `window.__poracodeDev` so an external CDP driver can put the UI into any
 * state — app-update phases, settings sections, panels — WITHOUT clicking
 * through real flows or waiting on real async. Some states (a live download at a
 * specific byte count) are otherwise impossible to trigger on demand.
 *
 * The whole thing is guarded by `import.meta.env.DEV`, so it is dead-code
 * eliminated from production bundles. See `.agents/skills/interactive-testing`.
 */
import { useAppStore } from "@/renderer/state/appStore";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useCommandPaletteStore } from "@/renderer/commands/commandPaletteStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePlugins } from "./state/pluginsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { useUpdateStore } from "@/renderer/state/updateStore";
import { clearFolderSelectionFixture, mockNextFolderSelection } from "./devFolderPickerFixture";

type UpdateStoreState = ReturnType<typeof useUpdateStore.getState>;

// The lazy diagnostic imports below make this module an importer of much of
// the renderer. Without a boundary here, editing any of those modules reloads
// the page through main.tsx. Accept the update and reinstall from the new module.
if (import.meta.hot) {
  import.meta.hot.accept((next) => {
    delete (globalThis as { __poracodeDev?: unknown }).__poracodeDev;
    (next as typeof import("./devBridge") | undefined)?.installDevBridge();
  });
}

export function installDevBridge(): void {
  if (!import.meta.env.DEV) return;

  const target = globalThis as unknown as { __poracodeDev?: unknown };
  if (target.__poracodeDev) return;

  target.__poracodeDev = {
    // This whole module is loaded only in DEV. Mock just the next folder result;
    // project registration and every provider procedure keep their real path.
    mockNextFolderSelection,
    clearFolderSelectionFixture,
    // Literal bundled imports work in both the frozen development renderer and
    // Vite HMR. CDP scripts must not depend on Vite's /src module URL namespace.
    loadLiveVoice: () => import("./speech/liveVoice"),
    loadHostUsage: () => import("./state/hostUsageStore"),
    loadMcpPersistence: async () =>
      (await import("./components/mcp/mcpServersMutation")).sharedSettingsServerPersistence(),
    loadBrowserAttachInbox: () => import("./state/browserAttachInbox"),
    // Inspect the real editor and document owner in frozen smoke builds. The
    // local editor configures its bundled workers before exposing Monaco.
    loadEditorDiagnostics: async () => {
      await import("./views/FileEditorOverlay/parts/FileEditorPane/parts/localMonacoEditor");
      const [monaco, lsp, files] = await Promise.all([
        import("monaco-editor"),
        import("./lsp"),
        import("./state/fileEditorStore"),
      ]);
      return { monaco, lsp, files };
    },
    // The frozen renderer has no Vite module URLs. Read the actual dispatcher
    // modules for diagnostics without installing a second listener or command.
    loadCommandDiagnostics: async () => {
      const [store, capture, registry, matcher] = await Promise.all([
        import("./commands/keybindingStore"),
        import("./commands/keybindingCapture"),
        import("./commands/registry"),
        import("./commands/keybindingMatcher"),
      ]);
      return { store, capture, registry, matcher };
    },
    // Inspect normal managed/paired bootstrap; smoke drivers must use the
    // existing store actions, never install replacement transport adapters.
    loadHostDiagnostics: async () => {
      const [loopback, rootCatalog, remoteServers] = await Promise.all([
        import("./hostTransport/loopbackHttpWsTransport"),
        import("./state/managedRootCatalog/rootCatalogStore"),
        import("./state/remoteServersStore"),
      ]);
      return { loopback, rootCatalog, remoteServers };
    },
    loadRuntimeDiagnostics: async () => import("./state/remote"),
    loadToolPresentation: () => import("./components/thread/ChatPane/parts/items/toolDisplay"),
    loadWorkflowPresentation: () =>
      import("./components/thread/ChatPane/parts/items/workflowDisplay"),
    loadThreadNavigation: () => import("./actions/threadActions"),
    /** Raw Zustand stores — call `.getState()` / `.setState()` to inspect or drive any state. */
    stores: {
      update: useUpdateStore,
      app: useAppStore,
      agentStatuses: useAgentStatusesStore,
      commandPalette: useCommandPaletteStore,
      panel: usePanelStore,
      sidebarUi: useSidebarUiStore,
      sharedSettings: useSharedSettings,
      plugins: usePlugins,
      providerUsage: useProviderUsageStore,
    },
    /** Open Settings; pass a section id (e.g. "about", "usage", "appearance") to deep-link. */
    openSettings: (section?: string) => {
      const panel = usePanelStore.getState();
      if (section) panel.openSettingsSection(section);
      else panel.openSettings();
    },
    /** Close the Settings overlay (back to the app surface). */
    closeSettings: () => usePanelStore.setState({ settingsOpen: false }),
    /** Patch the app-update store (phase / version / download progress) for screenshots. */
    setUpdate: (patch: Partial<UpdateStoreState>) => useUpdateStore.setState(patch),
    /** Reset transient driven state to a clean baseline — call before teardown. */
    reset: () => {
      clearFolderSelectionFixture();
      useCommandPaletteStore.getState().close();
      const app = useAppStore.getState();
      useAppStore.setState({
        draftContents: {},
        threadDraftContents: {},
        pendingDraftWorktreeSelections: {},
        pendingComposerSeeds: {},
        draftContentDiscardRequests: {
          ...app.draftContentDiscardRequests,
          ...Object.fromEntries(
            Object.keys(app.draftContents).map((projectId) => [projectId, true] as const),
          ),
        },
      });
      usePanelStore.setState({
        gitReviewContext: null,
        filesPanelContext: null,
        subAgentPanelOpen: false,
        browserPanelOpen: false,
        usagePanelOpen: false,
        notesPanelOpen: false,
        settingsOpen: false,
        projectSettingsId: null,
        projectSettingsSection: null,
        settingsSection: null,
        settingsAnchor: null,
        settingsMachineId: null,
        createProjectModalOpen: false,
        cloneProjectModalOpen: false,
        remoteFolderPickerConnectionKey: null,
        gitOverlayOpen: false,
        prReviewContext: null,
        pullRequestsOverlayOpen: false,
        automationsOverlayOpen: false,
        githubActionsContext: null,
        subAgentPanelContext: null,
        browserOverlayOpen: false,
        browserOverlayMaximized: false,
      });
      useUpdateStore.setState({
        phase: "idle",
        version: null,
        downloadPercent: 0,
        downloadTransferred: null,
        downloadTotal: null,
      });
    },
  };
}
