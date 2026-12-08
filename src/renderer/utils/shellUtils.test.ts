import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { TerminalSocketSender } from "@/shared/remote/terminalFeed";
import type { SupervisorEvent } from "@/shared/ipc";

const bridge = vi.hoisted(() => ({
  onSupervisorEvent: vi.fn<(handler: (event: SupervisorEvent) => void) => () => void>(),
  writeTerminal: vi.fn<(payload: { threadId: string; data: string }) => Promise<void>>(),
  startShell: vi.fn<(payload: unknown) => Promise<void>>(),
  closeThread: vi.fn<(payload: { threadId: string }) => Promise<void>>(),
  setRendererEventInterests: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  readTerminalSnapshot: vi.fn<() => Promise<null>>().mockResolvedValue(null),
}));

const supervisorHandlers = vi.hoisted(() => [] as Array<(event: SupervisorEvent) => void>);
const toastDanger = vi.hoisted(() => vi.fn<(message: string) => void>());
const waitForPendingSharedSettings = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock("@heroui/react", () => ({
  toast: {
    danger: toastDanger,
    success: vi.fn<(message: string) => void>(),
    warning: vi.fn<(message: string) => void>(),
  },
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  waitForPendingSharedSettings,
}));

import {
  appendExitOnSuccess,
  buildScriptWithExitOnSuccess,
  clearEagerShellStart,
  closeThreads,
  noteShellExited,
  runShellScriptToCompletion,
  startDeferredPanelShell,
  startShellWithCurrentSettings,
  startShellWithToast,
  wasShellStartedDeferred,
  wasShellStartedEagerly,
  writeScriptToShell,
  writeScriptToShellThenExitOnSuccess,
} from "./shellUtils";
import {
  emitRemoteTerminalExited,
  handleRemoteTerminalServerMessage,
  resetRemoteTerminalFeed,
  setRemoteTerminalSocketSender,
} from "@/renderer/state/remoteTerminalFeed";

function emit(event: SupervisorEvent) {
  for (const handler of [...supervisorHandlers]) handler(event);
}

function lastWrite(): string {
  return bridge.writeTerminal.mock.calls.at(-1)?.[0].data ?? "";
}

/** Ordinary prompt text is ready only after a quiet period. */
async function settlePrompt(): Promise<void> {
  await vi.advanceTimersByTimeAsync(250);
}

function unwrapBashScript(script: string): string {
  const prefix = "command bash -c ";
  expect(script.startsWith(prefix)).toBe(true);
  const quoted = script.slice(prefix.length).replace(/ && exit\r$/u, "");
  expect(quoted.startsWith("'")).toBe(true);
  expect(quoted.endsWith("'")).toBe(true);
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

beforeEach(() => {
  waitForPendingSharedSettings.mockReset().mockResolvedValue(undefined);
});

describe("startShellWithCurrentSettings", () => {
  it("waits for settings persistence before dispatching the shell launch", async () => {
    let finishFlush!: () => void;
    waitForPendingSharedSettings.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishFlush = resolve;
      }),
    );
    bridge.startShell.mockReset().mockResolvedValue(undefined);

    const starting = startShellWithCurrentSettings({
      shellId: "shell:settings-barrier",
      projectLocation: { kind: "windows", path: "C:\\repo" },
    });
    expect(bridge.startShell).not.toHaveBeenCalled();

    finishFlush();
    await starting;

    expect(waitForPendingSharedSettings.mock.invocationCallOrder[0]).toBeLessThan(
      bridge.startShell.mock.invocationCallOrder[0]!,
    );
  });

  it("still starts with the last persisted settings if the pending write fails", async () => {
    waitForPendingSharedSettings.mockRejectedValueOnce(new Error("settings write failed"));
    bridge.startShell.mockReset().mockResolvedValue(undefined);

    await expect(
      startShellWithCurrentSettings({
        shellId: "shell:settings-fallback",
        projectLocation: { kind: "wsl", distro: "Ubuntu", linuxPath: "/repo", uncPath: "" },
      }),
    ).resolves.toBeUndefined();
    expect(bridge.startShell).toHaveBeenCalledOnce();
  });
});

