import { act, fireEvent, screen } from "@testing-library/react";
import { THEME_SPECS } from "@/renderer/theme/themePresets";
import * as terminalColors from "./terminalColors";
import { createRef } from "react";
import { WebglAddon } from "@xterm/addon-webgl";
import { ImageAddon } from "@xterm/addon-image";
import { ProgramStatusAddon, type IProgramStatusRecord } from "@xterm/addon-program-status";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { resizeTerminalPayloadSchema, type TerminalSize } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import type { TerminalFeedListener } from "@/shared/remote/terminalFeed";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { RemoteTerminalWatchResultReady } from "@/shared/remote/protocol";
import { sendTerminalInput } from "./terminalInputQueue";
import * as terminalRouting from "@/renderer/remoteProcedureRouter";
import {
  resetRemoteTerminalFeed,
  setRemoteTerminalSocketSender,
} from "@/renderer/state/remoteTerminalFeed";
import { MAX_TERMINAL_WRITE_BUFFER_UNITS } from "./terminalWriteQueue";
// ── Hoisted state shared between mock factories and test code ────
const { state } = vi.hoisted(() => ({
  state: {
    terminal: null as null | Record<string, ReturnType<typeof vi.fn>>,
    terminalOptions: null as null | Record<string, unknown>,
    fitSize: null as null | { cols: number; rows: number },
    eventListeners: [] as Array<(e: SupervisorEvent) => void>,
    isMac: false,
    inputHost: {},
    interestContinuous: false,
    interestRelease: vi.fn<() => void>(),
    interestReady: Promise.resolve(),
    /** Every terminal.write call, in order. */
    writeLog: [] as Array<{ data: string; hasCallback: boolean }>,
    /** Write callbacks pending their simulated parse completion (FIFO). */
    pendingWriteCallbacks: [] as Array<() => void>,
    /** Parser handlers registered through terminal.parser. */
    parserHandlers: [] as Array<{
      kind: "csi" | "osc" | "dcs";
      id: unknown;
      callback: (...args: never[]) => boolean;
    }>,
    bridge: {
      readTerminalScrollback: vi.fn<() => Promise<string>>().mockResolvedValue(""),
      readTerminalSnapshot: vi.fn<() => Promise<null>>().mockResolvedValue(null),
      writeTerminal: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      resizeTerminal: vi.fn<(input: unknown) => Promise<void>>().mockResolvedValue(undefined),
      openExternal: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      openExternalNative: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      onSupervisorEvent: vi.fn<(listener: (e: SupervisorEvent) => void) => () => void>(),
    },
  },
}));

// ── xterm mocks ──────────────────────────────────────────────────
vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    focus = vi.fn<() => void>();
    open = vi.fn<(element: Element) => void>();
    loadAddon = vi.fn<(addon: unknown) => void>();
    write = vi.fn<(data: string, callback?: () => void) => void>((data, callback) => {
      state.writeLog.push({ data, hasCallback: callback !== undefined });
      if (callback) {
        state.pendingWriteCallbacks.push(callback);
      }
    });
    reset = vi.fn<() => void>();
    dispose = vi.fn<() => void>();
    resize = vi.fn<(cols: number, rows: number) => void>((cols, rows) => {
      this.cols = cols;
      this.rows = rows;
    });
    parser = {
      registerCsiHandler: vi.fn<
        (id: unknown, callback: (...args: never[]) => boolean) => { dispose: () => void }
      >((id, callback) => {
        state.parserHandlers.push({ kind: "csi", id, callback });
        return { dispose: vi.fn<() => void>() };
      }),
      registerOscHandler: vi.fn<
        (id: unknown, callback: (...args: never[]) => boolean) => { dispose: () => void }
      >((id, callback) => {
        state.parserHandlers.push({ kind: "osc", id, callback });
        return { dispose: vi.fn<() => void>() };
      }),
      registerDcsHandler: vi.fn<
        (id: unknown, callback: (...args: never[]) => boolean) => { dispose: () => void }
      >((id, callback) => {
        state.parserHandlers.push({ kind: "dcs", id, callback });
        return { dispose: vi.fn<() => void>() };
      }),
      registerApcHandler: vi.fn<
        (id: unknown, callback: (...args: never[]) => boolean) => { dispose: () => void }
      >(() => ({ dispose: vi.fn<() => void>() })),
    };
    onData = vi.fn<(handler: (data: string) => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    onWriteParsed = vi.fn<(handler: () => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    onBell = vi.fn<(handler: () => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    onTitleChange = vi.fn<(handler: (title: string) => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    onScroll = vi.fn<(handler: () => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    onSelectionChange = vi.fn<(handler: () => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    hasSelection = vi.fn<() => boolean>(() => false);
    getSelection = vi.fn<() => string>(() => "");
    clearSelection = vi.fn<() => void>();
    scrollToBottom = vi.fn<() => void>();
    refresh = vi.fn<(start: number, end: number) => void>();
    registerLinkProvider = vi
      .fn<() => { dispose: () => void }>()
      .mockReturnValue({ dispose: vi.fn<() => void>() });
    attachCustomKeyEventHandler = vi.fn<(handler: (event: KeyboardEvent) => boolean) => void>();
    unicode = { activeVersion: "6" };
    buffer = { active: { baseY: 0, viewportY: 0 }, normal: { length: 0 } };
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    constructor(options: Record<string, unknown>) {
      this.options = options;
      state.terminal = this as unknown as Record<string, ReturnType<typeof vi.fn>>;
      state.terminalOptions = options;
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit = vi.fn<() => void>(() => {
      if (state.terminal && state.fitSize) {
        Object.assign(state.terminal, state.fitSize);
      }
    });
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class MockUnicode11Addon {},
}));

vi.mock("@xterm/addon-image", () => ({
  ImageAddon: class MockImageAddon {},
}));

vi.mock("@xterm/addon-clipboard", () => ({
  ClipboardAddon: class MockClipboardAddon {},
}));

vi.mock("@xterm/addon-program-status", () => ({
  ProgramStatusAddon: class MockProgramStatusAddon {
    records: ReadonlyArray<IProgramStatusRecord> = [];
    onChange = vi.fn<
      (listener: (records: ReadonlyArray<IProgramStatusRecord>) => void) => { dispose(): void }
    >(() => ({ dispose: vi.fn<() => void>() }));
    clear = vi.fn<() => void>();
    processExited = vi.fn<() => void>();
  },
}));

vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class MockSearchAddon {
    onDidChangeResults() {
      return { dispose() {} };
    }
    findNext() {
      return false;
    }
    findPrevious() {
      return false;
    }
    clearDecorations() {}
  },
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class MockWebglAddon {
    onContextLoss = vi.fn<(handler: () => void) => { dispose: () => void }>(() => ({
      dispose: vi.fn<() => void>(),
    }));
    dispose = vi.fn<() => void>();
  },
}));

// Status-banner timing has its own suite; these tests assert which status a
// feed state produces, so connecting statuses show without the grace window.
vi.mock("./terminalFeedStatusGrace", () => ({ TERMINAL_FEED_STATUS_GRACE_MS: 0 }));

vi.mock("./TerminalLinkProvider", () => ({
  TerminalLinkProvider: class MockTerminalLinkProvider {},
}));

vi.mock("./terminalProjectFileLinks", () => ({
  createTerminalFileLinkSource: () => ({ findRefs: () => [], activate: () => undefined }),
}));

// ── bridge mock ──────────────────────────────────────────────────
state.bridge.onSupervisorEvent.mockImplementation((listener: (e: SupervisorEvent) => void) => {
  state.eventListeners.push(listener);
  return () => {
    state.eventListeners = state.eventListeners.filter((l) => l !== listener);
  };
});

vi.mock("../../bridge", () => ({ readBridge: () => state.bridge, isMac: () => state.isMac }));
vi.mock("@/renderer/clientRuntime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/clientRuntime")>();
  return { ...actual, readClientRuntime: () => ({ procedures: state.inputHost }) };
});
vi.mock("../ui/provider", () => ({ useResolvedAppearance: () => "dark" }));
vi.mock("@/renderer/state/rendererEventInterests", () => ({
  retainRendererEventInterest: () => ({
    ready: state.interestReady,
    continuous: state.interestContinuous,
    release: state.interestRelease,
  }),
}));

import { useThreadOutputStore } from "@/renderer/state/threadOutputStore";
import { resetXtermInstanceCacheForTests } from "./xtermInstanceCache";
import { XTermSurface, type XTermSurfaceHandle } from "./XTermSurface";
import { useAppStore } from "@/renderer/state/appStore";
import { AgentTerminalHost } from "./AgentTerminalHost";
import { TerminalPane } from "@/renderer/components/thread/TerminalPane";

function createTerminalThread() {
  const project = useAppStore.getState().addProject({ kind: "posix", path: "/repo" });
  const thread = useAppStore.getState().createThread({
    projectId: project.id,
    agentKind: "codex",
    config: { model: "m" },
    prompt: "hello",
  });
  useAppStore.getState().updateThreadRuntime(thread.id, {
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
  });
  return thread.id;
}

function HostedTerminalFixture() {
  const visibleThreadId = useAppStore((s) => (s.view.kind === "thread" ? s.view.panes[0] : null));
  return (
    <>
      {visibleThreadId ? (
        <TerminalPane key={visibleThreadId} threadId={visibleThreadId} status="idle" />
      ) : null}
      <AgentTerminalHost />
    </>
  );
}

function emitEvent(event: SupervisorEvent) {
  for (const listener of [...state.eventListeners]) {
    listener(event);
  }
}

/**
 * Flush microtasks plus a rAF window so scrollback hydration / activity
 * callbacks settle. Hydration writes drain in FIFO order (barrier → replay →
 * completion); a callback can queue more writes, so drain in rounds after
 * yielding to the microtasks that materialize them (initializeViewport runs
 * on `eventInterest.ready.then`, the bridge read resolves on further
 * microtasks — draining before those run would find an empty queue).
 */
