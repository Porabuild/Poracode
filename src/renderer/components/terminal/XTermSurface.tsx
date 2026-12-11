import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { ProgramStatusAddon } from "@xterm/addon-program-status";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { TerminalLinkProvider } from "./TerminalLinkProvider";
import {
  createTerminalFileLinkSource,
  type TerminalProjectFileScope,
} from "./terminalProjectFileLinks";
import { resolveTerminalColor } from "./terminalColors";
import { TerminalReplayGate } from "./terminalReplayGate";
import { TerminalWriteQueue } from "./terminalWriteQueue";
import { TerminalInputQueue, registerTerminalInputQueue } from "./terminalInputQueue";
import { readManagedLoopbackProcedureHost } from "@/renderer/remoteProcedureRouter";
import { TerminalFeedStatus } from "./TerminalFeedStatus";
import {
  applyTerminalFont,
  ensureCanvasFontWhitespaceSupport,
  loadTerminalFonts,
  resolveTerminalFontFamily,
} from "./terminalFonts";
import { Terminal } from "@xterm/xterm";
import { Button } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { ArrowDown } from "lucide-react";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS, type TerminalSize } from "@/shared/contracts";
import type { TerminalFeedListener } from "@/shared/remote/terminalFeed";
import type {
  RemoteTerminalWatchResultError,
  RemoteTerminalWatchResultReady,
} from "@/shared/remote/protocol";
import { segmentTerminalTranscript } from "@/shared/terminalTranscriptSegments";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadOutputStore } from "@/renderer/state/threadOutputStore";
import { retainRendererEventInterest } from "@/renderer/state/rendererEventInterests";
import { pairedTerminalOwner, watchRoutedTerminal } from "@/renderer/state/remoteTerminalFeed";
import { readClientRuntime } from "@/renderer/clientRuntime";
import { isMac, readBridge } from "@/renderer/bridge";
import { ContextMenu, type ContextMenuItem } from "@/renderer/components/common/ContextMenu";
import { useResolvedAppearance } from "@/renderer/components/ui/provider";
import { FindBar } from "@/renderer/components/find/FindBar";
import {
  clearActiveTerminalFind,
  setActiveTerminalFind,
} from "@/renderer/components/find/terminalFindBridge";
import { floatingGlassSurfaceClass } from "@/renderer/components/layout/floatingGlass";
import { useAppStore } from "@/renderer/state/appStore";
import {
  createXtermScreen,
  shouldPersistXtermInstance,
  stashXtermInstance,
  takeXtermInstance,
} from "./xtermInstanceCache";

/** Decoration colors for in-terminal find matches (kept in sync with the CSS
 * highlight colors used elsewhere: amber for matches, orange for the active). */
const TERMINAL_FIND_DECORATIONS = {
  matchBackground: "#facc1566",
  matchBorder: "#facc15",
  matchOverviewRuler: "#facc15",
  activeMatchBackground: "#f97316",
  activeMatchBorder: "#f97316",
  activeMatchColorOverviewRuler: "#f97316",
} as const;

export interface XTermSurfaceHandle {
  focus(): void;
  refit(): void;
  findNext(query: string): boolean;
  findPrevious(query: string): boolean;
  clearSearch(): void;
}

const TERMINAL_SCROLLBAR_WIDTH = 9;
const TERMINAL_INTERNAL_SCROLLBAR_WIDTH = 0.01;
/** Keep parser-side live output bounded while a large historical replay drains. */
const MAX_HYDRATION_BUFFER_CHARS = 1_000_000;
/** Avoid an unbounded resnapshot loop when output permanently outruns parsing. */
const MAX_HYDRATION_OVERFLOW_RESYNCS = 3;
/**
 * A hidden keep-alive surface queues its stream instead of parsing it. Retain
 * only the newest tail: when it becomes visible again the recent screen is
 * what matters, and a stale prefix is far cheaper than a hot hidden parser.
 */
const MAX_HIDDEN_OUTPUT_UNITS = 256 * 1024;

interface HiddenOutputBuffer {
  /** The xterm instance the bytes belong to; guards against id reuse. */
  terminal: Terminal;
  chunks: string[];
  units: number;
}

/**
 * Keyed by terminal id so output buffered by a hidden keep-alive surface
 * survives the hidden-host → visible-pane remount handoff.
 */
const hiddenOutputBuffers = new Map<string, HiddenOutputBuffer>();

// Terminal colors track the active theme by reading the same CSS custom
// properties the rest of the app uses, so presets (Dracula, Nord, ...) apply to
// the terminal too. The raw custom-property values use modern color syntax
// (`oklch(...)`, `color-mix(...)`) that xterm's renderer cannot parse, so each is
// normalized to an xterm-safe `#hex`/`rgba()` string; we fall back to fixed
// light/dark values when a property is unset or unparseable.
function getTerminalTheme(
  appearance: "light" | "dark",
  backgroundVar = "--content-background",
  element?: Element | null,
) {
  const rootStyles =
    typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
  const source = element?.isConnected ? window.getComputedStyle(element) : rootStyles;
  const readVar = (name: string) =>
    resolveTerminalColor(
      source?.getPropertyValue(name).trim() || rootStyles?.getPropertyValue(name).trim() || "",
    );

  const fallback =
    appearance === "dark"
      ? { background: "#2b2a2f", foreground: "#e7edf6", cursor: "#94bfff" }
      : { background: "#f1f1ef", foreground: "#132034", cursor: "#1d4c89" };

  return {
    background: readVar(backgroundVar) || fallback.background,
    foreground: readVar("--foreground") || fallback.foreground,
    cursor: readVar("--accent") || fallback.cursor,
    selectionBackground:
      appearance === "dark" ? "rgba(148, 191, 255, 0.24)" : "rgba(29, 76, 137, 0.16)",
  };
}

export const XTermSurface = forwardRef<
  XTermSurfaceHandle,
  {
    terminalId: string;
    readOnly?: boolean;
    enabled?: boolean;
    onReset?: () => void;
    onExited?: (exitCode: number | null) => void;
    onActivity?: () => void;
    onBell?: () => void;
    onTitleChange?: (title: string) => void;
    onTerminalResize?: (size: TerminalSize) => void;
    className?: string;
    baseFontSize?: number;
    openLinksInNativeBrowser?: boolean;
    /** A newly requested shell may not exist until its launch finishes. */
    awaitingStart?: boolean;
    /** Mobile browsers are more reliable with xterm's default DOM renderer. */
    preferDomRenderer?: boolean;
    /** Whether this mounted keep-alive surface is currently visible. */
    visible?: boolean;
    /** Keep xterm's local buffer at the canonical PTY size instead of fitting. */
    fixedTerminalSize?: TerminalSize;
    /** Whether a visual fit should resize the backing PTY. */
    resizeTerminalOnFit?: boolean;
    /**
     * Immutable project/worktree scope for PTYs that are not Thread rows
     * (DevTerminal tab shells). Captured at mount and resolved by this id at
     * activation — never the currently selected project. Plain/global terminals
     * omit it and keep URL-only behavior.
     */
    projectFileScope?: TerminalProjectFileScope;
    /** Translate touch drags into xterm wheel events for mobile/PWA terminals. */
    touchScrollEnabled?: boolean;
    /** Keep touch gestures from focusing xterm's hidden textarea. */
    suppressTouchKeyboard?: boolean;
    /**
     * CSS custom property the terminal background is read from. Surfaces that
     * sit directly on the app background (the mobile terminal screen) pass
     * `--background` so the canvas blends into the page.
     */
    themeBackgroundVar?: string;
    /**
     * Pluggable output feed. When provided (the remote PWA), the surface gets
     * PTY bytes / reset / exit through this subscription instead of the local
     * supervisor IPC event stream. Returns an unsubscribe.
     */
    outputSource?: (listener: TerminalFeedListener) => () => void;
    /**
     * Paired host that will own this terminal, when it is not registered yet (a shell
     * the panel starts after this surface mounts). Routing then follows the host
     * from the first byte instead of waiting for the shell to be owned.
     */
    outputOwner?: string;
    /** Override PTY input/resize for a terminal hosted on a remote Poracode server. */
    writeInput?: (data: string) => Promise<void>;
    resizeBackingTerminal?: (size: TerminalSize) => Promise<void>;
    /**
     * Initial scrollback to hydrate with, instead of reading it over the bridge
     * (the PWA already has it from the thread snapshot, or none for a fresh
     * shell). An empty string hydrates nothing but still skips the bridge read.
     */
    initialScrollback?: string;
  }