describe("appendExitOnSuccess", () => {
  it("uses `&& exit` for posix shells (exit is a command)", async () => {
    expect(appendExitOnSuccess("npm ci", "posix")).toBe("npm ci && exit");
  });

  it("uses `&& exit` for wsl (runs bash even on a Windows host)", async () => {
    expect(appendExitOnSuccess("npm ci", "wsl")).toBe("npm ci && exit");
  });

  it("uses a conditional statement for native Windows (PowerShell `exit` is a keyword)", async () => {
    expect(appendExitOnSuccess("npm ci", "windows")).toBe("npm ci; if ($?) { exit }");
  });
});

describe("buildScriptWithExitOnSuccess", () => {
  it("uses `&&` for multi-line posix scripts", async () => {
    expect(buildScriptWithExitOnSuccess("npm install\nnpm run setup", "posix")).toBe(
      "npm install && npm run setup && exit",
    );
  });

  it("uses PowerShell-compatible success guards for multi-line Windows scripts", async () => {
    expect(buildScriptWithExitOnSuccess("npm install\nnpm run setup", "windows")).toBe(
      "npm install; if ($?) { npm run setup; if ($?) { exit } }",
    );
  });

  it("returns an empty command for blank scripts", async () => {
    expect(buildScriptWithExitOnSuccess("# nope\n\n", "windows")).toBe("");
  });
});

describe("eager shell start registry", () => {
  beforeEach(() => {
    bridge.startShell.mockReset().mockResolvedValue(undefined);
    bridge.closeThread.mockReset().mockResolvedValue(undefined);
    toastDanger.mockReset();
  });

  it("marks shells started via startShellWithToast and clears them on close", async () => {
    void startShellWithToast(
      { shellId: "shell:eager", projectLocation: { kind: "windows", path: "C:\\p" } },
      "dev",
    );
    expect(wasShellStartedEagerly("shell:eager")).toBe(true);
    expect(wasShellStartedEagerly("shell:other")).toBe(false);

    await closeThreads(["shell:eager"]);
    expect(wasShellStartedEagerly("shell:eager")).toBe(false);
  });

  it("clears entries via clearEagerShellStart", async () => {
    void startShellWithToast(
      { shellId: "shell:eager2", projectLocation: { kind: "windows", path: "C:\\p" } },
      "dev",
    );
    clearEagerShellStart("shell:eager2");
    expect(wasShellStartedEagerly("shell:eager2")).toBe(false);
  });

  it("does not let an older failed start clear a newer same-id shell", async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    bridge.startShell
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const first = startShellWithToast(
      { shellId: "shell:reused", projectLocation: { kind: "windows", path: "C:\\p" } },
      "dev",
    );
    const second = startShellWithToast(
      { shellId: "shell:reused", projectLocation: { kind: "windows", path: "C:\\p" } },
      "dev",
    );
    await vi.waitFor(() => expect(bridge.startShell).toHaveBeenCalledTimes(2));
    resolveSecond();
    await second;
    rejectFirst(new Error("old start failed"));
    await first;

    expect(wasShellStartedEagerly("shell:reused")).toBe(true);
    expect(toastDanger).not.toHaveBeenCalled();
  });
});