async function flushFrame() {
  await act(async () => {
    // Several microtask hops materialize the chain (interest.ready →
    // initializeViewport → bridge read → gate.begin), so keep yielding and
    // draining for a bounded number of rounds instead of breaking on the
    // first empty queue.
    for (let round = 0; round < 10; round += 1) {
      await Promise.resolve();
      while (state.pendingWriteCallbacks.length > 0) {
        const callback = state.pendingWriteCallbacks.shift();
        callback?.();
        await Promise.resolve();
      }
    }
    await new Promise<void>((resolve) => {
      setTimeout(() => resolve(), 16);
    });
  });
}

/** Run exactly `count` pending write callbacks (one hydration step each). */
async function runWriteCallbacks(count: number) {
  await act(async () => {
    for (let i = 0; i < count; i += 1) {
      await Promise.resolve();
      const callback = state.pendingWriteCallbacks.shift();
      callback?.();
      await Promise.resolve();
    }
  });
}

type MockFn = ReturnType<typeof vi.fn>;

interface MockTerminalShape {
  focus: MockFn;
  open: MockFn;
  loadAddon: MockFn;
  write: MockFn;
  reset: MockFn;
  dispose: MockFn;
  onData: MockFn;
  onWriteParsed: MockFn;
  onBell: MockFn;
  onTitleChange: MockFn;
  onSelectionChange: MockFn;
  hasSelection: MockFn;
  getSelection: MockFn;
  clearSelection: MockFn;
  scrollToBottom: MockFn;
  refresh: MockFn;
  resize: MockFn;
  cols: number;
  rows: number;
  buffer: { active: { baseY: number; viewportY: number }; normal: { length: number } };
  attachCustomKeyEventHandler: MockFn;
}

/** Return the most recently constructed mock Terminal instance (asserted non-null). */
function terminal(): MockTerminalShape {
  if (!state.terminal) throw new Error("No terminal instance created yet");
  return state.terminal as unknown as MockTerminalShape;
}

function programStatus(): ProgramStatusAddon {
  const addon = terminal()
    .loadAddon.mock.calls.map(([value]) => value)
    .find((value): value is ProgramStatusAddon => value instanceof ProgramStatusAddon);
  if (!addon) throw new Error("Program status addon was not loaded");
  return addon;
}

