// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler, type ProfilerOnRenderCallback } from "react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { buildCommandRegistry } from "@/renderer/commands/registry";
import { useProjectTreeStore } from "@/renderer/state/projectTreeStore";

const layout = vi.hoisted(() => ({ compact: false }));

const bridge = vi.hoisted(() => ({
  listProjectTree: vi.fn<() => Promise<{ directoryPath: string; entries: unknown[] }>>(),
  searchProjectTree: vi.fn<() => Promise<{ entries: unknown[] }>>(),
  readProjectFile: vi.fn<() => Promise<unknown>>(),
  writeProjectFile: vi.fn<() => Promise<{ modifiedAtMs: number }>>(),
}));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isMac: () => false,
  isWindows: () => false,
}));

vi.mock("./parts/FileEditorPane/parts/localMonacoEditor", () => ({
  default: () => <div data-testid="monaco-editor" />,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (opts: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index,
        key: index,
        start: index * 24,
        size: 24,
        end: index * 24 + 24,
      })),
    getTotalSize: () => opts.count * 24,
    measureElement: () => undefined,
  }),
}));

import { FileEditorOverlay } from "./FileEditorOverlay";

const rootContext = {
  projectId: "project-1",
  projectName: "Poracode",
  projectLocation: { kind: "windows" as const, path: "C:\\repo" },
  rootLabel: "Poracode",
};

const backgroundBuffer = {
  path: "background.txt",
  status: "ready" as const,
  modifiedAtMs: 1,
  content: "unsaved",
  savedContent: "saved",
  lineEnding: "lf" as const,
  hasBom: false,
  isDirty: true,
  isLoading: false,
};