describe("writeScriptToShell", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    supervisorHandlers.length = 0;
    bridge.writeTerminal.mockReset().mockResolvedValue(undefined);
    bridge.onSupervisorEvent.mockReset().mockImplementation((handler) => {
      supervisorHandlers.push(handler);
      return () => {
        const index = supervisorHandlers.indexOf(handler);
        if (index >= 0) supervisorHandlers.splice(index, 1);
      };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the normalized command on first output", async () => {
    writeScriptToShell("shell:1", "npm install\nnpm run dev");

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "more",
      outputLength: 6,
      terminalInstanceId: "gen-test",
    });

    expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);
    expect(lastWrite()).toBe("npm install && npm run dev\r");
  });

  it("re-sends the command after a thread-reset (PTY respawn)", async () => {
    writeScriptToShell("shell:1", "npm run dev");

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);

    // The terminal panel's viewport-sized respawn replaces the PTY the
    // command was written to; it must land again in the survivor.
    emit({ type: "thread-reset", threadId: "shell:1" });
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(bridge.writeTerminal).toHaveBeenCalledTimes(2);
    expect(lastWrite()).toBe("npm run dev\r");
  });

  it("stops listening once the shell exits", async () => {
    writeScriptToShell("shell:1", "npm run dev");

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    emit({ type: "thread-exited", threadId: "shell:1", exitCode: 0 });

    expect(supervisorHandlers).toHaveLength(0);
  });

  it("returns a disposer for shells removed before an exit event", async () => {
    const dispose = writeScriptToShell("shell:1", "npm run dev");

    expect(supervisorHandlers).toHaveLength(1);
    dispose();

    expect(supervisorHandlers).toHaveLength(0);
  });

  it("replaces an existing session for the same shell", async () => {
    writeScriptToShell("shell:1", "npm run first");
    writeScriptToShell("shell:1", "npm run second");

    expect(supervisorHandlers).toHaveLength(1);
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(bridge.writeTerminal).toHaveBeenCalledOnce();
    expect(lastWrite()).toBe("npm run second\r");
  });

  it("ignores events for other shells", async () => {
    writeScriptToShell("shell:1", "npm run dev");

    emit({
      type: "thread-output",
      threadId: "shell:2",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });

    expect(bridge.writeTerminal).not.toHaveBeenCalled();
  });
});

