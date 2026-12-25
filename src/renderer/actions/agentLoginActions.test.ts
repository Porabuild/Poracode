import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { TerminalSocketSender } from "@/shared/remote/terminalFeed";
import type { AgentStatus, Project } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";

const bridge = vi.hoisted(() => ({
  platform: "darwin" as NodeJS.Platform,
  startShell: vi.fn<(payload: unknown) => Promise<void>>(),
  closeThread: vi.fn<() => Promise<void>>(),
  onSupervisorEvent: vi.fn<(handler: (event: SupervisorEvent) => void) => () => void>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  openExternalNative: vi.fn<(url: string) => Promise<void>>(),
  setRendererEventInterests: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  readTerminalSnapshot: vi.fn<() => Promise<null>>().mockResolvedValue(null),
}));

const supervisorHandlers = vi.hoisted(() => [] as Array<(event: SupervisorEvent) => void>);
const loginTerminalStore = vi.hoisted(() => ({
  open: vi.fn<(input: { shellId: string }) => void>(),
  close: vi.fn<() => void>(),
  markFailed: vi.fn<(shellId: string, exitCode: number) => void>(),
  active: undefined as { onForceClose?: () => void; shellId: string } | undefined,
}));
const writeScriptToShellMock = vi.hoisted(() => vi.fn<(shellId: string, script: string) => void>());
const startShellWithCurrentSettingsMock = vi.hoisted(() =>
  vi.fn<(payload: unknown) => Promise<void>>(),
);

vi.mock("@heroui/react", () => ({
  toast: {
    danger: vi.fn<(message: string) => void>(),
    success: vi.fn<(message: string) => void>(),
    warning: vi.fn<(message: string) => void>(),
  },
}));

vi.mock("@/renderer/bridge", () => ({
  isWindows: () => bridge.platform === "win32",
  readBridge: () => bridge,
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: {
    getState: () => ({ projects: [], threads: [], view: { kind: "draft", projectId: "project" } }),
  },
}));

vi.mock("@/renderer/state/devTerminalStore", () => ({
  useDevTerminalStore: {
    getState: () => ({ activeProjectId: undefined }),
  },
}));

vi.mock("@/renderer/state/loginTerminalStore", () => ({
  useLoginTerminalStore: {
    getState: () => loginTerminalStore,
  },
}));

vi.mock("@/renderer/state/panelStore", () => ({
  usePanelStore: {
    getState: () => ({ setRightPanelTab: vi.fn<(tab: string) => void>() }),
  },
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: {
    getState: () => ({ terminalPosition: "bottom" }),
  },
}));

vi.mock("@/renderer/utils/shellUtils", () => ({
  disposeRoutedShellSession: vi.fn<(shellId: string) => void>(),
  startShellWithCurrentSettings: startShellWithCurrentSettingsMock,
  writeScriptToShell: writeScriptToShellMock,
}));

import { toast } from "@heroui/react";
import {
  handleRemoteTerminalServerMessage,
  resetRemoteTerminalFeed,
  setRemoteTerminalSocketSender,
} from "@/renderer/state/remoteTerminalFeed";
import type { RemoteTerminalWatchResultReady } from "@/shared/remote/protocol";
import { antigravityCliInstallCommand } from "@/renderer/views/SettingsOverlay/parts/antigravityRuntimeInstall";
import { runAgentInstallCommand, runAgentLoginCommand } from "./agentLoginActions";
import { registerTerminalLoginCompletion } from "@/renderer/components/providers/terminalLogin";

type WatchSender = TerminalSocketSender;