describe("FileEditorOverlay", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn<() => void>();
    layout.compact = false;
    bridge.listProjectTree.mockReset().mockResolvedValue({
      directoryPath: "",
      entries: [{ name: "README.md", path: "README.md", type: "file" }],
    });
    bridge.searchProjectTree.mockReset().mockResolvedValue({ entries: [] });
    bridge.readProjectFile.mockReset().mockResolvedValue({
      path: "README.md",
      status: "ready",
      content: "# Hello",
      modifiedAtMs: 1,
      lineEnding: "lf",
      hasBom: false,
    });
    bridge.writeProjectFile.mockReset().mockResolvedValue({ modifiedAtMs: 2 });
    useFileEditorStore.setState({
      rootContext,
      overlayMode: "fullscreen",
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      refreshToken: 0,
      pendingReveal: null,
    });
    useProjectTreeStore.getState().resetForRoot("project-1:");
  });

  it("navigates the project tree and editor as compact pages", async () => {
    layout.compact = true;

    render(<FileEditorOverlay onClose={() => {}} />);

    const main = screen.getByRole("main");
    expect(within(main).getByPlaceholderText("Search files")).toBeInTheDocument();
    expect(within(main).queryByTestId("monaco-editor")).not.toBeInTheDocument();
    expect(await within(main).findByText("README.md")).toBeInTheDocument();
    expect(bridge.listProjectTree).toHaveBeenCalledTimes(1);

    fireEvent.click(within(main).getByText("README.md"));
    await waitFor(() => {
      expect(within(main).getByTestId("monaco-editor")).toBeInTheDocument();
    });
    expect(within(main).queryByPlaceholderText("Search files")).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Editor tabs" })).not.toBeInTheDocument();

    const save = screen.getByRole("button", { name: "Save" });
    expect(save.closest("[data-poracode-mobile-page-header-actions]")).not.toBeNull();
    expect(save).toBeDisabled();

    const preview = screen.getByRole("button", { name: "Show preview" });
    expect(preview.closest('[data-poracode-mobile-page-bottom-action$=":left"]')).not.toBeNull();
    fireEvent.click(preview);
    expect(screen.getByRole("button", { name: "Show source" })).toBeInTheDocument();

    useFileEditorStore.getState().updateBuffer("README.md", "# Updated");
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(bridge.writeProjectFile).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(within(main).getByPlaceholderText("Search files")).toBeInTheDocument();
    expect(within(main).queryByTestId("monaco-editor")).not.toBeInTheDocument();
  });

  it("does not commit the editor shell for background buffer edits", async () => {
    useFileEditorStore.setState({ buffers: { "background.txt": backgroundBuffer } });
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    render(
      <Profiler id="editor" onRender={onRender}>
        <FileEditorOverlay onClose={() => {}} />
      </Profiler>,
    );
    await screen.findByText("README.md");
    await act(async () => {});
    onRender.mockClear();
    for (let index = 0; index < 30; index++) {
      act(() => useFileEditorStore.getState().updateBuffer("background.txt", `edit ${index}`));
    }
    expect(useFileEditorStore.getState().buffers["background.txt"]?.content).toBe("edit 29");
    expect(onRender).not.toHaveBeenCalled();
  });

  it.each([false, true])("checks current unsaved buffers when closing (compact=%s)", (compact) => {
    layout.compact = compact;
    const onClose = vi.fn<() => void>();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      render(<FileEditorOverlay onClose={onClose} />);
      act(() => useFileEditorStore.setState({ buffers: { "background.txt": backgroundBuffer } }));
      fireEvent.click(screen.getByRole("button", { name: "Return to app" }));
      expect(confirm).toHaveBeenCalledExactlyOnceWith("Discard unsaved editor changes?");
      expect(onClose).not.toHaveBeenCalled();
      expect(useFileEditorStore.getState().buffers["background.txt"]?.content).toBe("unsaved");
      confirm.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: "Return to app" }));
      expect(onClose).toHaveBeenCalledOnce();
      act(() =>
        useFileEditorStore.setState({
          buffers: { "background.txt": { ...backgroundBuffer, isDirty: false } },
        }),
      );
      confirm.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Return to app" }));
      expect(confirm).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      confirm.mockRestore();
    }
  });

  it.each([false, true])(
    "opens a remote project file through its host-owned tree (compact=%s)",
    async (compact) => {
      layout.compact = compact;
      useFileEditorStore
        .getState()
        .setRootContext({ ...rootContext, remoteServerId: "paired-host" });
      useFileEditorStore.getState().setOverlayMode("fullscreen");
      render(<FileEditorOverlay onClose={() => {}} />);

      const file = await screen.findByText("README.md");
      expect(bridge.listProjectTree).toHaveBeenCalledWith({
        projectLocation: { ...rootContext.projectLocation, remoteServerId: "paired-host" },
        directoryPath: "",
      });
      fireEvent.click(file);
      await waitFor(() => expect(screen.getByTestId("monaco-editor")).toBeInTheDocument());
      expect(bridge.readProjectFile).toHaveBeenCalledWith({
        projectLocation: { ...rootContext.projectLocation, remoteServerId: "paired-host" },
        path: "README.md",
      });
      if (compact) {
        fireEvent.click(screen.getByRole("button", { name: "Back" }));
      }
      expect(Boolean(screen.queryByTestId("monaco-editor"))).toBe(!compact);
      expect(screen.getByRole("button", { name: "README.md" })).toBeInTheDocument();
      expect(screen.getByPlaceholderText("Search files")).toBeInTheDocument();
    },
  );

  it.each([false, true])(
    "waits for file content before offering an editor (compact=%s)",
    async (compact) => {
      layout.compact = compact;
      const pending = Promise.withResolvers<unknown>();
      bridge.readProjectFile.mockReturnValueOnce(pending.promise);
      let opening: Promise<unknown> | undefined;
      act(() => {
        opening = useFileEditorStore.getState().openFile("README.md", "fullscreen");
      });
      render(<FileEditorOverlay onClose={() => {}} />);
      expect(screen.queryByTestId("monaco-editor")).not.toBeInTheDocument();
      expect(screen.getByText("Loading editor…")).toBeInTheDocument();
      act(() => useFileEditorStore.getState().updateBuffer("README.md", "stale editor callback"));
      expect(useFileEditorStore.getState().buffers["README.md"]?.content).toBe("");
      await act(async () => {
        pending.resolve({
          path: "README.md",
          status: "ready",
          content: "# Loaded",
          modifiedAtMs: 8,
        });
        await opening;
      });
      expect(screen.getByTestId("monaco-editor")).toBeInTheDocument();
      expect(useFileEditorStore.getState().buffers["README.md"]).toMatchObject({
        content: "# Loaded",
        savedContent: "# Loaded",
        modifiedAtMs: 8,
        isLoading: false,
      });
    },
  );

  it("drives the markdown preview toggle through the store shared with the keybinding", async () => {
    const view = render(<FileEditorOverlay onClose={() => {}} />);

    // Desktop layout: the project tree sits in the sidebar, outside `main`.
    fireEvent.click(await screen.findByText("README.md"));
    await waitFor(() => {
      expect(screen.getByTestId("monaco-editor")).toBeInTheDocument();
    });

    // The toolbar eye button writes the same store flag the command toggles.
    fireEvent.click(screen.getByRole("button", { name: "Show preview" }));
    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("README.md");
    expect(screen.getByRole("button", { name: "Show source" })).toBeInTheDocument();

    // Running editor.toggle-markdown-preview — what the Ctrl+Shift+V binding
    // dispatches — flips the shared flag back, and the button follows it.
    const command = buildCommandRegistry().find(
      (item) => item.id === "editor.toggle-markdown-preview",
    );
    expect(command).toBeDefined();
    act(() => {
      void command?.run();
    });

    expect(useFileEditorStore.getState().markdownPreviewPath).toBeNull();
    expect(screen.getByRole("button", { name: "Show preview" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show source" })).not.toBeInTheDocument();

    // A fresh mount derives from the store instead of restarting locally, so
    // the preview survives unmount/remount and the first toggle still flips.
    act(() => {
      void command?.run();
    });
    view.unmount();
    render(<FileEditorOverlay onClose={() => {}} />);

    expect(useFileEditorStore.getState().markdownPreviewPath).toBe("README.md");
    expect(screen.getByRole("button", { name: "Show source" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show source" }));
    expect(useFileEditorStore.getState().markdownPreviewPath).toBeNull();
    expect(screen.getByRole("button", { name: "Show preview" })).toBeInTheDocument();
  });
});