describe("writeScriptToShellThenExitOnSuccess", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    supervisorHandlers.length = 0;
    bridge.writeTerminal.mockReset().mockResolvedValue(undefined);
    bridge.onSupervisorEvent.mockReset().mockImplementation((handler) => {
      supervisorHandlers.push(handler);
      return () => {
        const index = supervisorHandlers.indexOf(handler);
        if (index >= 0) supervisorHandlers.splice(index, 1);
      };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the normalized chain with a posix exit tail on first output", async () => {
    writeScriptToShellThenExitOnSuccess("shell:1", "npm install\nnpm run setup", "posix", () => {});

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);
    expect(lastWrite()).toBe("npm install && npm run setup && exit\r");
  });

  it("writes a PowerShell conditional exit tail for native Windows shells", async () => {
    writeScriptToShellThenExitOnSuccess("shell:1", "npm ci", "windows", () => {});

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "PS> ",
      outputLength: 4,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(lastWrite()).toBe("npm ci; if ($?) { exit }\r");
  });

  it("writes a PowerShell-compatible guarded chain for native Windows shells", async () => {
    writeScriptToShellThenExitOnSuccess(
      "shell:1",
      "npm install\nnpm run setup",
      "windows",
      () => {},
    );

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "PS> ",
      outputLength: 4,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(lastWrite()).toBe("npm install; if ($?) { npm run setup; if ($?) { exit } }\r");
  });

  it("strips comments and blank lines before joining", async () => {
    writeScriptToShellThenExitOnSuccess("shell:1", "# bootstrap\n\nnpm ci\n", "posix", () => {});

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "ready",
      outputLength: 5,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(lastWrite()).toBe("npm ci && exit\r");
  });

  it("only writes once per PTY, ignoring subsequent output", async () => {
    writeScriptToShellThenExitOnSuccess("shell:1", "echo hi", "posix", () => {});

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "more",
      outputLength: 6,
      terminalInstanceId: "gen-test",
    });

    expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);
  });

  it("re-sends the command after a thread-reset (PTY respawn)", async () => {
    writeScriptToShellThenExitOnSuccess("shell:1", "echo hi", "posix", () => {});

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);

    // A viewport-sized respawn replaces the PTY; the command must land again.
    emit({ type: "thread-reset", threadId: "shell:1" });
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(bridge.writeTerminal).toHaveBeenCalledTimes(2);
    expect(lastWrite()).toBe("echo hi && exit\r");
  });

  it("invokes onExit with the exit code and stops listening", async () => {
    const onExit = vi.fn<(exitCode: number | null) => void>();
    writeScriptToShellThenExitOnSuccess("shell:1", "echo hi", "posix", onExit);

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    emit({ type: "thread-exited", threadId: "shell:1", exitCode: 0 });

    expect(onExit).toHaveBeenCalledWith(0);
    expect(supervisorHandlers).toHaveLength(0);
  });

  it("reports a failed command without closing its shell", async () => {
    const onExit = vi.fn<(exitCode: number | null) => void>();
    const onCommandComplete = vi.fn<(exitCode: number) => void>();
    writeScriptToShellThenExitOnSuccess(
      "shell:1",
      "npm install\nnpm run setup",
      "posix",
      onExit,
      onCommandComplete,
    );

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    const token = /poracode-shell-complete=([^:]+):/u.exec(lastWrite())?.[1];
    expect(token).toBeTruthy();
    expect(lastWrite()).toMatch(/^command bash -c /u);
    expect(lastWrite()).toMatch(/ && exit\r$/u);
    const innerScript = unwrapBashScript(lastWrite());
    expect(innerScript).toContain(
      `trap '__poracode_setup_exit=$?; printf "\\033]777;poracode-shell-complete=${token}:%s\\007" "$__poracode_setup_exit"' EXIT`,
    );
    expect(innerScript).toContain("npm install && npm run setup");

    const echoedCommand = lastWrite();
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: echoedCommand,
      outputLength: echoedCommand.length,
      terminalInstanceId: "gen-test",
    });
    const marker = `\u001B]777;poracode-shell-complete=${token}:1\u0007`;
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: marker,
      outputLength: marker.length,
      terminalInstanceId: "gen-test",
    });

    expect(onCommandComplete).toHaveBeenCalledWith(1);
    expect(onExit).not.toHaveBeenCalled();
    expect(supervisorHandlers).toHaveLength(1);
  });

  it("quotes setup scripts before handing completion tracking to bash", async () => {
    writeScriptToShellThenExitOnSuccess(
      "shell:1",
      'printf "it\'s ready"',
      "posix",
      () => {},
      () => {},
    );

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "> ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();

    expect(unwrapBashScript(lastWrite())).toContain('printf "it\'s ready"');
  });

  it("reports command completion only once when a successful shell exits", async () => {
    const onExit = vi.fn<(exitCode: number | null) => void>();
    const onCommandComplete = vi.fn<(exitCode: number) => void>();
    writeScriptToShellThenExitOnSuccess(
      "shell:1",
      "npm install",
      "windows",
      onExit,
      onCommandComplete,
    );

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "PS> ",
      outputLength: 4,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    const token = /poracode-shell-complete=([^:]+):/u.exec(lastWrite())?.[1];
    const marker = `\u001B]777;poracode-shell-complete=${token}:0\u0007`;
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: marker,
      outputLength: marker.length,
      terminalInstanceId: "gen-test",
    });
    emit({ type: "thread-exited", threadId: "shell:1", exitCode: 0 });

    expect(onCommandComplete).toHaveBeenCalledTimes(1);
    expect(onCommandComplete).toHaveBeenCalledWith(0);
    expect(onExit).toHaveBeenCalledWith(0);
    expect(supervisorHandlers).toHaveLength(0);
  });

  it("distinguishes marker completion from a bare shell exit for detailed callers", async () => {
    const onCommandCompletion = vi.fn<(exitCode: number, source: string) => void>();
    writeScriptToShellThenExitOnSuccess(
      "shell:detailed-marker",
      "echo hi",
      "posix",
      () => {},
      undefined,
      undefined,
      { onOutput: () => {}, onReset: () => {}, onCommandCompletion },
    );

    emit({
      type: "thread-output",
      threadId: "shell:detailed-marker",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    const token = /poracode-shell-complete=([^:]+):/u.exec(lastWrite())?.[1];
    const marker = `\u001B]777;poracode-shell-complete=${token}:0\u0007`;
    emit({
      type: "thread-output",
      threadId: "shell:detailed-marker",
      data: marker,
      outputLength: marker.length,
      terminalInstanceId: "gen-test",
    });
    emit({ type: "thread-exited", threadId: "shell:detailed-marker", exitCode: 0 });

    expect(onCommandCompletion).toHaveBeenCalledExactlyOnceWith(0, "marker");
  });

  it("reports a bare shell exit separately so callers do not treat it as command success", async () => {
    const onCommandCompletion = vi.fn<(exitCode: number, source: string) => void>();
    writeScriptToShellThenExitOnSuccess(
      "shell:detailed-exit",
      "echo hi",
      "posix",
      () => {},
      undefined,
      undefined,
      { onOutput: () => {}, onReset: () => {}, onCommandCompletion },
    );

    emit({ type: "thread-exited", threadId: "shell:detailed-exit", exitCode: 0 });

    expect(onCommandCompletion).toHaveBeenCalledExactlyOnceWith(0, "exit");
  });

  it("wraps Windows completion scripts in try/catch/finally so terminating errors still emit completion", async () => {
    const onExit = vi.fn<(exitCode: number | null) => void>();
    const onCommandComplete = vi.fn<(exitCode: number) => void>();
    writeScriptToShellThenExitOnSuccess(
      "shell:1",
      "$ErrorActionPreference = 'Stop'\ndirenv allow\nbun install",
      "windows",
      onExit,
      onCommandComplete,
    );

    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "PS> ",
      outputLength: 4,
      terminalInstanceId: "gen-test",
    });
    await settlePrompt();
    const written = lastWrite();
    const token = /poracode-shell-complete=([^:]+):/u.exec(written)?.[1];
    expect(token).toBeTruthy();
    expect(written).toContain("$global:LASTEXITCODE = 0");
    expect(written).toContain(
      "try { $ErrorActionPreference = 'Stop'; if ($?) { direnv allow; if ($?) { bun install; if ($?) { $poracodeSetupSucceeded = $true } } } } catch { $_ | Out-String | Write-Host -NoNewline } finally {",
    );
    expect(written).toContain(
      `Write-Host "$([char]27)]777;poracode-shell-complete=${token}:$poracodeSetupExitCode$([char]7)" -NoNewline }`,
    );
  });

  it("ignores events for other shells", async () => {
    const onExit = vi.fn<(exitCode: number | null) => void>();
    writeScriptToShellThenExitOnSuccess("shell:1", "echo hi", "posix", onExit);

    emit({
      type: "thread-output",
      threadId: "shell:2",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });
    emit({ type: "thread-exited", threadId: "shell:2", exitCode: 0 });

    expect(bridge.writeTerminal).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("detach() unsubscribes so no command is written afterward", async () => {
    const detach = writeScriptToShellThenExitOnSuccess("shell:1", "echo hi", "posix", () => {});

    detach();
    emit({
      type: "thread-output",
      threadId: "shell:1",
      data: "$ ",
      outputLength: 2,
      terminalInstanceId: "gen-test",
    });

    expect(bridge.writeTerminal).not.toHaveBeenCalled();
    expect(supervisorHandlers).toHaveLength(0);
  });

  it("is a no-op for blank / comments-only scripts", async () => {
    const onExit = vi.fn<(exitCode: number | null) => void>();
    const detach = writeScriptToShellThenExitOnSuccess(
      "shell:1",
      "# only a comment\n\n",
      "posix",
      onExit,
    );

    expect(bridge.onSupervisorEvent).not.toHaveBeenCalled();
    expect(() => detach()).not.toThrow();
    expect(onExit).not.toHaveBeenCalled();
  });

  describe("completion marker recovery across snapshots", () => {
    const desktopId = "desktop-snap";
    const shellId = "shell:snap";

    type WatchSender = TerminalSocketSender;

    function lastWatchId(sender: Mock<WatchSender>): string {
      for (let index = sender.mock.calls.length - 1; index >= 0; index -= 1) {
        const message = sender.mock.calls[index]?.[0];
        if (message?.type === "terminal-watch" && message.id === shellId && message.cursorSync) {
          return message.cursorSync.watchId!;
        }
      }
      throw new Error(`no cursor-sync watch sent for ${shellId}`);
    }

    function deliverReady(
      sender: Mock<WatchSender>,
      input: {
        data: string;
        processState?: "running" | "exited";
        generation?: string;
        fromCursor?: number;
      },
    ): void {
      handleRemoteTerminalServerMessage(desktopId, {
        type: "terminal-watch-result",
        id: shellId,
        cursorSync: {
          version: 1,
          watchId: lastWatchId(sender),
          result: {
            status: "ready",
            generation: input.generation ?? "gen-1",
            fromCursor: input.fromCursor ?? 0,
            toCursor: (input.fromCursor ?? 0) + input.data.length,
            data: input.data,
            processState: input.processState ?? "running",
            terminalSize: null,
          },
        },
      });
    }

    function deliverLive(sender: Mock<WatchSender>, data: string, fromCursor: number): void {
      handleRemoteTerminalServerMessage(desktopId, {
        type: "terminal-output",
        id: shellId,
        data,
        cursorSync: {
          version: 1,
          watchId: lastWatchId(sender),
          generation: "gen-1",
          fromCursor,
          toCursor: fromCursor + data.length,
        },
      });
    }

    interface Started {
      sender: Mock<WatchSender>;
      token: string;
      onCommandComplete: ReturnType<typeof vi.fn<(exitCode: number) => void>>;
      onOutput: ReturnType<typeof vi.fn<(output: string) => void>>;
      onSnapshot: ReturnType<typeof vi.fn<(snapshot: { data: string }) => void>>;
      onExit: ReturnType<typeof vi.fn<(exitCode: number | null) => void>>;
    }

    /** Attaches the writer, covers its baseline, waits out the readiness
     * timer, and returns the state once the command has been written. */
    function startWrittenCommand(): Started {
      const sender = vi.fn<WatchSender>(() => true);
      setRemoteTerminalSocketSender(desktopId, sender, { cursorSyncVersion: 1 });
      const onExit = vi.fn<(exitCode: number | null) => void>();
      const onCommandComplete = vi.fn<(exitCode: number) => void>();
      const onOutput = vi.fn<(output: string) => void>();
      const onSnapshot = vi.fn<(snapshot: { data: string }) => void>();
      writeScriptToShellThenExitOnSuccess(
        shellId,
        "npm ci",
        "posix",
        onExit,
        onCommandComplete,
        desktopId,
        { onOutput, onReset: () => undefined, onSnapshot },
      );

      deliverReady(sender, { data: "$ " });
      deliverLive(sender, "npm warn deprecated", 2);
      vi.advanceTimersByTime(250);
      expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);
      const token = /poracode-shell-complete=([^:]+):/u.exec(lastWrite())?.[1];
      expect(token).toBeTruthy();
      return { sender, token: token!, onCommandComplete, onOutput, onSnapshot, onExit };
    }

    /** Simulates a reconnect: a new sender identity re-arms the watch, and the
     * fresh baseline carries the full retained tail (`fromCursor: 0`). */
    function reconnect(
      baselineTail: string,
      processState: "running" | "exited",
    ): Mock<WatchSender> {
      const sender = vi.fn<WatchSender>(() => true);
      setRemoteTerminalSocketSender(desktopId, sender, { cursorSyncVersion: 1 });
      deliverReady(sender, { data: baselineTail, processState });
      return sender;
    }

    beforeEach(() => {
      vi.useFakeTimers();
      resetRemoteTerminalFeed();
    });
    afterEach(() => {
      resetRemoteTerminalFeed();
      vi.useRealTimers();
    });

    it("recovers command completion from a reconnect baseline without replaying history", async () => {
      const started = startWrittenCommand();
      deliverLive(started.sender, "added 1 package", 21);
      expect(started.onOutput).toHaveBeenCalledExactlyOnceWith("added 1 package");

      reconnect(
        `$ npm warn deprecatedadded 1 package\u001B]777;poracode-shell-complete=${started.token}:0\u0007`,
        "running",
      );

      expect(started.onCommandComplete).toHaveBeenCalledExactlyOnceWith(0);
      // Baseline bytes are scanned for the marker, never replayed as output…
      expect(started.onOutput).toHaveBeenCalledExactlyOnceWith("added 1 package");
      // …and history never re-executes the command.
      expect(bridge.writeTerminal).toHaveBeenCalledTimes(1);
      expect(started.onExit).not.toHaveBeenCalled();
    });

    it("delivers the reconnect baseline to output handlers before completion scanning", async () => {
      const started = startWrittenCommand();
      started.onSnapshot.mockClear();
      const tail = `$ npm warn deprecated\u001B]777;poracode-shell-complete=${started.token}:0\u0007`;

      reconnect(tail, "running");

      expect(started.onSnapshot).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ data: tail }),
      );
      expect(started.onSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
        started.onCommandComplete.mock.invocationCallOrder[0]!,
      );
      expect(started.onCommandComplete).toHaveBeenCalledWith(0);
    });

    it("recovers from a retained exited baseline", async () => {
      const started = startWrittenCommand();

      reconnect(
        `$ npm warn deprecated\u001B]777;poracode-shell-complete=${started.token}:1\u0007`,
        "exited",
      );

      expect(started.onCommandComplete).toHaveBeenCalledExactlyOnceWith(1);
      expect(started.onExit).not.toHaveBeenCalled();
    });

    it("waits for the full exit code when live output splits it before the terminator", async () => {
      const started = startWrittenCommand();
      const marker = `\u001B]777;poracode-shell-complete=${started.token}:`;
      deliverLive(started.sender, `${marker}1`, 21);
      expect(started.onCommandComplete).not.toHaveBeenCalled();

      deliverLive(started.sender, `27\u0007`, 21 + marker.length + 1);

      expect(started.onCommandComplete).toHaveBeenCalledExactlyOnceWith(127);
    });

    it("ignores a foreign token in the baseline and completes on the live marker", async () => {
      const started = startWrittenCommand();

      const tail = `$ npm warn deprecated\u001B]777;poracode-shell-complete=pc_other:0\u0007`;
      const resumed = reconnect(tail, "running");
      vi.advanceTimersByTime(2000);
      expect(started.onCommandComplete).not.toHaveBeenCalled();

      deliverLive(
        resumed,
        `\u001B]777;poracode-shell-complete=${started.token}:0\u0007`,
        tail.length,
      );
      expect(started.onCommandComplete).toHaveBeenCalledExactlyOnceWith(0);
    });

    it("never reads the echoed command text as a completion marker", async () => {
      const started = startWrittenCommand();
      deliverLive(started.sender, lastWrite(), 21);
      vi.advanceTimersByTime(2000);

      expect(started.onCommandComplete).not.toHaveBeenCalled();
    });
  });
});