describe("XTermSurface", () => {
  beforeEach(() => {
    useSharedSettings.setState({ terminalFontFamily: "" });
    state.terminal = null;
    state.terminalOptions = null;
    state.fitSize = null;
    state.eventListeners = [];
    state.isMac = false;
    state.interestContinuous = false;
    state.interestReady = Promise.resolve();
    state.writeLog = [];
    state.pendingWriteCallbacks = [];
    state.parserHandlers = [];
    vi.clearAllMocks();
    // clearAllMocks does not discard unconsumed mockResolvedValueOnce entries;
    // restore the default scrollback answer so a Once queued by a previous
    // test cannot leak into this one.
    state.bridge.readTerminalScrollback.mockReset().mockResolvedValue("");
    state.bridge.writeTerminal.mockReset().mockResolvedValue(undefined);
    resetXtermInstanceCacheForTests();
    useThreadOutputStore.setState({ buffers: {} });
    useAppStore.setState({
      projects: [],
      threads: [],
      keepAlivePaneIds: [],
      view: { kind: "home" },
    });
    state.bridge.onSupervisorEvent.mockImplementation((listener: (e: SupervisorEvent) => void) => {
      state.eventListeners.push(listener);
      return () => {
        state.eventListeners = state.eventListeners.filter((l) => l !== listener);
      };
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, "fonts");
    resetXtermInstanceCacheForTests();
    vi.restoreAllMocks();
    state.eventListeners = [];
  });

  it.each(["idle", "working", "blocked", "done", "error"] as const)(
    "preserves %s program records across a cached handoff without rendering a status panel",
    async (programState) => {
      const threadId = createTerminalThread();
      const first = render(<XTermSurface terminalId={threadId} initialScrollback="" />);
      await flushFrame();
      const instance = terminal();
      const status = programStatus();
      Object.defineProperty(status, "records", {
        value: [{ id: "build", state: programState, app: "terminal-app" }],
      });
      first.unmount();
      render(<XTermSurface terminalId={threadId} initialScrollback="" />);
      await flushFrame();
      expect(terminal()).toBe(instance);
      expect(programStatus()).toBe(status);
      expect(status.records).toEqual([{ id: "build", state: programState, app: "terminal-app" }]);
      expect(screen.queryByRole("region", { name: "Terminal program status" })).toBeNull();
      expect(screen.queryByText("terminal-app")).not.toBeInTheDocument();
    },
  );

  it("clears active program status when exit parsing completes during a cached handoff", async () => {
    const threadId = createTerminalThread();
    const first = render(<XTermSurface terminalId={threadId} initialScrollback="" />);
    await flushFrame();
    const status = programStatus();
    act(() => emitEvent({ type: "thread-exited", threadId, exitCode: 0 }));
    first.unmount();
    render(<XTermSurface terminalId={threadId} initialScrollback="" />);
    await flushFrame();
    expect(programStatus()).toBe(status);
    expect(status.processExited).toHaveBeenCalledOnce();
  });

  it("refreshes terminal colors when the active custom palette is edited in place", async () => {
    const previous = useSharedSettings.getState();
    const root = document.documentElement;
    const originalBg = root.style.getPropertyValue("--content-background");
    const custom = {
      ...THEME_SPECS[0]!,
      version: 1 as const,
      id: "custom:terminal",
      label: "Terminal palette",
    };
    vi.spyOn(terminalColors, "resolveTerminalColor").mockImplementation((color) => color || null);
    try {
      useSharedSettings.setState({ themePreset: custom.id, customThemes: [custom] });
      root.style.setProperty("--content-background", "#101010");
      render(<XTermSurface terminalId="custom-theme-terminal" />);
      await flushFrame();
      expect(state.terminalOptions?.theme).toMatchObject({ background: "#101010" });
      const existingTerminal = state.terminal;
      act(() => {
        root.style.setProperty("--content-background", "#202020");
        useSharedSettings.setState({
          customThemes: [{ ...custom, dark: { ...custom.dark, content: "#202020" } }],
        });
      });
      await flushFrame();
      expect(state.terminalOptions?.theme).toMatchObject({ background: "#202020" });
      expect(state.terminal).toBe(existingTerminal);
    } finally {
      act(() =>
        useSharedSettings.setState({
          themePreset: previous.themePreset,
          customThemes: previous.customThemes,
        }),
      );
      root.style.setProperty("--content-background", originalBg);
    }
  });

  it("reads scoped --content-background from an ancestor panel surface", async () => {
    const root = document.documentElement;
    const originalBg = root.style.getPropertyValue("--content-background");
    vi.spyOn(terminalColors, "resolveTerminalColor").mockImplementation((color) => color || null);
    try {
      root.style.setProperty("--content-background", "#0c0c0e");
      render(
        <div style={{ "--content-background": "#1d1d21" } as React.CSSProperties}>
          <XTermSurface terminalId="scoped-panel-terminal" />
        </div>,
      );
      await flushFrame();
      expect(state.terminalOptions?.theme).toMatchObject({ background: "#1d1d21" });
    } finally {
      root.style.setProperty("--content-background", originalBg);
    }
  });

  // ── Lifecycle ─────────────────────────────────────────────────

  it("creates and opens a terminal when enabled", () => {
    render(<XTermSurface terminalId="test-1" />);
    expect(state.terminal).not.toBeNull();
    expect(terminal().open).toHaveBeenCalled();
  });

  it("switches a mounted terminal font and refits without recreating the instance or replaying history", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    render(<XTermSurface terminalId="font-live" />);
    await flushFrame();
    const instance = terminal();
    state.bridge.resizeTerminal.mockClear();
    state.bridge.readTerminalScrollback.mockClear();
    state.fitSize = { cols: 100, rows: 30 };
    act(() => useSharedSettings.getState().setTerminalFontFamily("Menlo"));
    await flushFrame();
    expect(state.terminalOptions?.fontFamily).toBe(
      "\"Menlo\", 'Geist Mono', 'JetBrains Mono', 'Cascadia Code', monospace",
    );
    expect(terminal()).toBe(instance);
    expect(instance.reset).not.toHaveBeenCalled();
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(instance.open).toHaveBeenCalledTimes(1);
    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "font-live",
      cols: 100,
      rows: 30,
    });
  });

  it("discards stale font loading completions after switching again", async () => {
    const pending = new Map<string, Array<() => void>>();
    const load = vi.fn<(font: string) => Promise<FontFace[]>>(
      (font) =>
        new Promise<FontFace[]>((resolve) =>
          pending.set(font, [...(pending.get(font) ?? []), () => resolve([])]),
        ),
    );
    Object.defineProperty(document, "fonts", { configurable: true, value: { load } });
    render(<XTermSurface terminalId="font-race" />);
    act(() => useSharedSettings.getState().setTerminalFontFamily("Old Mono"));
    await flushFrame();
    act(() => useSharedSettings.getState().setTerminalFontFamily("New Mono"));
    await flushFrame();
    pending.get('12px "New Mono"')?.forEach((resolve) => resolve());
    pending.get('700 12px "New Mono"')?.forEach((resolve) => resolve());
    pending.get('12px "Geist Mono"')?.forEach((resolve) => resolve());
    pending.get('700 12px "Geist Mono"')?.forEach((resolve) => resolve());
    await flushFrame();
    expect(state.terminalOptions?.fontFamily).toBe(
      "\"New Mono\", 'Geist Mono', 'JetBrains Mono', 'Cascadia Code', monospace",
    );
    pending.get('12px "Old Mono"')?.forEach((resolve) => resolve());
    pending.get('700 12px "Old Mono"')?.forEach((resolve) => resolve());
    await flushFrame();
    expect(state.terminalOptions?.fontFamily).toBe(
      "\"New Mono\", 'Geist Mono', 'JetBrains Mono', 'Cascadia Code', monospace",
    );
  });

  it("minimizes xterm's internal scrollbar gutter", () => {
    render(<XTermSurface terminalId="test-1" />);
    expect(state.terminalOptions?.scrollbar).toEqual({ width: 0.01 });
  });

  it("subscribes to supervisor events", () => {
    render(<XTermSurface terminalId="test-1" />);
    expect(state.bridge.onSupervisorEvent).toHaveBeenCalled();
    expect(state.eventListeners).toHaveLength(1);
  });

  it("opens login terminal links in the native browser when requested", () => {
    render(<XTermSurface terminalId="test-1" openLinksInNativeBrowser />);

    const linkHandler = state.terminalOptions?.linkHandler as
      | { activate: (event: MouseEvent, uri: string) => void }
      | undefined;
    linkHandler?.activate(new MouseEvent("click"), "https://auth.openai.com/codex/device");

    expect(state.bridge.openExternalNative).toHaveBeenCalledWith(
      "https://auth.openai.com/codex/device",
    );
    expect(state.bridge.openExternal).not.toHaveBeenCalled();
  });

  it("hydrates the terminal from supervisor scrollback on mount", async () => {
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("existing output");

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledWith({ threadId: "test-1" });
    // The replay goes through the gate barrier (empty write first), then the
    // transcript with a parse-completion callback.
    expect(terminal().write).toHaveBeenCalledWith("existing output", expect.any(Function));
  });

  it("hydrates from the renderer accumulator when present and skips the bridge replay", async () => {
    state.interestContinuous = true;
    useThreadOutputStore.getState().appendOutput("test-1", "accumulated history\nframe2");

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    expect(terminal().write).toHaveBeenCalledWith(
      "accumulated history\nframe2",
      expect.any(Function),
    );
    // The accumulator is the source of truth; the stale bridge transcript must
    // not be replayed on top of it.
    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
  });

  it("uses supervisor scrollback after an interest gap instead of stale accumulated output", async () => {
    useThreadOutputStore.getState().appendOutput("test-1", "stale visible frame");
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("authoritative hidden output");

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledWith({ threadId: "test-1" });
    expect(terminal().write).toHaveBeenCalledWith(
      "authoritative hidden output",
      expect.any(Function),
    );
    expect(terminal().write).not.toHaveBeenCalledWith("stale visible frame");
  });

  it("nudges the live agent to repaint after restoring scrollback on reopen", async () => {
    // Reopen restores a non-empty transcript. A no-alt-screen repaint-in-place
    // agent (Claude no-flicker) won't redraw from a same-size resize (no
    // SIGWINCH), so the surface must force one genuine winsize delta — rows-1
    // then rows — to make the agent emit a fresh frame over the replay.
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("restored frame");

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 23,
    });
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
  });

  it("clamps a fitted terminal to the backing PTY size contract", async () => {
    state.fitSize = { cols: 401, rows: 201 };
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(4_000);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(2_000);
    state.bridge.resizeTerminal.mockImplementation((input) => {
      resizeTerminalPayloadSchema.parse(input);
      return Promise.resolve();
    });

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    expect(state.terminal).toMatchObject({ cols: 401, rows: 201 });
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 400,
      rows: 200,
    });
  });

  it("resends the fitted PTY size when the surface becomes enabled after mount", async () => {
    // Launch race: the surface mounts while the session is still launching
    // (enabled={false}), so the first fitted resize reaches the supervisor
    // before the PTY is registered and is silently dropped — while the flush
    // guard pins the size as already applied. When the status flips to active
    // the refit must resend the same size even though nothing changed.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const view = render(<XTermSurface terminalId="test-1" enabled={false} />);
    await flushFrame();
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
    const callsAfterMount = state.bridge.resizeTerminal.mock.calls.length;

    view.rerender(<XTermSurface terminalId="test-1" enabled={true} />);
    await flushFrame();

    expect(state.bridge.resizeTerminal.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(state.bridge.resizeTerminal).toHaveBeenLastCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
  });

  it("does not nudge on a fresh launch with no scrollback", async () => {
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("");

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    expect(state.bridge.resizeTerminal).not.toHaveBeenCalled();
  });

  it("does not resize the backing PTY while a keep-alive surface is hidden", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    state.fitSize = { cols: 120, rows: 40 };
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("");

    render(<XTermSurface terminalId="test-1" visible={false} />);
    await flushFrame();

    expect(state.bridge.resizeTerminal).not.toHaveBeenCalled();
  });

  it("refits and repaints a keep-alive terminal when it becomes visible again", async () => {
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("");
    const { rerender } = render(<XTermSurface terminalId="test-1" visible={false} />);
    await flushFrame();
    state.bridge.resizeTerminal.mockClear();

    rerender(<XTermSurface terminalId="test-1" visible />);
    await flushFrame();
    await flushFrame();

    expect(terminal().scrollToBottom).not.toHaveBeenCalled();
    expect(terminal().refresh).toHaveBeenCalledWith(0, 23);
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 23,
    });
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
  });

  it("releases the hidden GPU renderer without resetting the terminal or image parser", async () => {
    const { rerender, unmount } = render(<XTermSurface terminalId="test-1" />);
    await flushFrame();
    const instance = terminal();
    const firstRenderer = instance.loadAddon.mock.calls
      .map(([addon]) => addon)
      .find((addon): addon is WebglAddon => addon instanceof WebglAddon);
    expect(firstRenderer).toBeDefined();
    instance.write.mockClear();

    rerender(<XTermSurface terminalId="test-1" visible={false} />);
    expect(firstRenderer?.dispose).toHaveBeenCalledOnce();
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(instance.reset).not.toHaveBeenCalled();

    act(() =>
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "hidden output",
        outputLength: 13,
        terminalInstanceId: "test-generation",
      }),
    );
    act(() =>
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: " while hidden",
        outputLength: 13,
        terminalInstanceId: "test-generation",
      }),
    );
    expect(instance.write).not.toHaveBeenCalled();

    rerender(<XTermSurface terminalId="test-1" visible />);
    expect(instance.write).toHaveBeenCalledExactlyOnceWith(
      "hidden output while hidden",
      expect.any(Function),
    );
    const renderers = instance.loadAddon.mock.calls
      .map(([addon]) => addon)
      .filter((addon): addon is WebglAddon => addon instanceof WebglAddon);
    expect(renderers).toHaveLength(2);
    expect(renderers[1]?.dispose).not.toHaveBeenCalled();
    expect(
      instance.loadAddon.mock.calls.filter(([addon]) => addon instanceof ImageAddon),
    ).toHaveLength(1);
    unmount();
    expect(renderers[1]?.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the DOM fallback after context loss across visibility changes", () => {
    const { rerender } = render(<XTermSurface terminalId="test-1" />);
    const instance = terminal();
    const renderer = instance.loadAddon.mock.calls
      .map(([addon]) => addon)
      .find((addon): addon is WebglAddon => addon instanceof WebglAddon);
    expect(renderer).toBeDefined();
    act(() => {
      vi.mocked(renderer!.onContextLoss).mock.calls[0]?.[0]();
    });
    expect(renderer?.dispose).toHaveBeenCalledOnce();

    rerender(<XTermSurface terminalId="test-1" visible={false} />);
    rerender(<XTermSurface terminalId="test-1" visible />);
    expect(
      instance.loadAddon.mock.calls.filter(([addon]) => addon instanceof WebglAddon),
    ).toHaveLength(1);
    expect(instance.dispose).not.toHaveBeenCalled();
  });

  it("disposes terminal and unsubscribes on unmount", () => {
    const { unmount } = render(<XTermSurface terminalId="test-1" />);
    const t = terminal();
    expect(state.eventListeners).toHaveLength(1);

    unmount();
    expect(t.dispose).toHaveBeenCalled();
    expect(state.eventListeners).toHaveLength(0);
  });

  it("stashes the xterm instance across remounts instead of replaying bytes", async () => {
    state.interestContinuous = true;
    const threadId = createTerminalThread();
    useThreadOutputStore.getState().appendOutput(threadId, "history that must not replay");
    const { unmount } = render(<HostedTerminalFixture />);
    await act(async () => {});
    const first = terminal();
    await flushFrame();
    first.write.mockClear();
    first.open.mockClear();
    state.bridge.readTerminalScrollback.mockClear();
    state.bridge.resizeTerminal.mockClear();

    await act(async () => {
      useAppStore.getState().openHome();
    });
    await flushFrame();
    expect(terminal()).toBe(first);
    expect(first.dispose).not.toHaveBeenCalled();
    const firstRenderer = first.loadAddon.mock.calls
      .map(([addon]) => addon)
      .find((addon): addon is WebglAddon => addon instanceof WebglAddon);
    expect(firstRenderer?.dispose).toHaveBeenCalledOnce();
    expect(state.eventListeners).toHaveLength(1);
    expect(state.bridge.resizeTerminal).not.toHaveBeenCalled();
    act(() =>
      emitEvent({
        type: "thread-output",
        threadId,
        data: "hidden output",
        outputLength: 13,
        terminalInstanceId: "test-generation",
      }),
    );
    expect(first.write).not.toHaveBeenCalled();
    act(() =>
      emitEvent({
        type: "thread-output",
        threadId,
        data: "queued hidden output",
        outputLength: 20,
        terminalInstanceId: "test-generation",
      }),
    );
    expect(first.write).not.toHaveBeenCalled();

    await act(async () => {
      useAppStore.getState().openThread(threadId);
    });
    await flushFrame();
    expect(terminal()).toBe(first);
    expect(first.write.mock.calls.map(([data]) => data)).toEqual([
      "hidden outputqueued hidden output",
    ]);
    expect(first.open).not.toHaveBeenCalled();
    expect(
      first.loadAddon.mock.calls.filter(([addon]) => addon instanceof WebglAddon),
    ).toHaveLength(2);
    expect(
      first.loadAddon.mock.calls.filter(([addon]) => addon instanceof ImageAddon),
    ).toHaveLength(1);
    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
    expect(state.eventListeners).toHaveLength(1);
    await act(async () => {
      useAppStore.setState({ threads: [], keepAlivePaneIds: [], view: { kind: "home" } });
    });
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(state.eventListeners).toHaveLength(0);
    unmount();
  });

  it("retries unfinished hydration after moving into the hidden host", async () => {
    state.interestContinuous = true;
    const threadId = createTerminalThread();
    let resolveOriginal!: (value: string) => void;
    let resolveReplacement!: (value: string) => void;
    state.bridge.readTerminalScrollback
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveOriginal = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveReplacement = resolve;
        }),
      );
    render(<HostedTerminalFixture />);
    await act(async () => {});
    const first = terminal();
    await act(async () => {
      useAppStore.getState().openHome();
    });
    expect(terminal()).toBe(first);
    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledTimes(2);
    resolveOriginal("stale history");
    resolveReplacement("complete history");
    await flushFrame();
    expect(first.write).toHaveBeenCalledWith("complete history", expect.any(Function));
    await act(async () => {
      useAppStore.getState().openThread(threadId);
    });
    await flushFrame();
    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledTimes(2);
  });

  it("retries failed history reads on the next host transition", async () => {
    createTerminalThread();
    state.bridge.readTerminalScrollback
      .mockRejectedValueOnce(new Error("temporary bridge failure"))
      .mockResolvedValueOnce("recovered history");
    render(<HostedTerminalFixture />);
    await act(async () => {});
    const first = terminal();
    await flushFrame();
    await act(async () => {
      useAppStore.getState().openHome();
    });
    await flushFrame();
    expect(terminal()).toBe(first);
    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledTimes(2);
    expect(first.write).toHaveBeenCalledWith("recovered history", expect.any(Function));
  });

  it("preserves alternate-buffer and input modes for a live TUI redraw", async () => {
    state.interestContinuous = true;
    const history = "primary\x1b[?1049h\x1b[?2004hALT FRAME";
    useThreadOutputStore.getState().appendOutput("test-1", history);
    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();
    expect(terminal().write).toHaveBeenCalledWith(history, expect.any(Function));
    const { Terminal } = await vi.importActual<typeof import("@xterm/xterm")>("@xterm/xterm");
    const actual = new Terminal({ allowProposedApi: true });
    const write = (data: string) => new Promise<void>((resolve) => actual.write(data, resolve));
    try {
      await write(terminal().write.mock.calls.find(([data]) => data === history)![0] as string);
      await write("\x1b[H\x1b[2Jfresh redraw");
      expect(actual.buffer.active.type).toBe("alternate");
      expect(actual.modes.bracketedPasteMode).toBe(true);
      await write("\x1b[?1049l");
      expect(actual.buffer.active.getLine(0)?.translateToString(true)).toBe("primary");
    } finally {
      actual.dispose();
    }
  });

  it("does not resize a mirrored PTY to repaint caller-provided history", async () => {
    render(
      <XTermSurface terminalId="mirror" initialScrollback="history" resizeTerminalOnFit={false} />,
    );
    await flushFrame();
    expect(terminal().write).toHaveBeenCalledWith("history", expect.any(Function));
    expect(state.bridge.resizeTerminal).not.toHaveBeenCalled();
  });

  it("does not focus an invisible terminal through its imperative handle", () => {
    const ref = createRef<XTermSurfaceHandle>();
    render(<XTermSurface ref={ref} terminalId="hidden" visible={false} />);
    ref.current?.focus();
    expect(terminal().focus).not.toHaveBeenCalled();
  });

  // ── Event handling ────────────────────────────────────────────

  it("refits on the first live output so the launch-race resize reaches the PTY", async () => {
    // The first fitted resize can land before the supervisor registers the
    // backing PTY and is silently dropped. The first live output proves the
    // PTY exists — the surface must refit then so the real winsize is finally
    // delivered, even though the fitted size never changed.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();
    expect(state.bridge.resizeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
    const callsAfterMount = state.bridge.resizeTerminal.mock.calls.length;

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "frame",
        outputLength: 5,
        terminalInstanceId: "generation-test",
      });
    });
    await flushFrame();

    expect(state.bridge.resizeTerminal.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(state.bridge.resizeTerminal).toHaveBeenLastCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
  });

  it("refits when the first live output arrives during empty scrollback hydration", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    let resolveScrollback: (value: string) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveScrollback = resolve;
      }),
    );
    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();
    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledWith({ threadId: "test-1" });
    const callsBeforeOutput = state.bridge.resizeTerminal.mock.calls.length;
    expect(callsBeforeOutput).toBeGreaterThan(0);

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "first and only prompt",
        outputLength: 21,
        terminalInstanceId: "generation-test",
      });
      resolveScrollback("");
    });
    await flushFrame();

    expect(terminal().write).toHaveBeenCalledWith("first and only prompt", expect.any(Function));
    expect(state.bridge.resizeTerminal.mock.calls.length).toBeGreaterThan(callsBeforeOutput);
    expect(state.bridge.resizeTerminal).toHaveBeenLastCalledWith({
      threadId: "test-1",
      cols: 80,
      rows: 24,
    });
  });

  it("writes thread-output data to the terminal", async () => {
    render(<XTermSurface terminalId="test-1" />);

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "hello world",
        outputLength: 11,
        terminalInstanceId: "gen-test",
      });
    });
    await flushFrame();

    expect(terminal().write).toHaveBeenCalledWith("hello world", expect.any(Function));
  });

  it("ignores thread-output for a different terminal", async () => {
    render(<XTermSurface terminalId="test-1" />);

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "other",
        data: "nope",
        outputLength: 4,
        terminalInstanceId: "gen-test",
      });
    });
    await flushFrame();

    expect(terminal().write).not.toHaveBeenCalled();
  });

  it("resets terminal and calls onReset on thread-reset", async () => {
    const onReset = vi.fn<() => void>();
    render(<XTermSurface terminalId="test-1" onReset={onReset} />);

    act(() => {
      emitEvent({ type: "thread-reset", threadId: "test-1" });
    });

    expect(terminal().reset).toHaveBeenCalled();
    expect(onReset).toHaveBeenCalled();
    expect(programStatus().clear).toHaveBeenCalled();
  });

  it("rehydrates authoritative scrollback after a live-stream replay gap", async () => {
    state.interestContinuous = true;
    useThreadOutputStore.getState().appendOutput("test-1", "incomplete frame");
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("authoritative full frame");
    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();
    state.bridge.readTerminalScrollback.mockClear();
    terminal().write.mockClear();

    act(() => {
      emitEvent({ type: "thread-scrollback-resync", threadId: "test-1" });
    });
    await flushFrame();

    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledWith({ threadId: "test-1" });
    expect(terminal().write).toHaveBeenCalledWith("authoritative full frame", expect.any(Function));
  });

  it("does not rehydrate stale scrollback after a thread-reset", async () => {
    let resolveScrollback: (value: string) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveScrollback = resolve;
      }),
    );

    render(<XTermSurface terminalId="test-1" />);

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      emitEvent({ type: "thread-reset", threadId: "test-1" });
    });

    await act(async () => {
      resolveScrollback("old session output");
      await new Promise<void>((resolve) => {
        setTimeout(() => resolve(), 16);
      });
    });

    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledTimes(1);
    expect(terminal().reset).toHaveBeenCalled();
    expect(terminal().write).not.toHaveBeenCalled();
  });

  it("skips scrollback hydration when a reset arrives before interest acknowledgement", async () => {
    let acknowledgeInterest: () => void = () => {};
    state.interestReady = new Promise<void>((resolve) => {
      acknowledgeInterest = resolve;
    });
    render(<XTermSurface terminalId="test-1" />);

    act(() => {
      emitEvent({ type: "thread-reset", threadId: "test-1" });
      acknowledgeInterest();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
    expect(terminal().reset).toHaveBeenCalled();
  });

  it("calls onExited on thread-exited", async () => {
    const onExited = vi.fn<(exitCode: number | null) => void>();
    render(<XTermSurface terminalId="test-1" onExited={onExited} />);

    act(() => {
      emitEvent({ type: "thread-exited", threadId: "test-1", exitCode: 0 });
    });

    expect(onExited).not.toHaveBeenCalled();
    expect(programStatus().processExited).not.toHaveBeenCalled();
    await flushFrame();
    expect(onExited).toHaveBeenCalledWith(0);
    expect(programStatus().processExited).toHaveBeenCalledOnce();
  });

  it("waits for buffered live output before clearing status after an exit during hydration", async () => {
    let resolveScrollback: (data: string) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveScrollback = resolve;
      }),
    );
    const onExited = vi.fn<(exitCode: number | null) => void>();
    render(<XTermSurface terminalId="test-1" onExited={onExited} />);
    await flushFrame();
    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "\x1b]7501;state=working:app=compiler\x07",
        outputLength: 39,
        terminalInstanceId: "test-generation",
      });
      emitEvent({ type: "thread-exited", threadId: "test-1", exitCode: 0 });
    });
    await flushFrame();
    expect(onExited).not.toHaveBeenCalled();
    expect(programStatus().processExited).not.toHaveBeenCalled();
    resolveScrollback("old history");
    await flushFrame();
    expect(state.writeLog.map(({ data }) => data)).toEqual([
      "",
      "old history",
      "\x1b]7501;state=working:app=compiler\x07",
      "",
    ]);
    expect(programStatus().processExited).toHaveBeenCalledOnce();
    expect(onExited).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("batches live bursts and drains every accepted chunk before reporting exit", async () => {
    const onExited = vi.fn<(exitCode: number | null) => void>();
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="test-1"
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => {};
        }}
        onExited={onExited}
      />,
    );
    act(() => {
      listener?.onOutput("first");
      listener?.onOutput("second");
      listener?.onOutput("third");
    });
    expect(state.writeLog.map(({ data }) => data)).toEqual(["first"]);
    act(() => listener?.onExited(0));
    expect(state.writeLog.map(({ data }) => data)).toEqual(["first", "secondthird", ""]);
    expect(onExited).not.toHaveBeenCalled();
    await flushFrame();
    expect(onExited).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("does not deliver a delayed exit from a restarted PTY", async () => {
    const onExited = vi.fn<(exitCode: number | null) => void>();
    render(<XTermSurface terminalId="test-1" initialScrollback="" onExited={onExited} />);
    await flushFrame();
    act(() => {
      emitEvent({ type: "thread-exited", threadId: "test-1", exitCode: 1 });
      emitEvent({ type: "thread-reset", threadId: "test-1" });
    });
    await flushFrame();
    expect(onExited).not.toHaveBeenCalled();
    expect(programStatus().processExited).not.toHaveBeenCalled();
  });

  it("drops queued old-generation output before parsing fresh output after reset", async () => {
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="test-1"
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => {};
        }}
      />,
    );
    act(() => {
      listener?.onOutput("old frame");
      listener?.onOutput("stale suffix");
      listener?.onReset();
      listener?.onOutput("fresh frame");
    });
    await flushFrame();
    expect(state.writeLog.map(({ data }) => data)).toEqual(["old frame", "", "fresh frame"]);
    expect(terminal().reset).toHaveBeenCalledTimes(2);
  });

  it("recovers live parser backlog from an authoritative remote snapshot", async () => {
    const listeners: TerminalFeedListener[] = [];
    const outputSource = vi.fn<(listener: TerminalFeedListener) => () => void>((listener) => {
      listeners.push(listener);
      return () => {};
    });
    render(<XTermSurface terminalId="test-1" initialScrollback="" outputSource={outputSource} />);
    act(() => {
      listeners[0]?.onOutput("in flight");
      listeners[0]?.onOutput("stale suffix");
      listeners[0]?.onOutput("x".repeat(MAX_TERMINAL_WRITE_BUFFER_UNITS));
      listeners[1]?.onOutput("before baseline");
    });
    expect(outputSource).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting to terminal");
    act(() => {
      listeners[1]?.onSnapshot?.({
        status: "ready",
        generation: "gen-test",
        fromCursor: 0,
        toCursor: 13,
        data: "current frame",
        processState: "running",
        terminalSize: { cols: 80, rows: 24 },
      });
      listeners[1]?.onOutput(" live tail");
    });
    await flushFrame();
    expect(state.writeLog.map(({ data }) => data)).toEqual([
      "in flight",
      "",
      "current frame",
      " live tail",
    ]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps image support when the DOM renderer is preferred", () => {
    render(<XTermSurface terminalId="test-1" preferDomRenderer />);
    const addons = terminal().loadAddon.mock.calls.map(([addon]) => addon);
    expect(addons.some((addon) => addon instanceof WebglAddon)).toBe(false);
    expect(addons.filter((addon) => addon instanceof ImageAddon)).toHaveLength(1);
  });

  // ── Critical: output after reset ─────────────────────────────

  it("still receives thread-output after a thread-reset", async () => {
    render(<XTermSurface terminalId="test-1" />);

    act(() => {
      emitEvent({ type: "thread-reset", threadId: "test-1" });
    });

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "after reset",
        outputLength: 11,
        terminalInstanceId: "gen-test",
      });
    });
    await flushFrame();

    expect(terminal().write).toHaveBeenCalledWith("after reset", expect.any(Function));
  });

  it.each([false, true])(
    "serializes input across a cached handoff (old write rejects=%s)",
    async (reject) => {
      const firstWrite = Promise.withResolvers<void>();
      state.bridge.writeTerminal.mockReturnValueOnce(firstWrite.promise);
      const threadId = createTerminalThread();
      const first = render(<XTermSurface terminalId={threadId} initialScrollback="" />);
      const oldOnData = terminal().onData.mock.calls.at(-1)![0] as unknown as (
        data: string,
      ) => void;
      act(() => {
        oldOnData("old in-flight");
        oldOnData("discard on unmount");
      });
      const instance = terminal();
      first.unmount();
      render(<XTermSurface terminalId={threadId} initialScrollback="" />);
      expect(terminal()).toBe(instance);
      const newOnData = terminal().onData.mock.calls.at(-1)![0] as unknown as (
        data: string,
      ) => void;
      act(() => newOnData("new mount"));
      expect(state.bridge.writeTerminal.mock.calls).toEqual([
        [{ threadId, data: "old in-flight" }],
      ]);
      await act(async () => {
        if (reject) firstWrite.reject(new Error("old response lost"));
        else firstWrite.resolve();
      });
      expect(state.bridge.writeTerminal.mock.calls).toEqual([
        [{ threadId, data: "old in-flight" }],
        [{ threadId, data: "new mount" }],
      ]);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    },
  );

  it.each(["shell", "thread"])(
    "keeps a paired %s writable when the local managed leg changes",
    async (kind) => {
      const firstWrite = Promise.withResolvers<void>();
      state.bridge.writeTerminal.mockReturnValueOnce(firstWrite.promise);
      vi.spyOn(terminalRouting, "remoteTerminalOwner").mockReturnValue(
        kind === "shell" ? "paired-host" : undefined,
      );
      // A paired thread's terminal resolves through its thread row's owner.
      vi.spyOn(terminalRouting, "readRegisteredRemoteProcedureHost").mockReturnValue({
        resolveThreadOwner: (id) =>
          id === "remote:paired-host:thread:t1"
            ? { desktopId: "paired-host", remoteId: "t1" }
            : undefined,
        resolveProjectOwner: () => undefined,
        resolveDesktopOwner: () => undefined,
        withClient: () => Promise.reject(new Error("unused")),
      });
      const managed = vi
        .spyOn(terminalRouting, "readManagedLoopbackProcedureHost")
        .mockReturnValue(null);
      const terminalId = kind === "shell" ? "paired-shell" : "remote:paired-host:thread:t1";
      render(<XTermSurface terminalId={terminalId} initialScrollback="" />);
      const onData = terminal().onData.mock.calls.at(-1)![0] as unknown as (data: string) => void;
      act(() => {
        onData("a");
        onData("b");
      });
      managed.mockReturnValue({
        desktopId: "managed-local",
        host: {
          resolveThreadOwner: () => undefined,
          resolveProjectOwner: () => undefined,
          resolveDesktopOwner: () => undefined,
          withClient: () => Promise.reject(new Error("unused")),
        },
        isCurrent: () => true,
      });
      await act(async () => firstWrite.resolve());
      expect(state.bridge.writeTerminal.mock.calls).toEqual([
        [{ threadId: terminalId, data: "a" }],
        [{ threadId: terminalId, data: "b" }],
      ]);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    },
  );

  it("watches through the named paired owner before the shell is registered", () => {
    const sent: unknown[] = [];
    setRemoteTerminalSocketSender("paired-host", (message) => {
      sent.push(message);
      return true;
    });
    try {
      render(<XTermSurface terminalId="shell:unregistered" outputOwner="paired-host" />);
      expect(sent).toEqual([
        expect.objectContaining({ type: "terminal-watch", id: "shell:unregistered" }),
      ]);
    } finally {
      resetRemoteTerminalFeed("paired-host");
    }
  });

  it("sends paired remote thread typing directly over WebSocket when terminalInput is negotiated", async () => {
    const sent: unknown[] = [];
    setRemoteTerminalSocketSender(
      "paired-host",
      (message) => {
        sent.push(message);
        return true;
      },
      { cursorSyncVersion: 2, terminalInput: true },
    );
    vi.spyOn(terminalRouting, "readRegisteredRemoteProcedureHost").mockReturnValue({
      resolveThreadOwner: (id) =>
        id === "remote:paired-host:thread:t1"
          ? { desktopId: "paired-host", remoteId: "t1" }
          : undefined,
      resolveProjectOwner: () => undefined,
      resolveDesktopOwner: () => undefined,
      withClient: () => Promise.reject(new Error("unused")),
    });
    try {
      render(<XTermSurface terminalId="remote:paired-host:thread:t1" initialScrollback="" />);
      const onData = terminal().onData.mock.calls.at(-1)![0] as unknown as (data: string) => void;
      await act(async () => {
        onData("h");
        onData("i");
        onData("\r");
      });
      expect(state.bridge.writeTerminal).not.toHaveBeenCalled();
      expect(
        sent.filter(
          (message): message is { type: string; id: string; data: string } =>
            typeof message === "object" &&
            message !== null &&
            (message as { type?: string }).type === "terminal-input",
        ),
      ).toEqual([
        { type: "terminal-input", id: "t1", data: "h" },
        { type: "terminal-input", id: "t1", data: "i\r" },
      ]);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    } finally {
      resetRemoteTerminalFeed("paired-host");
    }
  });

  it("reports terminal input failure when negotiated WebSocket input send fails", async () => {
    setRemoteTerminalSocketSender("paired-host", () => false, {
      cursorSyncVersion: 2,
      terminalInput: true,
    });
    vi.spyOn(terminalRouting, "readRegisteredRemoteProcedureHost").mockReturnValue({
      resolveThreadOwner: (id) =>
        id === "remote:paired-host:thread:t1"
          ? { desktopId: "paired-host", remoteId: "t1" }
          : undefined,
      resolveProjectOwner: () => undefined,
      resolveDesktopOwner: () => undefined,
      withClient: () => Promise.reject(new Error("unused")),
    });
    try {
      render(<XTermSurface terminalId="remote:paired-host:thread:t1" initialScrollback="" />);
      const onData = terminal().onData.mock.calls.at(-1)![0] as unknown as (data: string) => void;
      await act(async () => {
        onData("x");
      });
      expect(state.bridge.writeTerminal).not.toHaveBeenCalled();
      expect(screen.getByRole("status")).toHaveTextContent("Terminal input failed");
    } finally {
      resetRemoteTerminalFeed("paired-host");
    }
  });

  it("falls back to HTTP writeTerminal on pre-upgrade paired hosts without terminalInput", async () => {
    const sent: unknown[] = [];
    setRemoteTerminalSocketSender(
      "paired-host",
      (message) => {
        sent.push(message);
        return true;
      },
      { cursorSyncVersion: 2 },
    );
    vi.spyOn(terminalRouting, "readRegisteredRemoteProcedureHost").mockReturnValue({
      resolveThreadOwner: (id) =>
        id === "remote:paired-host:thread:t1"
          ? { desktopId: "paired-host", remoteId: "t1" }
          : undefined,
      resolveProjectOwner: () => undefined,
      resolveDesktopOwner: () => undefined,
      withClient: () => Promise.reject(new Error("unused")),
    });
    try {
      render(<XTermSurface terminalId="remote:paired-host:thread:t1" initialScrollback="" />);
      const onData = terminal().onData.mock.calls.at(-1)![0] as unknown as (data: string) => void;
      await act(async () => {
        onData("ls\r");
      });
      expect(state.bridge.writeTerminal).toHaveBeenCalledExactlyOnceWith({
        threadId: "remote:paired-host:thread:t1",
        data: "ls\r",
      });
      expect(
        sent.some(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            (message as { type?: string }).type === "terminal-input",
        ),
      ).toBe(false);
    } finally {
      resetRemoteTerminalFeed("paired-host");
    }
  });

  it("serializes xterm and accessory input and shows active failures without retrying", async () => {
    const first = Promise.withResolvers<void>();
    state.bridge.writeTerminal.mockReturnValueOnce(first.promise);
    render(<XTermSurface terminalId="input-order" initialScrollback="" />);
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    act(() => {
      onData("a");
      onData("é漢😀");
      sendTerminalInput("input-order", "\r");
    });
    expect(state.bridge.writeTerminal.mock.calls).toEqual([
      [{ threadId: "input-order", data: "a" }],
    ]);
    await act(async () => first.reject(new Error("response lost")));
    expect(screen.getByRole("status")).toHaveTextContent("Terminal input failed");
    act(() => onData("later"));
    expect(state.bridge.writeTerminal).toHaveBeenCalledTimes(1);
  });

  it("drops queued input when the terminal stream resynchronizes", async () => {
    const first = Promise.withResolvers<void>();
    state.bridge.writeTerminal.mockReturnValueOnce(first.promise);
    render(<XTermSurface terminalId="resync-input" initialScrollback="" />);
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    act(() => {
      onData("in flight");
      onData("stale suffix");
      emitEvent({ type: "thread-scrollback-resync", threadId: "resync-input" });
    });
    await act(async () => first.resolve());
    expect(state.bridge.writeTerminal).toHaveBeenCalledTimes(1);
  });

  it.each(["unmount", "reset", "disconnect", "exit"])(
    "invalidates queued input on %s",
    async (action) => {
      const first = Promise.withResolvers<void>();
      state.bridge.writeTerminal.mockReturnValueOnce(first.promise);
      let listener: TerminalFeedListener | undefined;
      const view = render(
        <XTermSurface
          terminalId="old"
          initialScrollback=""
          outputSource={(next) => {
            listener = next;
            return () => {};
          }}
        />,
      );
      const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
      act(() => {
        onData("in-flight");
        onData("stale suffix");
      });
      act(() => {
        if (action === "unmount") view.unmount();
        else if (action === "reset") listener!.onReset();
        else if (action === "disconnect") listener!.onDisconnected!();
        else listener!.onExited(0);
      });
      await act(async () => first.reject(new Error("late failure")));
      expect(state.bridge.writeTerminal).toHaveBeenCalledTimes(1);
    },
  );

  it("accepts the first key after an initial not-found watch recovers", () => {
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="deferred"
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => {};
        }}
      />,
    );
    act(() => listener!.onWatchError!({ status: "error", code: "not-found", retryable: true }));
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    act(() => onData("first"));
    expect(state.bridge.writeTerminal).toHaveBeenCalledWith({
      threadId: "deferred",
      data: "first",
    });
    expect(screen.getByRole("status")).not.toHaveTextContent("Terminal input failed");
  });

  it("does not send pending input through a replacement host bridge", async () => {
    const first = Promise.withResolvers<void>();
    state.bridge.writeTerminal.mockReturnValueOnce(first.promise);
    const previous = state.inputHost;
    render(<XTermSurface terminalId="host-fence" initialScrollback="" />);
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    act(() => {
      onData("a");
      onData("stale suffix");
    });
    try {
      state.inputHost = {};
      await act(async () => first.resolve());
      expect(state.bridge.writeTerminal).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("status")).toHaveTextContent("Terminal input failed");
    } finally {
      state.inputHost = previous;
    }
  });

  it("pins input queued after reset while a previous write is still in flight", async () => {
    const first = Promise.withResolvers<void>();
    state.bridge.writeTerminal.mockReturnValueOnce(first.promise);
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="reset-host-fence"
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => {};
        }}
      />,
    );
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    act(() => onData("old"));
    act(() => {
      listener!.onReset();
      onData("new epoch");
    });
    const previous = state.inputHost;
    try {
      state.inputHost = {};
      await act(async () => first.resolve());
      expect(state.bridge.writeTerminal).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("status")).toHaveTextContent("Terminal input failed");
    } finally {
      state.inputHost = previous;
    }
  });

  it("pins delayed input to its original writer across prop updates", async () => {
    const first = Promise.withResolvers<void>();
    const original = vi
      .fn<(data: string) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const replacement = vi.fn<(data: string) => Promise<void>>().mockResolvedValue(undefined);
    const view = render(
      <XTermSurface terminalId="same" initialScrollback="" writeInput={original} />,
    );
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    act(() => {
      onData("a");
      onData("b");
    });
    view.rerender(<XTermSurface terminalId="same" initialScrollback="" writeInput={replacement} />);
    await act(async () => first.resolve());
    expect(original.mock.calls).toEqual([["a"], ["b"]]);
    expect(replacement).not.toHaveBeenCalled();
  });

  // ── Replay query-reply gate ──────────────────────────────────

  it("hydrates through the gate barrier and registers reply suppression", async () => {
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("replayed frame\x1b[0c");

    render(<XTermSurface terminalId="test-1" />);
    await flushFrame();

    // Barrier (empty write) first, then the replay with a completion callback.
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "replayed frame\x1b[0c"]);
    expect(state.writeLog.every((entry) => entry.hasCallback)).toBe(true);
    // Reply-capable families registered through the public parser API.
    const registered = state.parserHandlers.map(
      (handler) => `${handler.kind}:${JSON.stringify(handler.id)}`,
    );
    expect(registered).toContain('csi:{"final":"c"}');
    expect(registered).toContain('csi:{"prefix":"?","final":"h"}');
    expect(registered).toContain('dcs:{"intermediates":"$","final":"q"}');
    expect(registered).toContain("osc:52");
  });

  it("drops a replayed device reply at onData but keeps typing flowing mid-hydration", async () => {
    let resolveScrollback: (value: string) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveScrollback = resolve;
      }),
    );

    render(<XTermSurface terminalId="test-1" />);
    await act(async () => {
      await Promise.resolve();
    });
    resolveScrollback("historical\x1b[0c");
    // Advance one write callback: the barrier fired and the replay is parsing.
    await runWriteCallbacks(1);

    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    const csiC = state.parserHandlers.find(
      (handler) => handler.kind === "csi" && (handler.id as { final?: string }).final === "c",
    );
    expect(csiC).toBeDefined();

    // The parser dispatch marks the reply scope and passes through; the
    // built-in's stale DA1 reply is emitted (and dropped) inside that scope.
    act(() => {
      expect(csiC?.callback([] as never)).toBe(false);
      onData("\x1b[?1;2c");
    });
    expect(state.bridge.writeTerminal).not.toHaveBeenCalled();

    // The scope clears on the next microtask — before any user-input
    // macrotask — so ordinary typing in the same hydration window flows.
    await act(async () => {
      await Promise.resolve();
    });
    act(() => onData("ls\n"));
    expect(state.bridge.writeTerminal).toHaveBeenCalledWith({ threadId: "test-1", data: "ls\n" });

    // Once the replay has parsed, live replies are forwarded again.
    await flushFrame();
    act(() => onData("\x1b[?1;2c"));
    expect(state.bridge.writeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      data: "\x1b[?1;2c",
    });
  });

  it("buffers live output during hydration and flushes it after the replay parses", async () => {
    let resolveScrollback: (value: string) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveScrollback = resolve;
      }),
    );

    render(<XTermSurface terminalId="test-1" />);
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "live1",
        outputLength: 5,
        terminalInstanceId: "gen-test",
      });
    });
    resolveScrollback("replayed");
    await flushFrame();

    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "replayed", "live1"]);
  });

  it("restarts a feed-backed baseline when live output exceeds the hydration cap", async () => {
    const listeners: TerminalFeedListener[] = [];
    const authoritativeSnapshot: RemoteTerminalWatchResultReady = {
      status: "ready",
      generation: "gen-authoritative",
      fromCursor: 0,
      toCursor: 12,
      data: "authoritative",
      processState: "running",
      terminalSize: { cols: 80, rows: 24 },
    };
    const outputSource = vi.fn<(listener: TerminalFeedListener) => () => void>((listener) => {
      listeners.push(listener);
      if (listeners.length === 2) listener.onSnapshot?.(authoritativeSnapshot);
      return vi.fn<() => void>();
    });

    render(
      <XTermSurface
        terminalId="test-1"
        outputSource={outputSource}
        initialScrollback="initial history"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      listeners[0]?.onOutput("x".repeat(1_000_001));
    });
    await flushFrame();

    expect(outputSource).toHaveBeenCalledTimes(2);
    expect(state.writeLog.map((entry) => entry.data)).toEqual([
      "",
      "initial history",
      "",
      "authoritative",
    ]);
    expect(state.writeLog.some((entry) => entry.data.length > 1_000_000)).toBe(false);
  });

  it("blocks a live-only feed after overflow until a baseline or reset arrives", async () => {
    const listeners: TerminalFeedListener[] = [];
    const outputSource = vi.fn<(listener: TerminalFeedListener) => () => void>((listener) => {
      listeners.push(listener);
      return vi.fn<() => void>();
    });

    render(
      <XTermSurface
        terminalId="test-1"
        outputSource={outputSource}
        initialScrollback="initial history"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      listeners[0]?.onOutput("x".repeat(1_000_001));
    });
    await flushFrame();
    act(() => {
      listeners[1]?.onOutput("late output");
    });

    expect(outputSource).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting to terminal");
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "initial history"]);
  });

  it("delivers a pending exit after hydration overflows on a live-only remote feed", async () => {
    const listeners: TerminalFeedListener[] = [];
    const onExited = vi.fn<(exitCode: number | null) => void>();
    render(
      <XTermSurface
        terminalId="test-1"
        initialScrollback="initial history"
        outputSource={(listener) => {
          listeners.push(listener);
          return () => {};
        }}
        onExited={onExited}
      />,
    );
    await act(async () => {});
    act(() => {
      listeners[0]?.onOutput("x".repeat(1_000_001));
      listeners[0]?.onExited(1);
    });
    await flushFrame();
    expect(listeners).toHaveLength(2);
    expect(programStatus().processExited).toHaveBeenCalledOnce();
    expect(onExited).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("delivers a pending exit when required scrollback recovery fails", async () => {
    let rejectScrollback: (error: Error) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((_resolve, reject) => {
        rejectScrollback = reject;
      }),
    );
    const onExited = vi.fn<(exitCode: number | null) => void>();
    render(<XTermSurface terminalId="test-1" initialScrollback="" onExited={onExited} />);
    await flushFrame();
    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "x".repeat(1_000_001),
        outputLength: 1_000_001,
        terminalInstanceId: "test-generation",
      });
      emitEvent({ type: "thread-exited", threadId: "test-1", exitCode: 1 });
    });
    expect(onExited).not.toHaveBeenCalled();
    rejectScrollback(new Error("disconnected"));
    await flushFrame();
    expect(programStatus().processExited).toHaveBeenCalledOnce();
    expect(onExited).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("clears stale history when authoritative overflow recovery is empty", async () => {
    state.bridge.readTerminalScrollback.mockResolvedValueOnce("");
    render(<XTermSurface terminalId="test-1" initialScrollback="initial history" />);
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "x".repeat(1_000_001),
        outputLength: 1_000_001,
        terminalInstanceId: "gen-test",
      });
    });
    await flushFrame();

    expect(state.bridge.readTerminalScrollback).toHaveBeenCalledWith({ threadId: "test-1" });
    expect(terminal().reset).toHaveBeenCalledTimes(2);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "initial history", ""]);
  });

  it("wipes a queued replay on thread-reset and keeps live output flowing", async () => {
    const onReset = vi.fn<() => void>();
    let resolveScrollback: (value: string) => void = () => {};
    state.bridge.readTerminalScrollback.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveScrollback = resolve;
      }),
    );

    render(<XTermSurface terminalId="test-1" onReset={onReset} />);
    await act(async () => {
      await Promise.resolve();
    });
    resolveScrollback("stale\x1b[0c");
    await runWriteCallbacks(1);

    act(() => {
      emitEvent({ type: "thread-reset", threadId: "test-1" });
    });
    act(() => {
      emitEvent({
        type: "thread-output",
        threadId: "test-1",
        data: "fresh",
        outputLength: 5,
        terminalInstanceId: "gen-test",
      });
    });
    await flushFrame();

    // Reset count: the barrier's before-reset, the thread-reset itself, and
    // the gate's cancel cleanup after the stale replay chunk finished parsing.
    expect(terminal().reset).toHaveBeenCalledTimes(3);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "stale\x1b[0c", "fresh"]);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("hydrates a caller-supplied snapshot through the gate barrier", async () => {
    render(<XTermSurface terminalId="test-1" initialScrollback={"snapshot\x1b[0c"} />);
    await flushFrame();

    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "snapshot\x1b[0c"]);
  });

  it("skips hydration writes for an empty caller-supplied snapshot", async () => {
    render(<XTermSurface terminalId="test-1" initialScrollback="" />);
    await flushFrame();

    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
    expect(state.writeLog).toEqual([]);
  });

  it("writes the first live chunk immediately while awaiting shell startup", async () => {
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="test-1"
        awaitingStart
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => undefined;
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading terminal…");

    act(() => listener?.onOutput("first chunk"));
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["first chunk"]);
    expect(screen.queryByRole("status")).toBeNull();

    act(() => listener?.onOutput("second chunk"));
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["first chunk"]);
    await flushFrame();
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["first chunk", "second chunk"]);
    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
  });

  it("treats an uncreated shell as loading while preserving real access failures", async () => {
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="test-1"
        awaitingStart
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => undefined;
        }}
      />,
    );
    await flushFrame();
    expect(screen.getByRole("status")).toHaveTextContent("Loading terminal…");
    act(() => listener?.onWatchError?.({ status: "error", code: "not-found", retryable: false }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading terminal…");
    act(() => listener?.onWatchError?.({ status: "error", code: "forbidden", retryable: false }));
    expect(screen.getByRole("status")).toHaveTextContent("Terminal access denied.");
    act(() =>
      listener?.onSnapshot?.({
        status: "ready",
        generation: "new",
        fromCursor: 0,
        toCursor: 0,
        data: "",
        processState: "running",
        terminalSize: null,
      }),
    );
    expect(screen.queryByRole("status")).toBeNull();
    act(() => listener?.onWatchError?.({ status: "error", code: "not-found", retryable: false }));
    expect(screen.getByRole("status")).toHaveTextContent("Terminal output is unavailable.");
  });

  it("shows watch failures and clears the status when the stream recovers", async () => {
    let listener: TerminalFeedListener | undefined;
    const outputSource = (next: TerminalFeedListener) => {
      listener = next;
      return () => undefined;
    };
    render(<XTermSurface terminalId="test-1" outputSource={outputSource} initialScrollback="" />);
    await flushFrame();
    act(() => listener?.onWatchError?.({ status: "error", code: "unavailable", retryable: true }));
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting to terminal…");
    act(() => listener?.onWatchError?.({ status: "error", code: "forbidden", retryable: false }));
    expect(screen.getByRole("status")).toHaveTextContent("Terminal access denied.");
    act(() =>
      listener?.onSnapshot?.({
        status: "ready",
        generation: "recovered",
        fromCursor: 0,
        toCursor: 0,
        data: "",
        processState: "running",
        terminalSize: null,
      }),
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("uses an immediate feed snapshot instead of stale caller scrollback", async () => {
    const snapshot: RemoteTerminalWatchResultReady = {
      status: "ready",
      generation: "remote-pty",
      fromCursor: 0,
      toCursor: 7,
      data: "history",
      processState: "running",
      terminalSize: null,
    };
    const outputSource = (listener: TerminalFeedListener) => {
      expect(listener.onSnapshot).toBeTypeOf("function");
      listener.onSnapshot?.(snapshot);
      listener.onOutput("live suffix");
      return () => undefined;
    };
    render(
      <XTermSurface terminalId="test-1" outputSource={outputSource} initialScrollback="stale" />,
    );
    await flushFrame();
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "history", "live suffix"]);
    expect(state.bridge.readTerminalScrollback).not.toHaveBeenCalled();
  });

  it("gates a remote snapshot's query replies and flushes subsequent live output after parsing", async () => {
    let listener: TerminalFeedListener | undefined;
    const outputSource = (next: TerminalFeedListener) => {
      listener = next;
      return () => undefined;
    };
    render(<XTermSurface terminalId="test-1" outputSource={outputSource} initialScrollback="" />);
    await flushFrame();
    expect(listener?.onSnapshot).toBeTypeOf("function");
    const data = "history\x1b[6n";
    act(() => {
      listener?.onSnapshot?.({
        status: "ready",
        generation: "remote-pty",
        fromCursor: 0,
        toCursor: data.length,
        data,
        processState: "running",
        terminalSize: null,
      });
      listener?.onOutput("new output");
    });
    await runWriteCallbacks(1);
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    const csiN = state.parserHandlers.find(
      (handler) => handler.kind === "csi" && (handler.id as { final?: string }).final === "n",
    );
    act(() => {
      expect(csiN?.callback([] as never)).toBe(false);
      onData("\x1b[1;1R");
    });
    expect(state.bridge.writeTerminal).not.toHaveBeenCalled();
    await flushFrame();
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", data, "new output"]);
  });

  it("answers a trailing DA1 query in a remote snapshot carrying repliesFromCursor", async () => {
    let listener: TerminalFeedListener | undefined;
    const outputSource = (next: TerminalFeedListener) => {
      listener = next;
      return () => undefined;
    };
    render(<XTermSurface terminalId="test-1" outputSource={outputSource} initialScrollback="" />);
    await flushFrame();
    expect(listener?.onSnapshot).toBeTypeOf("function");
    const data = "history\x1b[0c";
    act(() => {
      listener?.onSnapshot?.({
        status: "ready",
        generation: "remote-pty",
        fromCursor: 10,
        toCursor: 10 + data.length,
        data,
        processState: "running",
        terminalSize: null,
        // Absolute cursor of the trailing DA1: bytes from here on were
        // never streamed live, so this query must answer.
        repliesFromCursor: 10 + "history".length,
      });
      listener?.onOutput("new output");
    });
    // Barrier, then the historical prefix; its callback releases suppression
    // and queues the live suffix.
    await runWriteCallbacks(1);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "history"]);
    await runWriteCallbacks(1);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", "history", "\x1b[0c"]);

    // The parser dispatch no longer marks a reply scope (suppression was
    // released), so the built-in's DA1 reply reaches the PTY.
    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    const csiC = state.parserHandlers.find(
      (handler) => handler.kind === "csi" && (handler.id as { final?: string }).final === "c",
    );
    act(() => {
      expect(csiC?.callback([] as never)).toBe(false);
      onData("\x1b[?1;2c");
    });
    expect(state.bridge.writeTerminal).toHaveBeenCalledWith({
      threadId: "test-1",
      data: "\x1b[?1;2c",
    });
    await flushFrame();
    expect(state.writeLog.map((entry) => entry.data)).toEqual([
      "",
      "history",
      "\x1b[0c",
      "new output",
    ]);
  });

  it("drops a trailing DA1 query in the same remote snapshot without repliesFromCursor", async () => {
    let listener: TerminalFeedListener | undefined;
    const outputSource = (next: TerminalFeedListener) => {
      listener = next;
      return () => undefined;
    };
    render(<XTermSurface terminalId="test-1" outputSource={outputSource} initialScrollback="" />);
    await flushFrame();
    expect(listener?.onSnapshot).toBeTypeOf("function");
    const data = "history\x1b[0c";
    act(() => {
      listener?.onSnapshot?.({
        status: "ready",
        generation: "remote-pty",
        fromCursor: 10,
        toCursor: 10 + data.length,
        data,
        processState: "running",
        terminalSize: null,
      });
    });
    await runWriteCallbacks(1);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", data]);

    const onData = terminal().onData.mock.calls[0]![0] as unknown as (data: string) => void;
    const csiC = state.parserHandlers.find(
      (handler) => handler.kind === "csi" && (handler.id as { final?: string }).final === "c",
    );
    act(() => {
      expect(csiC?.callback([] as never)).toBe(false);
      onData("\x1b[?1;2c");
    });
    expect(state.bridge.writeTerminal).not.toHaveBeenCalled();
    await flushFrame();
  });

  // ── Geometry-aware snapshot replay ─────────────────────────────

  it("replays a geometry snapshot at recorded widths and restores the viewport", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    state.fitSize = { cols: 120, rows: 40 };
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="test-1"
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => undefined;
        }}
      />,
    );
    await flushFrame();
    expect(terminal().cols).toBe(120);
    expect(terminal().rows).toBe(40);
    terminal().resize.mockClear();

    const narrow = "narrow-frame";
    const wide = "wide-frame-😀";
    const data = narrow + wide;
    act(() => {
      listener?.onSnapshot?.({
        status: "ready",
        generation: "remote-pty",
        fromCursor: 0,
        toCursor: data.length,
        data,
        processState: "running",
        terminalSize: { cols: 120, rows: 40 },
        columnChanges: [
          { fromCursor: 0, columns: 48 },
          { fromCursor: narrow.length, columns: 100 },
        ],
      });
      listener?.onOutput("live tail");
    });

    // Barrier fired: the first span parses at its recorded 48 columns.
    await runWriteCallbacks(1);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", narrow]);
    expect(terminal().cols).toBe(48);

    // The second span resizes to 100 before its bytes are written.
    await runWriteCallbacks(1);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", narrow, wide]);
    expect(terminal().cols).toBe(100);

    // The last parse restores the viewport width, then the live output that
    // was buffered during hydration flushes at the restored geometry.
    await runWriteCallbacks(1);
    await flushFrame();
    expect(terminal().cols).toBe(120);
    expect(terminal().rows).toBe(40);
    expect(terminal().resize.mock.calls).toEqual([
      [48, 40],
      [100, 40],
      [120, 40],
    ]);
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", narrow, wide, "live tail"]);
  });

  it("keeps recorded replay widths away from the PTY and refits after restore", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const onTerminalResize = vi.fn<(size: TerminalSize) => void>();
    state.fitSize = { cols: 100, rows: 30 };
    let listener: TerminalFeedListener | undefined;
    const ref = createRef<XTermSurfaceHandle>();
    render(
      <XTermSurface
        ref={ref}
        terminalId="test-1"
        initialScrollback=""
        onTerminalResize={onTerminalResize}
        outputSource={(next) => {
          listener = next;
          return () => undefined;
        }}
      />,
    );
    await flushFrame();
    state.bridge.resizeTerminal.mockClear();
    onTerminalResize.mockClear();

    // Arm the debounced PTY resize path (large normal buffer), then pause a
    // geometry replay mid-parse at a synthetic width.
    terminal().buffer.normal.length = 250;
    act(() => ref.current?.refit());
    await flushFrame();
    const narrow = "narrow";
    const wide = "wide";
    const data = narrow + wide;
    act(() => {
      listener?.onSnapshot?.({
        status: "ready",
        generation: "remote-pty",
        fromCursor: 0,
        toCursor: data.length,
        data,
        processState: "running",
        terminalSize: { cols: 100, rows: 30 },
        columnChanges: [
          { fromCursor: 0, columns: 48 },
          { fromCursor: narrow.length, columns: 72 },
        ],
      });
    });
    await runWriteCallbacks(1);
    expect(terminal().cols).toBe(48);

    // The pending debounce fires mid-replay: the synthetic width must not
    // reach the host.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
    });
    expect(state.bridge.resizeTerminal).not.toHaveBeenCalled();
    expect(onTerminalResize).not.toHaveBeenCalled();

    // A manual refit during the pause defers too — fit must not clobber 48.
    // Wait only for the rAF tick: flushFrame would also drain the replay's
    // pending parse callbacks and end the paused state being asserted.
    act(() => ref.current?.refit());
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    });
    expect(terminal().cols).toBe(48);
    expect(state.bridge.resizeTerminal).not.toHaveBeenCalled();

    // Finish the replay: the wide span parses at 72, then 100 is restored.
    await runWriteCallbacks(1);
    await runWriteCallbacks(1);
    expect(terminal().cols).toBe(100);

    // The deferred real fit runs after restore; a changed fit size proves the
    // PTY saw viewport dimensions, never the recorded ones.
    state.fitSize = { cols: 115, rows: 36 };
    await flushFrame();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
    });
    await flushFrame();
    expect(state.bridge.resizeTerminal).toHaveBeenLastCalledWith({
      threadId: "test-1",
      cols: 115,
      rows: 36,
    });
    expect(onTerminalResize).toHaveBeenLastCalledWith({ cols: 115, rows: 36 });
    const sentCols = state.bridge.resizeTerminal.mock.calls.map(
      ([input]) => (input as { cols: number }).cols,
    );
    expect(sentCols).not.toContain(48);
    expect(sentCols).not.toContain(72);
  });

  it("drops a paused geometry replay's stale tail on reset", async () => {
    let listener: TerminalFeedListener | undefined;
    render(
      <XTermSurface
        terminalId="test-1"
        initialScrollback=""
        outputSource={(next) => {
          listener = next;
          return () => undefined;
        }}
      />,
    );
    await flushFrame();
    const narrow = "narrow";
    const staleWide = "stale-wide-span";
    const data = narrow + staleWide;
    act(() => {
      listener?.onSnapshot?.({
        status: "ready",
        generation: "remote-pty",
        fromCursor: 0,
        toCursor: data.length,
        data,
        processState: "running",
        terminalSize: null,
        columnChanges: [
          { fromCursor: 0, columns: 48 },
          { fromCursor: narrow.length, columns: 100 },
        ],
      });
    });
    await runWriteCallbacks(1);
    expect(terminal().cols).toBe(48);

    act(() => {
      listener?.onReset();
      listener?.onOutput("fresh");
    });
    await runWriteCallbacks(2);
    await flushFrame();

    // The queued wide span never parses; the reset wipes it, the viewport
    // width is restored, and live output flows normally afterwards.
    expect(state.writeLog.map((entry) => entry.data)).toEqual(["", narrow, "fresh"]);
    expect(terminal().cols).toBe(80);
    expect(terminal().reset).toHaveBeenCalledTimes(3);
  });

  // ── Activity / bell / title callbacks ───────────────────────────

  it("calls onActivity when onWriteParsed fires", async () => {
    const onActivity = vi.fn<() => void>();
    render(<XTermSurface terminalId="test-1" onActivity={onActivity} />);

    // Activity and scroll tracking are coalesced into a single rAF-gated handler.
    expect(terminal().onWriteParsed).toHaveBeenCalledTimes(1);
    const handler = terminal().onWriteParsed.mock.calls[0]![0] as unknown as () => void;

    act(() => handler());
    await flushFrame();
    expect(onActivity).toHaveBeenCalledTimes(1);
  });

  it("coalesces rapid onWriteParsed events into one rAF flush", async () => {
    const onActivity = vi.fn<() => void>();
    render(<XTermSurface terminalId="test-1" onActivity={onActivity} />);

    const handler = terminal().onWriteParsed.mock.calls[0]![0] as unknown as () => void;
    act(() => {
      handler();
      handler();
      handler();
    });
    await flushFrame();
    expect(onActivity).toHaveBeenCalledTimes(1);
  });

  it("calls onBell when bell fires", () => {
    const onBell = vi.fn<() => void>();
    render(<XTermSurface terminalId="test-1" onBell={onBell} />);

    expect(terminal().onBell).toHaveBeenCalledTimes(1);
    const handler = terminal().onBell.mock.lastCall![0] as unknown as () => void;

    act(() => handler());
    expect(onBell).toHaveBeenCalledTimes(1);
  });

  it("calls onTitleChange when title changes", () => {
    const onTitleChange = vi.fn<(title: string) => void>();
    render(<XTermSurface terminalId="test-1" onTitleChange={onTitleChange} />);

    expect(terminal().onTitleChange).toHaveBeenCalledTimes(1);
    const handler = terminal().onTitleChange.mock.lastCall![0] as unknown as (
      title: string,
    ) => void;

    act(() => handler("new title"));
    expect(onTitleChange).toHaveBeenCalledWith("new title");
  });

  it("does not focus terminal after a slow multi-event vertical touch scroll", async () => {
    const { container } = render(
      <XTermSurface terminalId="test-1" touchScrollEnabled suppressTouchKeyboard />,
    );
    await flushFrame();

    const mount = container.querySelector<HTMLElement>('[data-terminal-id="test-1"]');
    expect(mount).not.toBeNull();
    terminal().focus.mockClear();

    fireEvent.touchStart(mount!, { touches: [{ clientX: 120, clientY: 200 }] });
    fireEvent.touchMove(mount!, { touches: [{ clientX: 120, clientY: 204 }] });
    fireEvent.touchMove(mount!, { touches: [{ clientX: 120, clientY: 208 }] });
    fireEvent.touchMove(mount!, { touches: [{ clientX: 120, clientY: 213 }] });
    fireEvent.touchEnd(mount!, { touches: [] });

    expect(terminal().focus).not.toHaveBeenCalled();

    // A short tap (< 8px) still focuses the terminal on touchend.
    fireEvent.touchStart(mount!, { touches: [{ clientX: 120, clientY: 200 }] });
    fireEvent.touchMove(mount!, { touches: [{ clientX: 121, clientY: 202 }] });
    fireEvent.touchEnd(mount!, { touches: [] });

    expect(terminal().focus).toHaveBeenCalledTimes(1);
  });
});