>(function XTermSurface(props, ref) {
  const {
    terminalId,
    readOnly = false,
    onReset,
    onExited,
    onActivity,
    onBell,
    onTitleChange,
    onTerminalResize,
    className,
    baseFontSize = 12,
    enabled = true,
    openLinksInNativeBrowser = false,
    awaitingStart = false,
    preferDomRenderer = false,
    visible = true,
    fixedTerminalSize,
    resizeTerminalOnFit = true,
    projectFileScope,
    touchScrollEnabled = false,
    suppressTouchKeyboard = false,
    themeBackgroundVar = "--content-background",
    outputSource,
    outputOwner,
    initialScrollback,
    writeInput,
    resizeBackingTerminal,
  } = props;
  const { t } = useLingui();
  const generationBannerRef = useRef(t`Terminal reconnected; some output may be missing.`);
  generationBannerRef.current = t`Terminal reconnected; some output may be missing.`;
  const terminalFontFamily = useSharedSettings((state) => state.terminalFontFamily);
  const appearance = useResolvedAppearance();
  const themePreset = useSharedSettings((state) => state.themePreset);
  const activeCustomTheme = useSharedSettings((state) =>
    state.customThemes.find((theme) => theme.id === state.themePreset),
  );
  const mountRef = useRef<HTMLDivElement | null>(null);
  const scrollbarTrackRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const onResetRef: RefObject<typeof onReset> = useRef(onReset);
  onResetRef.current = onReset;
  const onExitedRef: RefObject<typeof onExited> = useRef(onExited);
  onExitedRef.current = onExited;
  const onActivityRef: RefObject<typeof onActivity> = useRef(onActivity);
  onActivityRef.current = onActivity;
  const onBellRef: RefObject<typeof onBell> = useRef(onBell);
  onBellRef.current = onBell;
  const onTitleChangeRef: RefObject<typeof onTitleChange> = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const onTerminalResizeRef: RefObject<typeof onTerminalResize> = useRef(onTerminalResize);
  onTerminalResizeRef.current = onTerminalResize;
  const resizeBackingTerminalRef: RefObject<typeof resizeBackingTerminal> =
    useRef(resizeBackingTerminal);
  resizeBackingTerminalRef.current = resizeBackingTerminal;
  const baseFontSizeRef = useRef(baseFontSize);
  baseFontSizeRef.current = baseFontSize;
  const requestRefitRef = useRef<(() => void) | null>(null);
  const revealRef = useRef<(() => void) | null>(null);
  const flushHiddenOutputRef = useRef<(() => void) | null>(null);
  const setRendererVisibleRef = useRef<((visible: boolean) => void) | null>(null);
  const previousVisibleRef = useRef(visible);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const openLink = (uri: string) => {
    const bridge = readBridge();
    void (openLinksInNativeBrowser ? bridge.openExternalNative(uri) : bridge.openExternal(uri));
  };
  const [hasSelection, setHasSelection] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [watchError, setWatchError] = useState<RemoteTerminalWatchResultError | null>(null);
  const [inputFailed, setInputFailed] = useState(false);
  const [waitingForStart, setWaitingForStart] = useState(awaitingStart);
  const [scrollbar, setScrollbar] = useState({
    isVisible: false,
    thumbTopPercent: 0,
    thumbHeightPercent: 100,
  });
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findResult, setFindResult] = useState<{ count: number; index: number }>({
    count: 0,
    index: -1,
  });
  const [findOpenToken, setFindOpenToken] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  // Stable controller registered with the find bridge on focus so the global
  // Find command can open this terminal's find bar. Closure uses only stable
  // setters, so creating it once is safe.
  const findControllerRef = useRef({
    open: () => {
      setFindOpen(true);
      setFindOpenToken((token) => token + 1);
    },
  });

  useImperativeHandle(ref, () => ({
    focus() {
      // Never steal document focus for an invisible surface — a hidden
      // keep-alive terminal's agent asking for input must not capture
      // keystrokes meant for the visible view.
      if (!visibleRef.current) return;
      terminalRef.current?.focus();
    },
    refit() {
      requestRefitRef.current?.();
    },
    findNext(query: string) {
      return searchRef.current?.findNext(query) ?? false;
    },
    findPrevious(query: string) {
      return searchRef.current?.findPrevious(query) ?? false;
    },
    clearSearch() {
      searchRef.current?.clearDecorations();
    },
  }));

  // Terminal lifecycle: create ONCE when component mounts, destroy on unmount
  // Independent of `enabled` prop - terminals stay alive as long as the component exists
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) {
      return;
    }

    const mac = isMac();
    let isActive = true;
    let ptyEpoch = 0;
    let lastCols = -1;
    let lastRows = -1;
    let lastFitWidth = -1;
    let lastFitHeight = -1;
    let resizeFrame = 0;
    let ptyResizeTimer = 0;
    let scrollbackHydrationToken = 0;
    let hydratingScrollback = false;
    let pendingExit: { exitCode: number | null } | null = null;
    let bufferedOutputDuringHydration = "";
    let hydrationBufferOverflowed = false;
    let hydrationOverflowResyncs = 0;
    let liveOverflowResyncs = 0;
    let hydrationBlocked = false;
    let resubscribeOutput: (() => void) | null = null;
    let resetBeforeInitialHydration = false;
    let initialHydrationStarted = false;
    let receivedFeedSnapshot = false;
    let pendingGeneration: {
      fromCursor: number;
      generation: string;
      previousCursor: number | null;
    } | null = null;
    const eventInterest = outputSource ? null : retainRendererEventInterest("terminal", terminalId);
    // First live output proves the PTY exists after a launch-race drop.
    let refitOnFirstOutput = true;
    // Fit the canvas every frame for live visual feedback, but DEBOUNCE the PTY
    // resize RPC, mirroring VS Code's TerminalResizeDebouncer. A full-height
    // repaint-in-place TUI (Claude no-flicker, codex) re-emits its whole frame
    // on every SIGWINCH, and a continuous drag firing ~40 resizes/sec piled
    // those repaints up as duplicate frames in scrollback ("artifacts on top" +
    // a growing scrollbar). While the normal buffer is still small there is
    // nothing to orphan, so resize immediately (snappy, and cheap for alt-screen
    // apps whose normal buffer stays small); past the threshold, debounce so a
    // drag coalesces to one resize/repaint. Constants from microsoft/vscode
    // terminalResizeDebouncer.ts (DebounceResizeXDelay, StartDebouncingThreshold).
    const PTY_RESIZE_DEBOUNCE_MS = 100;
    const RESIZE_DEBOUNCE_BUFFER_THRESHOLD = 200;

    // Resolve the PTY backend: a caller-provided override (a terminal hosted on
    // a remote Poracode server) or the local supervisor bridge. Pin input to
    // this terminal's host; queued bytes must never follow a new target.
    let inputBridge = readBridge();
    let inputHost = readClientRuntime().procedures;
    let inputOwner = pairedTerminalOwner(terminalId)?.desktopId;
    let inputManagedHost = readManagedLoopbackProcedureHost();
    let inputStarted = false;
    const inputQueue = new TerminalInputQueue(
      (data) =>
        writeInput ? writeInput(data) : inputBridge.writeTerminal({ threadId: terminalId, data }),
      () => {
        // Deferred shells acquire their owner after the surface mounts.
        if (!inputStarted) {
          inputBridge = readBridge();
          inputHost = readClientRuntime().procedures;
          inputOwner = pairedTerminalOwner(terminalId)?.desktopId;
          inputManagedHost = readManagedLoopbackProcedureHost();
          inputStarted = true;
        }
        return (
          isActive &&
          readClientRuntime().procedures === inputHost &&
          pairedTerminalOwner(terminalId)?.desktopId === inputOwner &&
          (inputOwner !== undefined || readManagedLoopbackProcedureHost() === inputManagedHost)
        );
      },
      () => setInputFailed(true),
    );
    setInputFailed(false);
    const unregisterInput = readOnly
      ? () => inputQueue.dispose()
      : registerTerminalInputQueue(terminalId, inputQueue);
    const resizeBackingPty = (size: TerminalSize): Promise<void> =>
      resizeBackingTerminalRef.current
        ? resizeBackingTerminalRef.current(size)
        : readBridge().resizeTerminal({ threadId: terminalId, cols: size.cols, rows: size.rows });
    const backingTerminalSize = (): TerminalSize => ({
      cols: Math.min(terminal.cols, MAX_TERMINAL_COLS),
      rows: Math.min(terminal.rows, MAX_TERMINAL_ROWS),
    });

    // Force the live agent to repaint a clean full frame. On reopen the PTY kept
    // running at the same winsize, so a fresh same-size fit issues a no-op
    // TIOCSWINSZ that the kernel never turns into SIGWINCH — a no-alt-screen
    // repaint-in-place agent (Claude Code's no-flicker TUI, Command Code) thus
    // never redraws and its bottom input row can be missing until the user
    // manually resizes the window. Send one deliberate winsize delta so the
    // kernel delivers SIGWINCH and the agent emits a fresh frame over the
    // (possibly stale / byte-sliced) replayed scrollback.
    const forceAgentRepaint = () => {
      if (!isActive || !visibleRef.current || !resizeTerminalOnFit || fixedTerminalSize) return;
      // Recorded replay widths are temporary; hydration completion repaints
      // once the viewport width is restored.
      if (replayGate.replayingAtRecordedColumns) return;
      const { cols, rows } = backingTerminalSize();
      if (cols < 20 || rows < 5) return;
      // Pin our throttle bookkeeping to the REAL size so the next doFit doesn't
      // also fire a (now-redundant) resize for the same dimensions.
      lastCols = cols;
      lastRows = rows;
      const intermediateRows = rows > 5 ? rows - 1 : rows + 1;
      void resizeBackingPty({ cols, rows: intermediateRows }).catch(() => {});
      requestAnimationFrame(() => {
        if (!isActive) return;
        void resizeBackingPty({ cols, rows }).catch(() => {});
      });
    };

    const finishPendingExit = () => {
      if (!pendingExit) return;
      const { exitCode } = pendingExit;
      pendingExit = null;
      handleExited(exitCode);
    };

    // End the hydration window: flush output that arrived while the replay was
    // parsing, then nudge repaint-in-place agents over the restored frame.
    const finishHydration = (token: number, restoredScrollback: boolean) => {
      if (!isActive || token !== scrollbackHydrationToken) {
        return;
      }
      hydratingScrollback = false;
      if (restoredScrollback) hydrated = true;
      if (hydrationBufferOverflowed) {
        // The replay was followed by a known gap. Do not let a previously
        // cached terminal be stashed as hydrated while recovery is pending.
        hydrated = false;
        hydrationBufferOverflowed = false;
        bufferedOutputDuringHydration = "";
        finishPendingExit();
        if (hydrationOverflowResyncs >= MAX_HYDRATION_OVERFLOW_RESYNCS) {
          hydrationOverflowResyncs = 0;
          hydrationBlocked = true;
          setWatchError({ status: "error", code: "unavailable", retryable: false });
          return;
        }
        hydrationOverflowResyncs += 1;
        // The buffered suffix is incomplete and cannot be safely appended to
        // the replay. Re-read the authoritative local transcript, or force a
        // fresh remote cursor baseline when this surface is feed-backed.
        if (resubscribeOutput) {
          // Older/live-only feeds may not answer a rewatch with a baseline.
          // Keep dropping live bytes until a snapshot or PTY reset proves that
          // the cursor gap has been repaired.
          hydrationBlocked = true;
          setWatchError({ status: "error", code: "unavailable", retryable: true });
          resubscribeOutput();
        } else {
          hydrateScrollback(true);
        }
        return;
      }
      hydrationOverflowResyncs = 0;
      if (bufferedOutputDuringHydration.length > 0) {
        const bufferedOutput = bufferedOutputDuringHydration;
        bufferedOutputDuringHydration = "";
        writeLiveOutput(bufferedOutput);
      }
      if (pendingExit && token === scrollbackHydrationToken) {
        finishPendingExit();
        return;
      }
      if (restoredScrollback && token === scrollbackHydrationToken && !hydrationBlocked) {
        forceAgentRepaint();
      }
    };

    const hydrateScrollback = (requireAuthoritativeScrollback = false) => {
      const token = ++scrollbackHydrationToken;
      hydratingScrollback = true;
      hydrationBlocked = false;
      hydrated = false;
      bufferedOutputDuringHydration = "";
      // Every replay path funnels through replayGate: replay bytes must parse
      // with query replies suppressed (historical DA1/DSR/OSC queries would
      // otherwise be answered to the live PTY), and live output that arrives
      // while they parse is buffered until the replay has fully parsed.
      const beginReplay = (scrollback: string) => {
        hydrated = true;
        writeQueue.clear();
        replayGate.begin(scrollback, {
          before: resetTerminal,
          complete: () => finishHydration(token, scrollback.length > 0),
        });
      };
      // Caller-supplied scrollback (the PWA thread snapshot) needs no bridge
      // round-trip; an empty string hydrates nothing.
      if (initialScrollback !== undefined && !requireAuthoritativeScrollback) {
        if (initialScrollback.length > 0) {
          beginReplay(initialScrollback);
        } else {
          hydratingScrollback = false;
          hydrated = true;
        }
        return;
      }
      let restoredScrollback = false;
      // Prefer the renderer-side accumulator (threadOutputStore): it keeps a
      // bounded append-only copy of this thread's PTY bytes across pane
      // switches, so re-opening a repaint-in-place agent (Claude no-flicker,
      // Command Code) restores what the terminal actually displayed. The
      // supervisor transcript read remains the fallback (e.g. when the store
      // was reset or this surface mounted before any output was fed).
      const localScrollback = useThreadOutputStore.getState().readTail(terminalId, 100_000);
      // The local accumulator is authoritative only while an interest lease
      // remained active through a short pane hand-off. Once the backend has
      // unsubscribed this thread, hidden output can create a gap; rehydrate
      // that case from the supervisor transcript instead.
      if (
        !requireAuthoritativeScrollback &&
        eventInterest?.continuous &&
        localScrollback.length > 0
      ) {
        beginReplay(localScrollback);
        return;
      }
      void readBridge()
        .readTerminalScrollback({ threadId: terminalId })
        .then((scrollback) => {
          // If the accumulator already hydrated (or was invalidated by a
          // thread-reset), don't replay the transcript over it.
          if (restoredScrollback || !isActive || token !== scrollbackHydrationToken) {
            return;
          }
          hydrated = true;
          if (scrollback.length > 0 || requireAuthoritativeScrollback) {
            restoredScrollback = true;
            beginReplay(scrollback);
          }
        })
        .catch(() => {
          if (requireAuthoritativeScrollback && isActive && token === scrollbackHydrationToken) {
            hydrationBlocked = true;
            setWatchError({ status: "error", code: "unavailable", retryable: false });
          }
        })
        .finally(() => {
          // When the bridge yielded nothing hydratable no gate session ends
          // the window — close it here so live output keeps flowing.
          if (restoredScrollback || !isActive || token !== scrollbackHydrationToken) {
            return;
          }
          if (requireAuthoritativeScrollback && hydrationBlocked) {
            hydratingScrollback = false;
            bufferedOutputDuringHydration = "";
            finishPendingExit();
            return;
          }
          finishHydration(token, false);
        });
    };
    const clearHiddenOutput = () => {
      hiddenOutputBuffers.delete(terminalId);
    };
    const bufferHiddenOutput = (data: string) => {
      if (data.length === 0) return;
      if (data.length >= MAX_HIDDEN_OUTPUT_UNITS) {
        hiddenOutputBuffers.set(terminalId, {
          terminal,
          chunks: [data.slice(data.length - MAX_HIDDEN_OUTPUT_UNITS)],
          units: MAX_HIDDEN_OUTPUT_UNITS,
        });
        return;
      }
      const existing = hiddenOutputBuffers.get(terminalId);
      const buffer =
        existing?.terminal === terminal ? existing : { terminal, chunks: [], units: 0 };
      buffer.chunks.push(data);
      buffer.units += data.length;
      let dropped = 0;
      // Evict whole older chunks so the retained tail stays bounded.
      while (buffer.units > MAX_HIDDEN_OUTPUT_UNITS && dropped < buffer.chunks.length - 1) {
        buffer.units -= buffer.chunks[dropped]!.length;
        dropped += 1;
      }
      if (dropped > 0) buffer.chunks.splice(0, dropped);
      hiddenOutputBuffers.set(terminalId, buffer);
    };
    const resetForNewPty = () => {
      ptyEpoch += 1;
      inputBridge = readBridge();
      inputHost = readClientRuntime().procedures;
      inputOwner = pairedTerminalOwner(terminalId)?.desktopId;
      inputManagedHost = readManagedLoopbackProcedureHost();
      inputStarted = false;
      inputQueue.reset();
      setInputFailed(false);
      pendingExit = null;
      if (!initialHydrationStarted) resetBeforeInitialHydration = true;
      scrollbackHydrationToken++;
      hydratingScrollback = false;
      bufferedOutputDuringHydration = "";
      hydrationBufferOverflowed = false;
      hydrationOverflowResyncs = 0;
      liveOverflowResyncs = 0;
      hydrationBlocked = false;
      hydrated = true;
      writeQueue.clear();
      clearHiddenOutput();
      resetTerminal();
      if (!writeQueue.idle) {
        terminal.write("", () => {
          if (!writeQueue.disposed) resetTerminal();
        });
      }
      // A replay chunk may already be queued behind this reset. Wipe again
      // once it has fully parsed (the gate runs the cleanup between the stale
      // chunk and anything queued later) so historical text cannot land in the
      // fresh buffer; its queries were suppressed while parsing.
      replayGate.cancel(resetTerminal);
      onResetRef.current?.();
    };

    const cached = takeXtermInstance(terminalId);
    const restored = cached !== undefined;
    let hydrated = cached?.hydrated ?? false;
    const screen = cached?.screen ?? createXtermScreen();
    const terminal =
      cached?.terminal ??
      new Terminal({
        allowProposedApi: true,
        cursorBlink: false,
        cursorStyle: "bar",
        cursorInactiveStyle: "outline",
        scrollback: 5_000,
        scrollSensitivity: useSharedSettings.getState().scrollSpeed,
        fastScrollSensitivity: 10,
        // Keep xterm's internal scrollbar gutter effectively zero; Poracode
        // renders the visible scrollbar outside the terminal content area.
        scrollbar: { width: TERMINAL_INTERNAL_SCROLLBAR_WIDTH },
        fontSize: baseFontSizeRef.current,
        fontFamily: resolveTerminalFontFamily(useSharedSettings.getState().terminalFontFamily),
        fontWeight: "normal",
        fontWeightBold: "bold",
        letterSpacing: 0,
        lineHeight: 1,
        minimumContrastRatio: 4.5,
        rescaleOverlappingGlyphs: true,
        macOptionIsMeta: true,
        wordSeparator: " ()[]{}'\",;:",
        theme: getTerminalTheme(appearance, themeBackgroundVar, mountRef.current),
        vtExtensions: {
          kittyKeyboard: true,
          win32InputMode: true,
          colorSchemeQuery: true,
          kittySgrBoldFaintControl: true,
        },
        // OSC 8 hyperlinks (e.g. Next.js' "Local: http://localhost:3000" in WSL
        // emits \x1b]8;;URL\x07...\x1b]8;;\x07). Without a handler, xterm falls
        // back to a browser confirm() dialog; we route to the default browser.
        linkHandler: {
          activate: (_event, uri) => {
            openLink(uri);
          },
        },
      });
    const writeQueue = cached?.writeQueue ?? new TerminalWriteQueue(terminal);
    const fit = cached?.fit ?? new FitAddon();
    const programStatus = cached?.programStatus ?? new ProgramStatusAddon();
    const resetTerminal = () => {
      terminal.reset();
      programStatus.clear();
    };

    terminalRef.current = terminal;
    fitRef.current = fit;

    const flushPtyResize = () => {
      ptyResizeTimer = 0;
      if (!isActive) return;
      // A geometry replay resizes the terminal to recorded widths; those are
      // not the viewport's, so they must never reach the backing PTY.
      // Invalidate the last fit and requeue so the real size is sent after
      // the replay restores the viewport width.
      if (replayGate.replayingAtRecordedColumns) {
        lastFitWidth = -1;
        lastFitHeight = -1;
        scheduleResize();
        return;
      }
      const { cols, rows } = backingTerminalSize();
      if (cols === lastCols && rows === lastRows) return;
      if (cols < 20 || rows < 5) return;

      lastCols = cols;
      lastRows = rows;

      onTerminalResizeRef.current?.({ cols, rows });

      void resizeBackingPty({ cols, rows }).catch(() => {
        // Ignore errors.
      });
    };

    const doFit = () => {
      if (!isActive || !mount) return;
      // The parking host has no authoritative terminal dimensions.
      if (!visibleRef.current) return;

      // A geometry replay temporarily resizes the terminal to recorded PTY
      // widths; fitting now would overwrite them and pin bogus dimensions.
      // Requeue the coalesced fit so the real viewport is applied after the
      // replay restores the width.
      if (replayGate.replayingAtRecordedColumns) {
        scheduleResize();
        return;
      }

      const width = mount.clientWidth;
      const height = mount.clientHeight;

      if (width === 0 || height === 0) {
        return;
      }

      if (width === lastFitWidth && height === lastFitHeight) {
        return;
      }
      lastFitWidth = width;
      lastFitHeight = height;

      // Shrink font in narrow/short panes (split panes, side panel, etc.) so
      // more columns fit before the agent's TUI starts hard-wrapping.
      const base = baseFontSizeRef.current;
      const desiredFontSize =
        width < 360 || height < 240 ? base - 2 : width < 540 || height < 360 ? base - 1 : base;
      if (terminal.options.fontSize !== desiredFontSize) {
        terminal.options.fontSize = desiredFontSize;
      }

      // A no-alt-screen full-height TUI (Claude no-flicker, Command Code)
      // repaints in the main buffer, so a row change during a refit can leave
      // the viewport parked on stale scrollback instead of the live frame —
      // reading as "the window resized but the terminal scrolled instead of
      // repainting". Re-pin to the bottom after fitting, but only when the user
      // hadn't deliberately scrolled up (so we never steal an intentional
      // scroll-back). In an alternate-screen buffer baseY is 0, so this is a
      // no-op there.
      const wasPinnedToBottom = terminal.buffer.active.viewportY >= terminal.buffer.active.baseY;

      if (fixedTerminalSize) {
        if (terminal.cols !== fixedTerminalSize.cols || terminal.rows !== fixedTerminalSize.rows) {
          terminal.resize(fixedTerminalSize.cols, fixedTerminalSize.rows);
        }
        lastCols = fixedTerminalSize.cols;
        lastRows = fixedTerminalSize.rows;
        onTerminalResizeRef.current?.(fixedTerminalSize);
        if (wasPinnedToBottom) {
          terminal.scrollToBottom();
        }
        return;
      }

      fit.fit();

      if (wasPinnedToBottom) {
        terminal.scrollToBottom();
      }

      // Resize immediately while the normal buffer is small (nothing to orphan
      // yet); once it holds real content, debounce so a continuous drag settles
      // to one resize/repaint instead of a per-frame storm. Restart the timer on
      // every fit so only the final size reaches the agent.
      if (ptyResizeTimer !== 0) {
        clearTimeout(ptyResizeTimer);
        ptyResizeTimer = 0;
      }
      if (!resizeTerminalOnFit) {
        onTerminalResizeRef.current?.(backingTerminalSize());
      } else if (terminal.buffer.normal.length < RESIZE_DEBOUNCE_BUFFER_THRESHOLD) {
        flushPtyResize();
      } else {
        ptyResizeTimer = window.setTimeout(() => {
          flushPtyResize();
        }, PTY_RESIZE_DEBOUNCE_MS) as unknown as number;
      }
    };

    const scheduleResize = () => {
      if (!isActive || resizeFrame !== 0) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        if (!isActive) return;
        doFit();
      });
    };

    requestRefitRef.current = () => {
      lastFitWidth = -1;
      lastFitHeight = -1;
      lastCols = -1;
      lastRows = -1;
      scheduleResize();
    };
    revealRef.current = () => {
      requestRefitRef.current?.();
      requestAnimationFrame(() => {
        if (!isActive) return;
        terminal.refresh(0, terminal.rows - 1);
        forceAgentRepaint();
      });
    };

    const search = cached?.search ?? new SearchAddon();
    searchRef.current = search;
    const searchResultsDisposable = search.onDidChangeResults((event) => {
      setFindResult({ count: event.resultCount, index: event.resultIndex });
    });
    const findController = findControllerRef.current;
    const onTerminalFocusIn = () => setActiveTerminalFind(findController);
    mount.addEventListener("focusin", onTerminalFocusIn);

    const sessionDisposables: Array<{ dispose(): void }> = [];
    // Attach the screen node before opening the terminal: xterm measures cell
    // dimensions from the live DOM at open() (Emdash), and a detached
    // container yields falsy measurements — WidthCache throws in jsdom and
    // mis-measures glyphs in a real browser.
    mount.appendChild(screen);
    if (!restored) {
      terminal.loadAddon(fit);
      terminal.loadAddon(search);
      const unicode11 = new Unicode11Addon();
      terminal.loadAddon(unicode11);
      terminal.unicode.activeVersion = "11";
      terminal.loadAddon(new ClipboardAddon());
      terminal.loadAddon(programStatus);
      terminal.open(screen);
    }
    const linkDisposable = terminal.registerLinkProvider(
      new TerminalLinkProvider(
        terminal,
        (_event, uri) => {
          openLink(uri);
        },
        // Resolve file:line refs from the PTY's own project/worktree. Thread
        // terminals use their row; DevTerminal tab shells use the immutable
        // explicit scope captured at mount. Plain/global terminals keep
        // URL-only behavior.
        createTerminalFileLinkSource(terminalId, projectFileScope),
      ),
    );
    const focusTerminalOnPointerDown = (event: PointerEvent) => {
      if (suppressTouchKeyboard && event.pointerType === "touch") {
        event.stopPropagation();
        return;
      }
      terminal.focus();
    };
    mount.addEventListener("pointerdown", focusTerminalOnPointerDown, { capture: true });

    let touchScrollY: number | null = null;
    let touchScrollRemainder = 0;
    // Resolved once: xterm creates the viewport synchronously in open() and keeps
    // it for the surface's lifetime, so we skip a DOM query per touchmove.
    const touchWheelTarget =
      mount.querySelector(".xterm-viewport") ?? mount.querySelector(".xterm") ?? mount;
    const dispatchWheelFromTouch = (touch: Touch, deltaY: number) => {
      const wheelEvent = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX: touch.clientX,
        clientY: touch.clientY,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        deltaY,
      });
      return !touchWheelTarget.dispatchEvent(wheelEvent);
    };
    const onTouchStart = (event: TouchEvent) => {
      if (!touchScrollEnabled) return;
      event.stopPropagation();
      if (suppressTouchKeyboard) {
        event.preventDefault();
      }
      if (event.touches.length !== 1) {
        touchScrollY = null;
        touchScrollRemainder = 0;
        return;
      }
      touchScrollY = event.touches[0]?.clientY ?? null;
      touchScrollRemainder = 0;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!touchScrollEnabled) return;
      if (touchScrollY === null || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      event.preventDefault();
      event.stopPropagation();

      const deltaY = touchScrollY - touch.clientY;
      touchScrollY = touch.clientY;
      if (deltaY === 0) return;
      if (dispatchWheelFromTouch(touch, deltaY)) return;

      const rowHeight = terminal.rows > 0 ? mount.clientHeight / terminal.rows : 0;
      if (rowHeight <= 0) return;
      const rawLines = deltaY / rowHeight + touchScrollRemainder;
      const lines = rawLines > 0 ? Math.floor(rawLines) : Math.ceil(rawLines);
      touchScrollRemainder = rawLines - lines;
      if (lines === 0) return;

      terminal.scrollLines(lines);
      checkScrollPosition();
    };
    const onTouchEnd = () => {
      touchScrollY = null;
      touchScrollRemainder = 0;
    };
    mount.addEventListener("touchstart", onTouchStart, { capture: true, passive: false });
    mount.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    mount.addEventListener("touchend", onTouchEnd, { capture: true });
    mount.addEventListener("touchcancel", onTouchEnd, { capture: true });

    // ── WebGL renderer with DOM fallback ────────────────────────
    // Keep terminal buffers and image parsers alive while hidden, but release
    // the GPU renderer until the surface becomes visible again.
    let webglAddon: WebglAddon | null = null;
    let webglContextLossDisposable: { dispose(): void } | null = null;
    let webglUnavailable = preferDomRenderer;
    const setRendererVisible = (isVisible: boolean) => {
      if (!isVisible) {
        webglContextLossDisposable?.dispose();
        webglContextLossDisposable = null;
        webglAddon?.dispose();
        webglAddon = null;
        return;
      }
      if (webglAddon || webglUnavailable) return;
      try {
        ensureCanvasFontWhitespaceSupport();
        webglAddon = new WebglAddon();
        webglContextLossDisposable = webglAddon.onContextLoss(() => {
          webglUnavailable = true;
          setRendererVisible(false);
        });
        terminal.loadAddon(webglAddon);
      } catch {
        webglUnavailable = true;
        setRendererVisible(false);
      }
    };
    setRendererVisibleRef.current = setRendererVisible;
    setRendererVisible(!restored || visibleRef.current);
    if (!restored) terminal.loadAddon(new ImageAddon());

    // Query-reply gate for scrollback hydration. Created after every addon
    // that registers parser handlers (ImageAddon answers DA1/XTSMGRAPHICS,
    // ClipboardAddon answers OSC 52 reads) so the gate's handlers dispatch
    // ahead of them — see terminalQuerySuppression.ts.
    const replayGate = cached?.replayGate ?? new TerminalReplayGate(terminal);

    sessionDisposables.push(
      terminal.onBell(() => {
        onBellRef.current?.();
      }),
    );

    sessionDisposables.push(
      terminal.onTitleChange((title) => {
        onTitleChangeRef.current?.(title);
      }),
    );

    // ── Coalesced onWriteParsed handler ─────────────────────────
    // Both activity reporting and scroll-position tracking key off
    // parsed-write events; coalesce into one rAF-gated callback so we
    // do at most one setState per frame regardless of chunk frequency.
    const SCROLL_THRESHOLD = 15;
    let wasScrolledUp = false;
    let scrollCheckPending = false;
    const checkScrollPosition = () => {
      const scrolledUp =
        terminal.buffer.active.baseY - terminal.buffer.active.viewportY > SCROLL_THRESHOLD;
      if (scrolledUp !== wasScrolledUp) {
        wasScrolledUp = scrolledUp;
        setShowScrollDown(scrolledUp);
      }

      const maxScroll = terminal.buffer.active.baseY;
      if (maxScroll <= 0) {
        setScrollbar((previous) =>
          previous.isVisible
            ? { isVisible: false, thumbTopPercent: 0, thumbHeightPercent: 100 }
            : previous,
        );
        return;
      }

      const totalRows = terminal.buffer.active.baseY + terminal.rows;
      const thumbHeightPercent = Math.max(8, Math.min(100, (terminal.rows / totalRows) * 100));
      const thumbTopPercent = Math.min(
        100 - thumbHeightPercent,
        (terminal.buffer.active.viewportY / maxScroll) * (100 - thumbHeightPercent),
      );
      setScrollbar((previous) =>
        previous.isVisible &&
        Math.abs(previous.thumbTopPercent - thumbTopPercent) < 0.1 &&
        Math.abs(previous.thumbHeightPercent - thumbHeightPercent) < 0.1
          ? previous
          : { isVisible: true, thumbTopPercent, thumbHeightPercent },
      );
    };
    const scheduleParsedFlush = () => {
      if (scrollCheckPending) return;
      scrollCheckPending = true;
      requestAnimationFrame(() => {
        scrollCheckPending = false;
        onActivityRef.current?.();
        checkScrollPosition();
      });
    };
    sessionDisposables.push(terminal.onWriteParsed(scheduleParsedFlush));
    sessionDisposables.push(terminal.onScroll(scheduleParsedFlush));

    // ── Selection tracking ───────────────────────────────────────
    sessionDisposables.push(
      terminal.onSelectionChange(() => {
        setHasSelection(terminal.hasSelection());
      }),
    );

    // ── Copy shortcut: Ctrl+C / Cmd+C ───────────────────────────
    // Single Ctrl+C with selection → copy. Rapid Ctrl+C (within
    // 500 ms of a copy) → pass through as SIGINT so agents can
    // be interrupted with the usual double-Ctrl+C pattern.
    // attachCustomKeyEventHandler does not return a disposable, so bind
    // once when the instance is created — not again on cache restore.
    if (!restored) {
      let lastCopyTime = 0;
      terminal.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown" || event.shiftKey || event.altKey) {
          return true;
        }

        const modKey = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (!modKey) return true;

        // ── Paste: Ctrl+V / Cmd+V ───────────────────────────────────
        if (event.code === "KeyV" && !readOnly) {
          event.preventDefault();
          navigator.clipboard.readText().then(
            (text) => {
              if (text) {
                terminal.paste(text);
              }
            },
            // Swallow NotAllowedError (e.g. window not focused) — paste is a
            // best-effort UX action; failure must not crash the renderer.
            () => {},
          );
          return false;
        }

        // ── Close pane: Ctrl+W / Cmd+W ─────────────────────────────
        // Let the event bubble to the window handler instead of
        // being consumed as terminal word-erase.
        if (event.code === "KeyW") {
          return false;
        }

        // ── Copy: Ctrl+C / Cmd+C ───────────────────────────────────
        if (event.code === "KeyC") {
          if (terminal.hasSelection()) {
            const now = Date.now();
            // On non-Mac, let rapid Ctrl+C through as SIGINT
            if (!mac && now - lastCopyTime < 500) {
              return true;
            }
            void navigator.clipboard.writeText(terminal.getSelection());
            terminal.clearSelection();
            lastCopyTime = now;
            return false;
          }
        }

        return true;
      });
    }

    if (!readOnly) {
      sessionDisposables.push(
        terminal.onData((data) => {
          if (replayGate.shouldDropReply(data)) return;
          inputQueue.enqueue(data);
        }),
      );
    }

    const resizeObserver = new ResizeObserver(() => {
      scheduleResize();
    });
    resizeObserver.observe(mount);

    // Terminal lifecycle feed (stays alive for the terminal's whole lifecycle).
    // Output/reset/exit handlers are shared between the local supervisor IPC
    // stream (desktop) and a caller-provided feed (the remote PWA's WebSocket).
    const handleReset = () => {
      setWatchError(null);
      resetForNewPty();
    };
    const flushHiddenOutput = () => {
      const buffer = hiddenOutputBuffers.get(terminalId);
      if (!buffer) return;
      hiddenOutputBuffers.delete(terminalId);
      if (buffer.terminal !== terminal || buffer.chunks.length === 0) return;
      writeQueue.write(buffer.chunks.join(""));
    };
    flushHiddenOutputRef.current = flushHiddenOutput;
    const writeLiveOutput = (data: string) => {
      if (!visibleRef.current) {
        bufferHiddenOutput(data);
        return;
      }
      if (hiddenOutputBuffers.has(terminalId)) flushHiddenOutput();
      const wasIdle = writeQueue.idle;
      if (writeQueue.write(data)) {
        if (wasIdle) liveOverflowResyncs = 0;
        return;
      }
      writeQueue.clear();
      hydrated = false;
      hydrationBlocked = true;
      if (liveOverflowResyncs >= MAX_HYDRATION_OVERFLOW_RESYNCS) {
        setWatchError({ status: "error", code: "unavailable", retryable: false });
        return;
      }
      liveOverflowResyncs += 1;
      setWatchError({ status: "error", code: "unavailable", retryable: true });
      if (resubscribeOutput) resubscribeOutput();
      else hydrateScrollback(true);
    };
    const handleOutput = (data: string) => {
      setWaitingForStart(false);
      // Live output proves the PTY exists even while historical bytes are
      // hydrating. Deliver the launch resize before buffering the display.
      if (refitOnFirstOutput) {
        refitOnFirstOutput = false;
        requestRefitRef.current?.();
      }
      if (hydrationBlocked) return;
      if (hydratingScrollback) {
        if (bufferedOutputDuringHydration.length + data.length > MAX_HYDRATION_BUFFER_CHARS) {
          // Once one chunk crosses the cap, discard the whole pending suffix;
          // flushing a partial stream would create a cursor gap and render a
          // plausible-looking but incorrect terminal.
          hydrationBufferOverflowed = true;
          bufferedOutputDuringHydration = "";
          return;
        }
        bufferedOutputDuringHydration += data;
        return;
      }
      writeLiveOutput(data);
    };
    const handleExited = (exitCode: number | null) => {
      inputQueue.dispose();
      if (hydratingScrollback) {
        pendingExit = { exitCode };
        return;
      }
      const epoch = ptyEpoch;
      writeQueue.flush();
      terminal.write("", () => {
        if (writeQueue.disposed || epoch !== ptyEpoch) return;
        programStatus.processExited();
        if (isActive) onExitedRef.current?.(exitCode);
      });
    };
    const handleGenerationBoundary = (
      boundary: { fromCursor: number; generation: string },
      previousCursor: number | null,
    ) => {
      inputQueue.reset();
      if (bufferedOutputDuringHydration) writeLiveOutput(bufferedOutputDuringHydration);
      bufferedOutputDuringHydration = "";
      writeQueue.flush();
      scrollbackHydrationToken++;
      hydratingScrollback = true;
      pendingGeneration = { ...boundary, previousCursor };
    };
    const handleSnapshot = (snapshot: RemoteTerminalWatchResultReady) => {
      setWaitingForStart(false);
      setWatchError(null);
      hydrationBlocked = false;
      receivedFeedSnapshot = true;
      const token = ++scrollbackHydrationToken;
      hydratingScrollback = true;
      hydrated = false;
      bufferedOutputDuringHydration = "";
      hydrationBufferOverflowed = false;
      clearHiddenOutput();
      const pending =
        pendingGeneration?.generation === snapshot.generation ? pendingGeneration : null;
      pendingGeneration = null;
      if (pending) writeQueue.flush();
      else writeQueue.clear();
      // A feed baseline replaces the display. Its historical queries must not
      // produce replies to the current PTY while reconciled live bytes wait.
      const complete = () => finishHydration(token, snapshot.data.length > 0);
      // A snapshot carrying recorded PTY widths replays each width-homogeneous
      // span at its own columns; unknown spans fall back to the viewport width
      // inside the gate. Fieldless snapshots keep the legacy single write.
      const replayFrom = pending
        ? Math.max(
            snapshot.fromCursor,
            Math.min(pending.previousCursor ?? pending.fromCursor, pending.fromCursor),
          )
        : snapshot.fromCursor;
      const replayData = snapshot.data.slice(replayFrom - snapshot.fromCursor);
      const boundaries = (snapshot.generationBoundaries ?? [])
        .filter(
          (boundary) =>
            boundary.fromCursor >= replayFrom && boundary.fromCursor <= snapshot.toCursor,
        )
        .map((boundary) =>
          pending && boundary.generation === pending.generation
            ? { ...boundary, count: 1 }
            : boundary,
        );
      if (pending && !boundaries.some((boundary) => boundary.generation === pending.generation)) {
        boundaries.push({
          fromCursor: Math.max(replayFrom, pending.fromCursor),
          generation: pending.generation,
        });
        boundaries.sort((a, b) => a.fromCursor - b.fromCursor);
      }
      const resetSequence = () =>
        `\x1b[?1049l\x1b[!p\x1b[${terminal.rows};1H${"\r\n".repeat(terminal.rows)}\x1b[H${generationBannerRef.current}${"\r\n".repeat(terminal.rows)}\x1b[H`;
      const segments = segmentTerminalTranscript(
        replayData,
        replayFrom,
        snapshot.columnChanges,
      ).flatMap((segment) => {
        const end = segment.fromCursor + segment.data.length;
        const matching = boundaries.filter(
          (boundary) => boundary.fromCursor >= segment.fromCursor && boundary.fromCursor < end,
        );
        const parts: Array<{ data: string; columns?: number }> = [];
        let cursor = segment.fromCursor;
        for (const boundary of matching) {
          if (boundary.fromCursor > cursor)
            parts.push({
              data: segment.data.slice(
                cursor - segment.fromCursor,
                boundary.fromCursor - segment.fromCursor,
              ),
              ...(segment.columns === null ? {} : { columns: segment.columns }),
            });
          parts.push({ data: resetSequence().repeat(boundary.count ?? 1) });
          cursor = boundary.fromCursor;
        }
        if (cursor < end)
          parts.push({
            data: segment.data.slice(cursor - segment.fromCursor),
            ...(segment.columns === null ? {} : { columns: segment.columns }),
          });
        return parts;
      });
      for (const boundary of boundaries.filter((item) => item.fromCursor === snapshot.toCursor)) {
        segments.push({ data: resetSequence().repeat(boundary.count ?? 1) });
      }
      const repliesOption =
        snapshot.repliesFromCursor === undefined
          ? {}
          : { repliesFromOffset: snapshot.repliesFromCursor - replayFrom };
      if (boundaries.length || segments.some((segment) => segment.columns !== undefined)) {
        replayGate.beginSegments(segments, {
          ...(pending ? {} : { before: resetTerminal }),
          complete,
          ...repliesOption,
        });
      } else {
        replayGate.begin(replayData, {
          ...(pending ? {} : { before: resetTerminal }),
          complete,
          ...repliesOption,
        });
      }
    };

    const handleWatchError = (error: RemoteTerminalWatchResultError) => {
      inputQueue.stop(false);
      setWatchError(error);
    };
    let unsubscribe: () => void;
    if (outputSource) {
      const outputListener = {
        onOutput: handleOutput,
        onReset: handleReset,
        onExited: handleExited,
        onSnapshot: handleSnapshot,
        onWatchError: handleWatchError,
        onDisconnected: () => inputQueue.stop(false),
        onGenerationBoundary: handleGenerationBoundary,
      } satisfies TerminalFeedListener;
      const subscribeOutput = () => {
        unsubscribe = outputSource(outputListener);
      };
      resubscribeOutput = () => {
        if (!isActive) return;
        unsubscribe();
        subscribeOutput();
      };
      subscribeOutput();
    } else {
      // V5 plan 2.5 / V6 B.6: local terminals subscribe through the unified
      // managed seam — loopback terminal-watch frames; no IPC thread-output
      // fallback. Resync drives scrollback rehydration on every leg flip.
      unsubscribe = watchRoutedTerminal(
        terminalId,
        {
          onOutput: handleOutput,
          onReset: handleReset,
          onExited: handleExited,
          onSnapshot: handleSnapshot,
          onWatchError: handleWatchError,
          onDisconnected: () => inputQueue.stop(false),
          onGenerationBoundary: handleGenerationBoundary,
          onResync: () => {
            inputQueue.reset();
            hydrateScrollback(true);
          },
        },
        outputOwner,
      );
    }

    // Fit synchronously before hydrating: reading clientWidth forces layout, so
    // in a real browser the terminal is already at the viewport width when the
    // (async) scrollback replay writes — otherwise the raw transcript is written
    // at xterm's 80-col default and then reflowed, garbling a restored
    // full-height TUI frame. No-op when the pane has no layout yet (e.g. tests).
    const initializeViewport = () => {
      if (!isActive) return;
      doFit();
      initialHydrationStarted = true;
      if (resetBeforeInitialHydration || receivedFeedSnapshot) return;
      if (!hydrated || (eventInterest && !eventInterest.continuous)) {
        // The authoritative replay covers anything buffered while hidden.
        clearHiddenOutput();
        hydrateScrollback();
      } else if (visibleRef.current) {
        // Bytes held by a hidden surface were never parsed; render them once
        // before the repaint nudge.
        flushHiddenOutput();
        forceAgentRepaint();
      }
    };
    if (eventInterest) void eventInterest.ready.then(initializeViewport);
    else initializeViewport();

    // Double-rAF backstop in case layout hadn't settled at mount.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (isActive) {
          doFit();
        }
      });
    });

    return () => {
      isActive = false;
      unregisterInput();
      if (resizeFrame !== 0) {
        cancelAnimationFrame(resizeFrame);
      }
      if (ptyResizeTimer !== 0) {
        clearTimeout(ptyResizeTimer);
      }
      replayGate.cancel();
      linkDisposable.dispose();
      searchResultsDisposable.dispose();
      for (const disposable of sessionDisposables) {
        disposable.dispose();
      }
      mount.removeEventListener("pointerdown", focusTerminalOnPointerDown, { capture: true });
      mount.removeEventListener("touchstart", onTouchStart, { capture: true });
      mount.removeEventListener("touchmove", onTouchMove, { capture: true });
      mount.removeEventListener("touchend", onTouchEnd, { capture: true });
      mount.removeEventListener("touchcancel", onTouchEnd, { capture: true });
      mount.removeEventListener("focusin", onTerminalFocusIn);
      clearActiveTerminalFind(findController);
      unsubscribe();
      resubscribeOutput = null;
      eventInterest?.release();
      resizeObserver.disconnect();
      setRendererVisible(false);
      screen.remove();
      const persist = shouldPersistXtermInstance(terminalId, useAppStore.getState());
      if (persist) {
        stashXtermInstance(terminalId, {
          terminal,
          writeQueue,
          fit,
          search,
          programStatus,
          screen,
          hydrated: hydrated && !hydratingScrollback && !hydrationBlocked,
          replayGate,
        });
      } else {
        replayGate.dispose();
        writeQueue.dispose();
        terminal.dispose();
        // No cached instance will consume this buffer.
        hiddenOutputBuffers.delete(terminalId);
      }
      terminalRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
      requestRefitRef.current = null;
      revealRef.current = null;
      flushHiddenOutputRef.current = null;
      setRendererVisibleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one lifecycle per terminal id; other presentation options are captured at init
  }, [terminalId]);

  useEffect(() => {
    const wasVisible = previousVisibleRef.current;
    previousVisibleRef.current = visible;
    setRendererVisibleRef.current?.(visible);
    if (visible && !wasVisible) {
      // Parse everything queued while hidden in one burst before repainting.
      flushHiddenOutputRef.current?.();
      revealRef.current?.();
    }
  }, [visible]);

  useEffect(() => {
    requestRefitRef.current?.();
  }, [baseFontSize]);

  useEffect(() => {
    let cancelled = false;
    void loadTerminalFonts(terminalFontFamily, baseFontSize).then(() => {
      const terminal = terminalRef.current;
      if (cancelled || !terminal) return;
      applyTerminalFont(terminal, terminalFontFamily);
      requestRefitRef.current?.();
    });
    return () => {
      cancelled = true;
    };
  }, [terminalFontFamily, baseFontSize]);

  // Status flipping to active is the "PTY now exists" signal after a dropped launch fit.
  useEffect(() => {
    if (enabled) {
      requestRefitRef.current?.();
    }
  }, [enabled]);

  // Re-run the search (highlighting all matches and jumping to the nearest) as
  // the query/case toggle changes; clear decorations when find closes or empties.
  useEffect(() => {
    const search = searchRef.current;
    if (!search) return;
    if (findOpen && findQuery) {
      search.findNext(findQuery, {
        caseSensitive: findCaseSensitive,
        incremental: true,
        decorations: TERMINAL_FIND_DECORATIONS,
      });
    } else {
      search.clearDecorations();
      setFindResult({ count: 0, index: -1 });
    }
  }, [findOpen, findQuery, findCaseSensitive]);

  useEffect(() => {
    if (!findOpen) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [findOpen, findOpenToken]);

  function stepTerminalFind(direction: "next" | "prev") {
    const search = searchRef.current;
    if (!search || !findQuery) return;
    const options = { caseSensitive: findCaseSensitive, decorations: TERMINAL_FIND_DECORATIONS };
    if (direction === "next") search.findNext(findQuery, options);
    else search.findPrevious(findQuery, options);
  }

  function closeTerminalFind() {
    setFindOpen(false);
    searchRef.current?.clearDecorations();
    terminalRef.current?.focus();
  }

  // The terminal is created once (mount-once effect above) and won't pick up
  // theme switches on its own. AppProvider rewrites the theme CSS vars in its
  // own effect; child effects fire before parent effects, so defer one frame to
  // read the freshly-applied values, then re-apply the palette in place.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const terminal = terminalRef.current;
      if (terminal) {
        terminal.options.theme = getTerminalTheme(appearance, themeBackgroundVar, mountRef.current);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [appearance, themePreset, activeCustomTheme, themeBackgroundVar, visible]);

  const contextMenuItems: ContextMenuItem[] = [
    { id: "copy", label: t`Copy`, isDisabled: !hasSelection },
    ...(!readOnly ? [{ id: "paste", label: t`Paste` }] : []),
    { id: "paste-in-input", label: t`Paste in input`, isDisabled: !hasSelection },
  ];

  function handleContextMenuAction(key: string) {
    const terminal = terminalRef.current;
    if (!terminal) return;
    if (key === "copy") {
      if (!terminal.hasSelection()) return;
      void navigator.clipboard.writeText(terminal.getSelection());
      terminal.clearSelection();
    } else if (key === "paste") {
      navigator.clipboard.readText().then(
        (text) => {
          if (text) {
            terminal.paste(text);
          }
        },
        // See keydown handler above — silent failure is intentional.
        () => {},
      );
    } else if (key === "paste-in-input") {
      if (!terminal.hasSelection()) return;
      window.dispatchEvent(
        new CustomEvent("poracode:paste-to-composer", { detail: terminal.getSelection() }),
      );
      terminal.clearSelection();
    }
  }

  function scrollTerminalFromTrackPointer(clientY: number) {
    const terminal = terminalRef.current;
    const track = scrollbarTrackRef.current;
    if (!terminal || !track) return;

    const maxScroll = terminal.buffer.active.baseY;
    if (maxScroll <= 0) return;

    const rect = track.getBoundingClientRect();
    const thumbHeight = (scrollbar.thumbHeightPercent / 100) * rect.height;
    const travel = rect.height - thumbHeight;
    if (travel <= 0) return;

    const top = Math.max(0, Math.min(travel, clientY - rect.top - thumbHeight / 2));
    terminal.scrollToLine(Math.round((top / travel) * maxScroll));
  }

  function handleScrollbarPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    scrollTerminalFromTrackPointer(event.clientY);

    const onPointerMove = (moveEvent: PointerEvent) => {
      scrollTerminalFromTrackPointer(moveEvent.clientY);
    };
    const onPointerUp = () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onPointerUp);
    };

    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointerup", onPointerUp, { once: true });
  }

  return (
    <ContextMenu items={contextMenuItems} onAction={handleContextMenuAction}>
      <div
        className={`poracode-terminal-shell relative h-full w-full overflow-visible ${className ?? ""}`}
        style={
          {
            "--poracode-terminal-scrollbar-width": `${TERMINAL_SCROLLBAR_WIDTH}px`,
          } as CSSProperties
        }
      >
        <div className="poracode-terminal-viewport relative min-h-0 flex-1">
          <div
            ref={mountRef}
            data-terminal-id={terminalId}
            className={`poracode-terminal-pane h-full ${
              fixedTerminalSize ? "min-w-max overflow-visible" : "min-w-0 overflow-hidden"
            }`}
          />
          {inputFailed || watchError || waitingForStart ? (
            <TerminalFeedStatus
              inputFailed={inputFailed}
              error={watchError}
              loading={waitingForStart && (!watchError || watchError.code === "not-found")}
            />
          ) : null}
          {findOpen ? (
            <div className="pointer-events-auto absolute right-2 top-2 z-20">
              <FindBar
                ref={findInputRef}
                query={findQuery}
                onQueryChange={setFindQuery}
                caseSensitive={findCaseSensitive}
                onToggleCaseSensitive={() => setFindCaseSensitive((value) => !value)}
                matchCount={findResult.count}
                currentIndex={findResult.index}
                onNext={() => stepTerminalFind("next")}
                onPrev={() => stepTerminalFind("prev")}
                onClose={closeTerminalFind}
                placeholder={t`Find in terminal`}
              />
            </div>
          ) : null}
          <div
            ref={scrollbarTrackRef}
            className={`poracode-terminal-scrollbar absolute bottom-0 right-0 top-0 ${
              scrollbar.isVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
            onPointerDown={handleScrollbarPointerDown}
          >
            <div
              className="poracode-terminal-scrollbar__thumb"
              style={{
                height: `${scrollbar.thumbHeightPercent}%`,
                top: `${scrollbar.thumbTopPercent}%`,
              }}
            />
          </div>
          <Button
            isIconOnly
            variant="tertiary"
            size="sm"
            aria-label={t`Scroll to bottom`}
            onPress={() => terminalRef.current?.scrollToBottom()}
            /* Centered via a negative margin, matching the chat pane without
             conflicting with HeroUI's pressed-state transform. */
            className={`${floatingGlassSurfaceClass} absolute bottom-4 left-1/2 z-10 -ml-3.5 size-7 min-w-0 rounded-full transition-opacity duration-200 ease-out ${
              showScrollDown ? "opacity-80 hover:opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <ArrowDown className="size-3.5" strokeWidth={2.5} />
          </Button>
        </div>
      </div>
    </ContextMenu>
  );
});