describe("runShellScriptToCompletion", () => {
  beforeEach(() => {
    resetRemoteTerminalFeed();
    bridge.onSupervisorEvent.mockReset();
    bridge.startShell.mockReset().mockResolvedValue(undefined);
    bridge.writeTerminal.mockReset().mockResolvedValue(undefined);
    bridge.closeThread.mockReset().mockResolvedValue(undefined);
  });

  it("waits for a remote shell prompt before writing through the terminal feed", async () => {
    const desktopId = "desktop-1";
    const shellId = "shell:remote";
    const sender = vi.fn<() => boolean>(() => true);
    setRemoteTerminalSocketSender(desktopId, sender);

    const running = runShellScriptToCompletion(
      shellId,
      {
        kind: "posix",
        path: "/remote/project",
        remoteServerId: desktopId,
      },
      "printf ready",
    );

    expect(sender).toHaveBeenCalledWith({ type: "terminal-watch", id: shellId });
    await vi.waitFor(() =>
      expect(bridge.startShell).toHaveBeenCalledWith({
        shellId,
        projectLocation: {
          kind: "posix",
          path: "/remote/project",
          remoteServerId: desktopId,
        },
      }),
    );
    handleRemoteTerminalServerMessage(desktopId, {
      type: "terminal-output",
      id: shellId,
      data: "direnv: loading /remote/project\r\n",
    });
    handleRemoteTerminalServerMessage(desktopId, {
      type: "terminal-output",
      id: shellId,
      data: "\u001B[0c",
    });
    expect(bridge.writeTerminal).not.toHaveBeenCalled();
    handleRemoteTerminalServerMessage(desktopId, {
      type: "terminal-output",
      id: shellId,
      data: "\u001B]133;B",
    });
    expect(bridge.writeTerminal).not.toHaveBeenCalled();
    handleRemoteTerminalServerMessage(desktopId, {
      type: "terminal-output",
      id: shellId,
      data: "\u001B\\",
    });
    await vi.waitFor(() =>
      expect(bridge.writeTerminal).toHaveBeenCalledWith({
        threadId: shellId,
        data: "printf ready\rexit\r",
      }),
    );
    emitRemoteTerminalExited(desktopId, shellId, 0);

    await expect(running).resolves.toBeUndefined();
    expect(sender).toHaveBeenCalledWith({ type: "terminal-unwatch", id: shellId });
    expect(bridge.onSupervisorEvent).not.toHaveBeenCalled();
  });
});