/** The watchId of the most recent cursor-sync watch the feed sent for `shellId`. */
function lastWatchId(sender: Mock<WatchSender>, shellId: string): string {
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
  shellId: string,
  input: {
    data: string;
    processState?: "running" | "exited";
    generation?: string;
    fromCursor?: number;
  },
): void {
  const ready: RemoteTerminalWatchResultReady = {
    status: "ready",
    generation: input.generation ?? "gen-1",
    fromCursor: input.fromCursor ?? 0,
    toCursor: (input.fromCursor ?? 0) + input.data.length,
    data: input.data,
    processState: input.processState ?? "running",
    terminalSize: null,
  };
  handleRemoteTerminalServerMessage("desktop-1", {
    type: "terminal-watch-result",
    id: shellId,
    cursorSync: { version: 1, watchId: lastWatchId(sender, shellId), result: ready },
  });
}

const wslProject: Project = {
  id: "project",
  name: "Project",
  location: {
    kind: "wsl",
    distro: "Ubuntu",
    linuxPath: "/home/demo/project",
    uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
  },
  createdAt: new Date(0).toISOString(),
};

const windowsProject: Project = {
  id: "windows-project",
  name: "Windows Project",
  location: {
    kind: "windows",
    path: "C:\\repo",
  },
  createdAt: new Date(0).toISOString(),
};

const posixProject: Project = {
  id: "posix-project",
  name: "Posix Project",
  location: {
    kind: "posix",
    path: "/Users/demo/project",
  },
  createdAt: new Date(0).toISOString(),
};

const remoteProject: Project = {
  id: "remote-project",
  remoteServerId: "desktop-1",
  name: "Remote Project",
  location: {
    kind: "posix",
    path: "/remote/project",
    remoteServerId: "desktop-1",
  },
  createdAt: new Date(0).toISOString(),
};

afterEach(() => {
  resetRemoteTerminalFeed();
  vi.useRealTimers();
});

function emit(event: SupervisorEvent) {
  for (const handler of supervisorHandlers) handler(event);
}

function unwrapBashScript(script: string): string {
  const prefix = "command bash -lc ";
  expect(script.startsWith(prefix)).toBe(true);
  const quoted = script.slice(prefix.length);
  expect(quoted.startsWith("'")).toBe(true);
  expect(quoted.endsWith("'")).toBe(true);
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

describe("runAgentLoginCommand", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    bridge.platform = "darwin";
    supervisorHandlers.length = 0;
    bridge.startShell.mockReset().mockResolvedValue(undefined);
    bridge.closeThread.mockReset().mockResolvedValue(undefined);
    bridge.openExternal.mockReset().mockResolvedValue(undefined);
    bridge.openExternalNative.mockReset().mockResolvedValue(undefined);
    bridge.onSupervisorEvent.mockReset().mockImplementation((handler) => {
      supervisorHandlers.push(handler);
      return () => {
        const index = supervisorHandlers.indexOf(handler);
        if (index >= 0) supervisorHandlers.splice(index, 1);
      };
    });
    loginTerminalStore.open.mockReset().mockImplementation((session) => {
      loginTerminalStore.active = session;
    });
    loginTerminalStore.close.mockReset();
    loginTerminalStore.markFailed.mockReset();
    loginTerminalStore.active = undefined;
    writeScriptToShellMock.mockReset();
    startShellWithCurrentSettingsMock
      .mockReset()
      .mockImplementation((payload) => bridge.startShell(payload));
  });

  it("closes the running login shell when its provider confirms browser authentication", async () => {
    let complete!: () => void;
    const stop = vi.fn<() => void>();
    registerTerminalLoginCompletion("fixture-server", ({ onAuthenticated }) => {
      complete = onAuthenticated;
      return stop;
    });
    const status: AgentStatus = {
      kind: "fixture-server",
      label: "Server agent",
      installed: true,
      authState: "unknown",
      capabilities: {
        models: [],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: false,
        supportsDirectInput: false,
        liveInputMode: "server",
        presentationMode: "gui",
        settingDefs: [],
      },
    };
    const onCommandComplete = vi.fn<(exitCode: number) => void>();
    runAgentLoginCommand({
      label: status.label,
      command: "agent web",
      status,
      project: windowsProject,
      onCommandComplete,
    });
    await Promise.resolve();
    const shellId = loginTerminalStore.active?.shellId;
    complete();
    complete();
    expect(onCommandComplete).toHaveBeenCalledExactlyOnceWith(0);
    expect(stop).toHaveBeenCalledOnce();
    expect(bridge.closeThread).toHaveBeenCalledWith({ threadId: shellId });
    expect(loginTerminalStore.close).toHaveBeenCalledOnce();
  });

  it("does not dismiss a replacement login when the old command's close timer fires", async () => {
    runAgentLoginCommand({ label: "Agent", command: "agent login", project: windowsProject });
    const shellId = loginTerminalStore.active!.shellId;
    const token = /poracode-login-complete=([^:]+):/u.exec(
      writeScriptToShellMock.mock.calls[0]?.[1] ?? "",
    )?.[1];
    emit({
      type: "thread-output",
      threadId: shellId,
      data: `\u001B]777;poracode-login-complete=${token}:0\u0007`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    loginTerminalStore.active = { shellId: "login:replacement" };
    await vi.advanceTimersByTimeAsync(1200);
    expect(loginTerminalStore.close).not.toHaveBeenCalled();
  });

  it("keeps a second install open when the previous installer's close timer fires", async () => {
    runAgentInstallCommand({
      label: "First agent",
      command: "first-agent install",
      project: posixProject,
    });
    const shellId = loginTerminalStore.active!.shellId;
    const token = /poracode-login-complete=([^:]+):/u.exec(
      writeScriptToShellMock.mock.calls[0]?.[1] ?? "",
    )?.[1];
    expect(token).toBeDefined();
    emit({
      type: "thread-output",
      threadId: shellId,
      data: `\u001B]777;poracode-login-complete=${token}:0\u0007`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    runAgentInstallCommand({
      label: "Second agent",
      command: "second-agent install",
      project: posixProject,
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect(loginTerminalStore.close).not.toHaveBeenCalled();
  });

  it("opens hard-wrapped WSL auth URLs in the native browser", async () => {
    runAgentLoginCommand({
      label: "Grok",
      command: "grok login",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    expect(shellId).toBeTruthy();
    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    const innerScript = unwrapBashScript(script);
    expect(script).not.toContain("cmd.exe /c start");
    expect(innerScript).toContain(
      "clear; BROWSER='/bin/true' DISPLAY='' WAYLAND_DISPLAY='' grok login",
    );

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: "Open https://auth.x.ai/oauth2/authorize?response_type=code\n",
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.openExternalNative).not.toHaveBeenCalled();

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: "&client_id=grok-build\n&redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Fcallback\n",
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledWith(
      "https://auth.x.ai/oauth2/authorize?response_type=code&client_id=grok-build&redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Fcallback",
    );
  });

  it("opens complete long WSL auth URLs after suppressing the agent browser", async () => {
    runAgentLoginCommand({
      label: "Grok",
      command: "grok login",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    const url =
      "https://auth.x.ai/oauth2/authorize?response_type=code&client_id=b1a00492-073a-47ea-816f-4c329264a828&redirect_uri=http%3A%2F%2F127.0.0.1%3A45417%2Fcallback&scope=openid%20profile%20email%20offline_access%20grok-cli%3Aaccess%20api%3Aaccess&code_challenge=MDPixKrsA5K4QIgvDtSEPlQniofqpd2Rr8wT5HEzo5I&code_challenge_method=S256&state=019e5ddb-3198-7542-8504-714899198f01&nonce=019e5ddb-3198-7542-8504-7154a7bf6c98";

    expect(unwrapBashScript(writeScriptToShellMock.mock.calls[0]?.[1] ?? "")).toContain(
      "clear; BROWSER='/bin/true' DISPLAY='' WAYLAND_DISPLAY='' grok login",
    );

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `Open this URL to sign in:\n  ${url}\n`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledWith(url);
  });

  it("sets profile env via PowerShell assignments on native Windows, not a POSIX prefix", async () => {
    runAgentLoginCommand({
      label: "Claude Code",
      command: "claude auth login",
      env: { CLAUDE_CONFIG_DIR: "C:\\Users\\sdsle\\.poracode\\claude-profiles\\home" },
      project: windowsProject,
    });

    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    // PowerShell can't run `KEY=value command`; it must assign $env: first.
    expect(script).toContain(
      "Clear-Host; $env:CLAUDE_CONFIG_DIR = 'C:\\Users\\sdsle\\.poracode\\claude-profiles\\home'; claude auth login",
    );
    expect(script).not.toContain("CLAUDE_CONFIG_DIR=C:");
    expect(startShellWithCurrentSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectLocation: windowsProject.location,
        startInHome: true,
        windowsShellRuntime: "powershell",
      }),
    );
  });

  it("sets profile env via an inline POSIX prefix on WSL", async () => {
    runAgentLoginCommand({
      label: "Claude Code",
      command: "claude auth login",
      env: { CLAUDE_CONFIG_DIR: "/home/demo/.claude-profiles/home" },
      project: wslProject,
    });

    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    expect(unwrapBashScript(script)).toContain(
      "clear; CLAUDE_CONFIG_DIR='/home/demo/.claude-profiles/home' BROWSER='/bin/true' DISPLAY='' WAYLAND_DISPLAY='' claude auth login",
    );
  });

  it("does not intercept login URLs on native Windows so the CLI's own browser opener wins", async () => {
    runAgentLoginCommand({
      label: "Grok",
      command: "grok login",
      project: windowsProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    const url =
      "https://auth.x.ai/oauth2/authorize?response_type=code&client_id=b1a00492-073a-47ea-816f-4c329264a828&redirect_uri=http%3A%2F%2F127.0.0.1%3A37155%2Fcallback&scope=openid%20profile%20email%20offline_access%20grok-cli%3Aaccess%20api%3Aaccess&code_challenge=XZGsVbiV8w8TRiC3gHnWDKL8TsuK2tFNeVR9md4tA34&code_challenge_method=S256&state=019e5e1e-040a-78c1-bbd6-1585cd381488&nonce=019e5e1e-040a-78c1-bbd6-159774c2afa3";

    // BROWSER override is WSL-only; Clear-Host runs as-is on native Windows.
    expect(writeScriptToShellMock.mock.calls[0]?.[1] ?? "").toContain("Clear-Host; grok login");

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `\r\nSigning in with Grok...\r\n\r\nOpen this URL to sign in:\r\n  ${url}\r\n\r\nPaste the URL here if it doesn't connect:\r\n`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).not.toHaveBeenCalled();
  });

  it("does not append following prompt text to xAI device auth URLs", async () => {
    runAgentLoginCommand({
      label: "Grok",
      command: "grok login --device-auth",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: [
        "To sign in, open this URL in your browser:\n\n",
        "  https://accounts.x.ai/oauth2/device?user_code=E9YP-N7CQIf prompted, confirm this code:\n\n",
        "  E9YP-N7CQ\n",
      ].join(""),
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledWith(
      "https://accounts.x.ai/oauth2/device?user_code=E9YP-N7CQ",
    );
  });

  it("normalizes Codex device auth URLs when auto-opening from WSL output", async () => {
    runAgentLoginCommand({
      label: "Codex",
      command: "codex login --device-auth",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: "1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device2. Enter this one-time code\n",
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
  });

  it("does not auto-open Codex's local callback server URL", async () => {
    runAgentLoginCommand({
      label: "Codex",
      command: "codex login",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    const authUrl =
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\n${authUrl}\n`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledTimes(1);
    expect(bridge.openExternalNative).toHaveBeenCalledWith(authUrl);
  });

  it("opens Cursor WSL browser login URLs", async () => {
    runAgentLoginCommand({
      label: "Cursor",
      command: "cursor-agent login",
      env: { NO_OPEN_BROWSER: "1" },
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    const url =
      "https://cursor.com/loginDeepControl?challenge=C_7tIakH9LsaJ5eBDQVlz6IYoQvg93TP5qmAkdBFFY&uuid=801340c1-2708-4d80-afaa-197f054a7e58&mode=login&redirectTarget=cli";

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `Open a browser and navigate to this link: ${url}\n`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledWith(url);
  });

  it("keeps Kimi WSL login to one native browser launch", async () => {
    runAgentLoginCommand({
      label: "Kimi Code",
      command: "'/home/demo/.kimi-code/bin/kimi' login",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    expect(unwrapBashScript(writeScriptToShellMock.mock.calls[0]?.[1] ?? "")).toContain(
      "clear; BROWSER='/bin/true' DISPLAY='' WAYLAND_DISPLAY='' '/home/demo/.kimi-code/bin/kimi' login",
    );

    const url = "https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH";
    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `Opening browser for Kimi device login: ${url}\n`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);
    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `If the browser did not open, paste this URL: ${url}\n`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).toHaveBeenCalledTimes(1);
    expect(bridge.openExternalNative).toHaveBeenCalledWith(url);
  });

  it("does not auto-open Gemini WSL login links", async () => {
    runAgentLoginCommand({
      label: "Gemini",
      command: "gemini /auth",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    expect(unwrapBashScript(writeScriptToShellMock.mock.calls[0]?.[1] ?? "")).toContain(
      "clear; BROWSER='/bin/true' DISPLAY='' WAYLAND_DISPLAY='' gemini /auth",
    );

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: "https://geminicli.com/docs/resources/tos-privacy/%E2%94%82\n",
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(bridge.openExternalNative).not.toHaveBeenCalled();
  });

  it("marks the login overlay as failed when the command exits unsuccessfully", async () => {
    runAgentLoginCommand({
      label: "Grok",
      command: "grok login",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    const token = /poracode-login-complete=([^:]+):/u.exec(script)?.[1];
    expect(token).toBeTruthy();

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `\u001B]777;poracode-login-complete=${token}:1\u0007`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });
    await vi.advanceTimersByTimeAsync(1200);

    expect(loginTerminalStore.close).not.toHaveBeenCalled();
    expect(loginTerminalStore.markFailed).toHaveBeenCalledWith(shellId, 1);
    expect(toast.danger).not.toHaveBeenCalled();
  });

  it("auto-closes the login overlay after a successful command exit", async () => {
    runAgentLoginCommand({
      label: "Grok",
      command: "grok login",
      project: wslProject,
    });

    const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    const token = /poracode-login-complete=([^:]+):/u.exec(script)?.[1];
    expect(token).toBeTruthy();

    emit({
      type: "thread-output",
      threadId: shellId!,
      data: `\u001B]777;poracode-login-complete=${token}:0\u0007`,
      outputLength: 0,
      terminalInstanceId: "gen-test",
    });

    expect(loginTerminalStore.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1200);
    expect(loginTerminalStore.close).toHaveBeenCalledTimes(1);
  });

  it("wraps non-Windows install commands in bash so fish does not parse POSIX syntax", async () => {
    runAgentInstallCommand({
      label: "OpenCode",
      command:
        "if command -v curl >/dev/null 2>&1; then curl -fsSL https://opencode.ai/install | bash; elif command -v brew >/dev/null 2>&1; then brew install anomalyco/tap/opencode; elif command -v npm >/dev/null 2>&1; then npm install -g opencode-ai; fi",
      project: posixProject,
    });

    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    expect(script).toMatch(/^command bash -lc '/u);

    const innerScript = unwrapBashScript(script);
    expect(innerScript).toContain("https://opencode.ai/install | bash");
    // A download that fails must not end as a successful empty script.
    expect(innerScript.startsWith("set -o pipefail; ")).toBe(true);
    expect(innerScript).toContain("printf '\\033]777;poracode-login-complete=lc_");
    expect(innerScript).toContain('"$__lc_exit"');
  });

  it("keeps the completion marker reachable after the Antigravity POSIX installer", async () => {
    const command = antigravityCliInstallCommand(posixProject);
    expect(command).toContain('test "$antigravity_install_status" -eq 0');
    expect(command).toContain("else printf");
    expect(command).toContain("; false; fi");
    expect(command).not.toMatch(/(?:^|[;}])\s*exit\b/u);

    runAgentInstallCommand({ label: "Antigravity", command, project: posixProject });

    const innerScript = unwrapBashScript(writeScriptToShellMock.mock.calls[0]?.[1] ?? "");
    expect(innerScript.indexOf("poracode-login-complete=")).toBeGreaterThan(
      innerScript.indexOf(command),
    );
  });

  it("keeps the completion marker reachable after Antigravity Windows failures", async () => {
    bridge.platform = "win32";
    const command = antigravityCliInstallCommand(windowsProject);
    expect(command).toContain("cmd /c exit 1");
    expect(command).not.toMatch(/(?:^|[;}])\s*exit\b/u);

    runAgentInstallCommand({ label: "Antigravity", command, project: windowsProject });

    const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
    expect(script.indexOf("poracode-login-complete=")).toBeGreaterThan(script.indexOf(command));
    expect(script).toContain("$lcExit");
  });

  it.each([0, 1])(
    "reports a background update completing with exit %i without disturbing a login",
    async (code) => {
      const login = { shellId: "login:existing", onForceClose: vi.fn<() => void>() };
      loginTerminalStore.active = login;
      const onCommandComplete = vi.fn<(exitCode: number) => void>();
      runAgentInstallCommand({
        label: "Update Cursor SDK",
        command: "npm install -g '@cursor/sdk@1.4.1'",
        project: posixProject,
        purpose: "update",
        onCommandComplete,
      });
      const [shellId, script] = writeScriptToShellMock.mock.calls[0]!;
      expect(script).toMatch(/^command bash -lc '/u);
      const token = /poracode-login-complete=([^:]+):/u.exec(script)?.[1];
      expect(token).toBeTruthy();
      emit({
        type: "thread-output",
        threadId: shellId,
        data: `\u001B]777;poracode-login-complete=${token}:${code}\u0007`,
        outputLength: 0,
        terminalInstanceId: "gen-test",
      });
      await vi.advanceTimersByTimeAsync(1200);
      expect(onCommandComplete).toHaveBeenCalledExactlyOnceWith(code);
      expect(loginTerminalStore.active).toBe(login);
      expect(login.onForceClose).not.toHaveBeenCalled();
      expect(loginTerminalStore.open).not.toHaveBeenCalled();
      expect(loginTerminalStore.close).not.toHaveBeenCalled();
      expect(bridge.closeThread).toHaveBeenCalledExactlyOnceWith({ threadId: shellId });
      expect(startShellWithCurrentSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectLocation: posixProject.location,
          startInHome: true,
        }),
      );
      expect(startShellWithCurrentSettingsMock.mock.calls[0]?.[0]).not.toHaveProperty(
        "windowsShellRuntime",
      );
    },
  );

  it.each(["exit", "timeout"] as const)(
    "reports a background update %s without a completion marker as a failure",
    async (ending) => {
      const login = { shellId: "login:existing", onForceClose: vi.fn<() => void>() };
      loginTerminalStore.active = login;
      const onCommandComplete = vi.fn<(exitCode: number) => void>();
      runAgentInstallCommand({
        label: "Update Cursor SDK",
        command: "npm install -g '@cursor/sdk@1.4.1'",
        project: posixProject,
        purpose: "update",
        onCommandComplete,
      });
      const [shellId] = writeScriptToShellMock.mock.calls[0]!;

      if (ending === "exit") {
        emit({ type: "thread-exited", threadId: shellId, exitCode: 0 });
      } else {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      }
      await Promise.resolve();

      expect(onCommandComplete).toHaveBeenCalledExactlyOnceWith(-1);
      expect(loginTerminalStore.active).toBe(login);
      expect(loginTerminalStore.markFailed).not.toHaveBeenCalled();
      expect(bridge.closeThread).toHaveBeenCalledExactlyOnceWith({ threadId: shellId });
    },
  );

  it("reports a background update start failure without disturbing an active login", async () => {
    const login = { shellId: "login:existing", onForceClose: vi.fn<() => void>() };
    loginTerminalStore.active = login;
    startShellWithCurrentSettingsMock.mockRejectedValueOnce(new Error("spawn failed"));
    const onCommandComplete = vi.fn<(exitCode: number) => void>();
    runAgentInstallCommand({
      label: "Update Cursor SDK",
      command: "npm install -g '@cursor/sdk@1.4.1'",
      project: posixProject,
      purpose: "update",
      onCommandComplete,
    });
    await Promise.resolve();

    expect(onCommandComplete).toHaveBeenCalledExactlyOnceWith(-1);
    expect(loginTerminalStore.active).toBe(login);
    expect(loginTerminalStore.close).not.toHaveBeenCalled();
    expect(toast.danger).not.toHaveBeenCalled();
  });

  it.each(["exit", "timeout"] as const)(
    "reports an installer %s without a completion marker as a failure",
    async (ending) => {
      const onCommandComplete = vi.fn<(exitCode: number) => void>();
      runAgentInstallCommand({
        label: "SDK",
        command: "sdk install",
        project: posixProject,
        onCommandComplete,
      });
      const shellId = loginTerminalStore.active!.shellId;

      if (ending === "exit") {
        emit({ type: "thread-exited", threadId: shellId, exitCode: 0 });
      } else {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      }

      expect(onCommandComplete).toHaveBeenCalledExactlyOnceWith(-1);
      expect(loginTerminalStore.markFailed).toHaveBeenCalledExactlyOnceWith(shellId, -1);
      loginTerminalStore.active?.onForceClose?.();
      expect(onCommandComplete).toHaveBeenCalledOnce();
    },
  );

  describe("completion marker recovery across snapshots", () => {
    function startRemoteLogin(): { shellId: string; token: string } {
      runAgentLoginCommand({
        label: "Grok",
        command: "grok login",
        project: remoteProject,
      });
      const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
      expect(shellId).toBeTruthy();
      const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
      const token = /poracode-login-complete=([^:]+):/u.exec(script)?.[1];
      expect(token).toBeTruthy();
      return { shellId: shellId!, token: token! };
    }

    it("completes when a fresh-watch baseline already contains this action's marker", async () => {
      resetRemoteTerminalFeed();
      const sender = vi.fn<WatchSender>(() => true);
      setRemoteTerminalSocketSender("desktop-1", sender, { cursorSyncVersion: 1 });
      const { shellId, token } = startRemoteLogin();

      // The command finished while the socket was down; the reconnect baseline
      // (full retained tail) is the only delivery of the marker bytes.
      deliverReady(sender, shellId, {
        data: `Signing you in…\u001B]777;poracode-login-complete=${token}:0\u0007`,
      });

      expect(loginTerminalStore.markFailed).not.toHaveBeenCalled();
      expect(loginTerminalStore.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1200);
      expect(loginTerminalStore.close).toHaveBeenCalledTimes(1);
    });

    it("completes from a retained exited baseline and ignores a foreign token", async () => {
      resetRemoteTerminalFeed();
      const sender = vi.fn<WatchSender>(() => true);
      setRemoteTerminalSocketSender("desktop-1", sender, { cursorSyncVersion: 1 });
      const { shellId, token } = startRemoteLogin();

      deliverReady(sender, shellId, {
        data: `\u001B]777;poracode-login-complete=lc_other-action:0\u0007`,
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(loginTerminalStore.markFailed).not.toHaveBeenCalled();
      expect(loginTerminalStore.close).not.toHaveBeenCalled();

      const recovered = vi.fn<WatchSender>(() => true);
      setRemoteTerminalSocketSender("desktop-1", recovered, { cursorSyncVersion: 1 });
      deliverReady(recovered, shellId, {
        data: `\u001B]777;poracode-login-complete=${token}:1\u0007`,
        processState: "exited",
        generation: "gen-2",
      });
      expect(loginTerminalStore.markFailed).toHaveBeenCalledWith(shellId, 1);
    });

    it("waits for the full exit code when live output splits it before the terminator", async () => {
      runAgentLoginCommand({
        label: "Grok",
        command: "grok login",
        project: wslProject,
      });
      const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
      const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
      const token = /poracode-login-complete=([^:]+):/u.exec(script)?.[1];

      emit({
        type: "thread-output",
        threadId: shellId!,
        data: `\u001B]777;poracode-login-complete=${token}:1`,
        outputLength: 0,
        terminalInstanceId: "gen-test",
      });
      await vi.advanceTimersByTimeAsync(2000);
      // "1" alone is not an exit code: the marker has no terminator yet.
      expect(loginTerminalStore.markFailed).not.toHaveBeenCalled();

      emit({
        type: "thread-output",
        threadId: shellId!,
        data: `2\u0007`,
        outputLength: 0,
        terminalInstanceId: "gen-test",
      });
      expect(loginTerminalStore.markFailed).toHaveBeenCalledWith(shellId, 12);
    });

    it("scans a whole oversized live chunk instead of only its trailing window", async () => {
      runAgentLoginCommand({
        label: "Grok",
        command: "grok login",
        project: wslProject,
      });
      const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
      const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";
      const token = /poracode-login-complete=([^:]+):/u.exec(script)?.[1];

      emit({
        type: "thread-output",
        threadId: shellId!,
        data: `${"x".repeat(2000)}\u001B]777;poracode-login-complete=${token}:0\u0007`,
        outputLength: 0,
        terminalInstanceId: "gen-test",
      });
      await vi.advanceTimersByTimeAsync(1200);
      expect(loginTerminalStore.close).toHaveBeenCalledTimes(1);
    });

    it("never completes from the echoed command text or after force close", async () => {
      runAgentLoginCommand({
        label: "Grok",
        command: "grok login",
        project: wslProject,
      });
      const shellId = loginTerminalStore.open.mock.calls[0]?.[0].shellId;
      const script = writeScriptToShellMock.mock.calls[0]?.[1] ?? "";

      // The echoed command line spells the marker with `\033` text, not a raw
      // ESC byte — it must never be read as a real completion signal.
      emit({
        type: "thread-output",
        threadId: shellId!,
        data: script,
        outputLength: 0,
        terminalInstanceId: "gen-test",
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(loginTerminalStore.markFailed).not.toHaveBeenCalled();
      expect(loginTerminalStore.close).not.toHaveBeenCalled();

      loginTerminalStore.active?.onForceClose?.();
      emit({
        type: "thread-output",
        threadId: shellId!,
        data: `before-close\u001B]777;poracode-login-complete=x:0\u0007after-close\u001B]777;poracode-login-complete=${
          /poracode-login-complete=([^:]+):/u.exec(script)?.[1]
        }:0\u0007`,
        outputLength: 0,
        terminalInstanceId: "gen-test",
      });
      expect(loginTerminalStore.markFailed).not.toHaveBeenCalled();
      expect(loginTerminalStore.close).not.toHaveBeenCalled();
    });
  });
});