describe("startDeferredPanelShell", () => {
  const projectLocation = { kind: "posix" as const, path: "/repo" };

  beforeEach(() => {
    waitForPendingSharedSettings.mockReset().mockResolvedValue(undefined);
    bridge.startShell.mockReset().mockResolvedValue(undefined);
    clearEagerShellStart("shell:deferred");
  });

  it("marks the shell synchronously, before pending settings resolve", async () => {
    waitForPendingSharedSettings.mockReturnValueOnce(new Promise(() => {}));

    void startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });

    // The panel's guard reads this mark on a concurrent resize callback, so it
    // must exist before the first await lets another callback run.
    expect(wasShellStartedDeferred("shell:deferred")).toBe(true);
    expect(bridge.startShell).not.toHaveBeenCalled();
  });

  it("keeps the mark on success and clears it on failure so the panel can retry", async () => {
    await startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });
    expect(wasShellStartedDeferred("shell:deferred")).toBe(true);

    bridge.startShell.mockRejectedValueOnce(new Error("offline"));
    await expect(
      startDeferredPanelShell({ shellId: "shell:deferred", projectLocation }),
    ).rejects.toThrow("offline");
    expect(wasShellStartedDeferred("shell:deferred")).toBe(false);

    await startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });
    expect(bridge.startShell).toHaveBeenCalledTimes(3);
  });

  it("does not re-mark a start whose shell exited while it was in flight", async () => {
    let resolveStart!: () => void;
    bridge.startShell.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveStart = resolve;
      }),
    );
    const pending = startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });

    noteShellExited("shell:deferred");
    resolveStart();
    await pending;

    expect(wasShellStartedDeferred("shell:deferred")).toBe(false);
  });

  it("clears the mark when the shell exits", async () => {
    await startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });
    expect(wasShellStartedDeferred("shell:deferred")).toBe(true);

    noteShellExited("shell:deferred");

    expect(wasShellStartedDeferred("shell:deferred")).toBe(false);
  });

  it("clearEagerShellStart also forgets the deferred mark", async () => {
    await startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });
    expect(wasShellStartedDeferred("shell:deferred")).toBe(true);

    clearEagerShellStart("shell:deferred");

    expect(wasShellStartedDeferred("shell:deferred")).toBe(false);
  });

  it("clears the mark when the supervisor reports the shell exited", async () => {
    // Fresh module instance so the exit listener binds to this test's bridge
    // wiring instead of whatever an earlier test registered.
    vi.resetModules();
    supervisorHandlers.length = 0;
    bridge.onSupervisorEvent.mockReset().mockImplementation((handler) => {
      supervisorHandlers.push(handler);
      return () => {
        const index = supervisorHandlers.indexOf(handler);
        if (index >= 0) supervisorHandlers.splice(index, 1);
      };
    });
    const fresh = await import("./shellUtils");

    await fresh.startDeferredPanelShell({ shellId: "shell:deferred", projectLocation });
    expect(fresh.wasShellStartedDeferred("shell:deferred")).toBe(true);

    emit({ type: "thread-exited", threadId: "shell:deferred", exitCode: 0 });

    expect(fresh.wasShellStartedDeferred("shell:deferred")).toBe(false);
    expect(supervisorHandlers).toHaveLength(1);
  });

  it("marks only the wrapper — plain startShell stays unmarked", async () => {
    await startShellWithCurrentSettings({ shellId: "shell:other", projectLocation });

    expect(wasShellStartedDeferred("shell:other")).toBe(false);
    expect(wasShellStartedDeferred("shell:deferred")).toBe(false);
  });
});
