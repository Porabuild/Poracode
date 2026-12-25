import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type { AgentStatus, Project, ProjectLocation } from "@/shared/contracts";
import { watchTerminalLoginCompletion } from "@/renderer/components/providers/terminalLogin";
import { stripAnsi } from "@/shared/ansi";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useLoginTerminalStore } from "@/renderer/state/loginTerminalStore";
import { watchRoutedTerminal } from "@/renderer/state/remoteTerminalFeed";
import { CommandCompletionParser } from "@/renderer/utils/commandCompletion";
import {
  disposeRoutedShellSession,
  startShellWithCurrentSettings,
  writeScriptToShell,
} from "@/renderer/utils/shellUtils";

function resolveLoginProject(): Project | undefined {
  const app = useAppStore.getState();
  const view = app.view;
  const terminalProjectId = useDevTerminalStore.getState().activeProjectId;
  if (terminalProjectId) {
    const project = app.projects.find((candidate) => candidate.id === terminalProjectId);
    if (project) return project;
  }

  if (view.kind === "draft" || view.kind === "experiment") {
    const project = app.projects.find((candidate) => candidate.id === view.projectId);
    if (project) return project;
  }

  if (view.kind === "thread") {
    const focusedThreadId =
      app.focusedPaneId && view.panes.includes(app.focusedPaneId)
        ? app.focusedPaneId
        : view.panes[0];
    const thread = app.threads.find((candidate) => candidate.id === focusedThreadId);
    const project = thread
      ? app.projects.find((candidate) => candidate.id === thread.projectId)
      : undefined;
    if (project) return project;
  }

  return app.projects[0];
}

export function runAgentLoginCommand(input: {
  label: string;
  command: string;
  env?: Record<string, string>;
  onCommandComplete?: (exitCode: number) => void;
  project?: Project;
  status?: AgentStatus;
}): boolean {
  const project = input.project ?? resolveLoginProject();
  if (!project) {
    toast.warning(i18n._(msg`Add a project before signing in.`));
    return false;
  }

  // Replace any active login session — only one terminal panel at a time.
  const previous = useLoginTerminalStore.getState().active;
  if (previous) {
    previous.onForceClose?.();
    disposeRoutedShellSession(previous.shellId);
    void readBridge()
      .closeThread({ threadId: previous.shellId })
      .catch(() => undefined);
  }

  const shellId = `login:${crypto.randomUUID()}`;
  // On WSL the agent CLI can't reach the Windows browser on its own, so we
  // suppress its opener and watch stdout for auth URLs to hand off via the
  // Windows shell. Clearing the WSLg display variables matters for CLIs such
  // as Kimi that call xdg-open directly instead of honoring BROWSER. Native
  // macOS / Windows CLIs already open their own browser, so a renderer-side
  // watcher would just double-launch.
  const suppressWslBrowser = project.location.kind === "wsl";
  const interceptWslUrls = suppressWslBrowser && !isGeminiLoginCommand(input);
  // Wipe the bash prompt + echoed script line that briefly appear before the
  // TUI takes over. `clear` (POSIX) / `Clear-Host` (PowerShell) gives the
  // overlay a clean canvas so the user only sees the agent's own UI.
  const loginCommand = buildTerminalCommand({
    command: input.command,
    env: suppressWslBrowser
      ? {
          ...(input.env ?? {}),
          BROWSER: "/bin/true",
          DISPLAY: "",
          WAYLAND_DISPLAY: "",
        }
      : input.env,
    locationKind: project.location.kind,
  });
  const command =
    project.location.kind === "windows" ? `Clear-Host; ${loginCommand}` : `clear; ${loginCommand}`;
  const remoteServerId = project.remoteServerId ?? project.location.remoteServerId;
  const stopOpeningUrls = interceptWslUrls
    ? watchUrlsInNativeBrowser(shellId, remoteServerId)
    : undefined;
  const completionToken = createCompletionToken();
  const script = appendCompletionSignal(command, project, completionToken);

  let fired = false;
  let stopAuthentication: (() => void) | undefined;
  const fireOnce = (exitCode: number) => {
    if (fired) return;
    fired = true;
    stopAuthentication?.();
    input.onCommandComplete?.(exitCode);
  };

  const stopWatching = watchCommandCompletion(
    shellId,
    completionToken,
    (exitCode) => {
      stopOpeningUrls?.(true);
      fireOnce(exitCode);
      if (exitCode === 0) {
        // Auto-dismiss the overlay shortly after the command exits so the user
        // can read any final success line before it slides away.
        window.setTimeout(() => {
          if (useLoginTerminalStore.getState().active?.shellId === shellId)
            useLoginTerminalStore.getState().close();
        }, 1200);
      } else {
        // Leave the overlay open so the user can read the failure output, but
        // flag the session so the header switches to a failed state.
        useLoginTerminalStore.getState().markFailed(shellId, exitCode);
      }
    },
    project.remoteServerId,
  );

  useLoginTerminalStore.getState().open({
    shellId,
    label: input.label,
    projectLocation: project.location,
    onForceClose: () => {
      stopWatching();
      stopOpeningUrls?.();
      fireOnce(-1);
    },
  });

  void startShellWithCurrentSettings({
    // Auth is global (writes to ~/.<agent>), so run login in the user's home
    // directory rather than the (possibly ephemeral) project worktree.
    shellId,
    projectLocation: project.location,
    startInHome: true,
    ...(project.location.kind === "windows" ? { windowsShellRuntime: "powershell" as const } : {}),
  })
    .then(() => {
      if (fired) {
        void readBridge()
          .closeThread({ threadId: shellId })
          .catch(() => undefined);
        return;
      }
      if (input.status) {
        stopAuthentication = watchTerminalLoginCompletion({
          status: input.status,
          project,
          onAuthenticated: () => {
            if (fired) return;
            stopWatching();
            stopOpeningUrls?.();
            fireOnce(0);
            if (useLoginTerminalStore.getState().active?.shellId === shellId) {
              disposeRoutedShellSession(shellId);
              void readBridge()
                .closeThread({ threadId: shellId })
                .catch(() => undefined);
              useLoginTerminalStore.getState().close();
            }
          },
        });
      }
    })
    .catch((error) => {
      // The shell never started, so the completion watcher would otherwise leak
      // (and leave callers' pending UI stuck). Tear it down and report failure.
      stopWatching();
      fireOnce(-1);
      toast.danger(
        error instanceof Error ? error.message : i18n._(msg`Unable to open ${input.label} login.`),
      );
      useLoginTerminalStore.getState().close();
    });
  writeScriptToShell(shellId, script, project.remoteServerId);
  return true;
}

/**
 * Interactive installs own the terminal overlay. Updates run independently:
 * the initiating control owns their pending state and reports their result.
 */
export function runAgentInstallCommand(input: {
  label: string;
  command: string | ((project: Project) => string);
  env?: Record<string, string>;
  onCommandComplete?: (exitCode: number) => void;
  project?: Project;
  purpose?: "install" | "update";
}): boolean {
  const project = input.project ?? resolveLoginProject();
  if (!project) {
    toast.warning(
      input.purpose === "update"
        ? i18n._(msg`Add a project before updating an agent.`)
        : i18n._(msg`Add a project before installing an agent.`),
    );
    return false;
  }

  // Replace any active overlay session — only one terminal overlay at a time.
  const background = input.purpose === "update";
  const previous = !background && useLoginTerminalStore.getState().active;
  if (previous) {
    previous.onForceClose?.();
    disposeRoutedShellSession(previous.shellId);
    void readBridge()
      .closeThread({ threadId: previous.shellId })
      .catch(() => undefined);
  }

  const shellId = `${input.purpose ?? "install"}:${crypto.randomUUID()}`;
  const command = buildTerminalCommand({
    command: typeof input.command === "function" ? input.command(project) : input.command,
    env: input.env,
    locationKind: project.location.kind,
  });
  const completionToken = createCompletionToken();
  const script = appendCompletionSignal(
    // Most installers are `curl … | sh`. Without pipefail a failed download
    // ends as a successful empty script, and the overlay closes over the error.
    project.location.kind === "windows" ? command : `set -o pipefail; ${command}`,
    project,
    completionToken,
  );
  const remoteServerId = project.location.remoteServerId ?? project.remoteServerId;
  const projectLocation = remoteServerId
    ? { ...project.location, remoteServerId }
    : project.location;
  let started: Promise<void> = Promise.resolve();

  let fired = false;
  const fireOnce = (exitCode: number) => {
    if (fired) return;
    fired = true;
    input.onCommandComplete?.(exitCode);
  };

  const stopWatching = watchCommandCompletion(
    shellId,
    completionToken,
    (exitCode) => {
      fireOnce(exitCode);
      if (background) {
        disposeRoutedShellSession(shellId);
        void started
          .then(() => readBridge().closeThread({ threadId: shellId }))
          .catch(() => undefined);
        return;
      }
      if (exitCode === 0) {
        // Let the user read the final success line before the overlay slides away.
        window.setTimeout(() => {
          if (useLoginTerminalStore.getState().active?.shellId === shellId)
            useLoginTerminalStore.getState().close();
        }, 1200);
      } else {
        useLoginTerminalStore.getState().markFailed(shellId, exitCode);
      }
    },
    remoteServerId,
    { reportMissingCompletion: true },
  );

  if (!background) {
    useLoginTerminalStore.getState().open({
      shellId,
      label: input.label,
      projectLocation,
      purpose: "install",
      onForceClose: () => {
        stopWatching();
        fireOnce(-1);
      },
    });
  }

  writeScriptToShell(shellId, script, remoteServerId);
  started = startShellWithCurrentSettings({
    // Installers shouldn't run inside the (possibly ephemeral) project
    // worktree — launch the shell in the user's home directory instead.
    shellId,
    projectLocation,
    startInHome: true,
    ...(project.location.kind === "windows" ? { windowsShellRuntime: "powershell" as const } : {}),
  });
  void started.catch((error) => {
    stopWatching();
    disposeRoutedShellSession(shellId);
    fireOnce(-1);
    if (background) return;
    if (useLoginTerminalStore.getState().active?.shellId !== shellId) return;
    toast.danger(
      error instanceof Error ? error.message : i18n._(msg`Unable to install ${input.label}.`),
    );
    useLoginTerminalStore.getState().close();
  });
  return true;
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// PowerShell single-quoted literals take backslashes verbatim (so Windows paths
// like C:\Users\... need no escaping) and escape an embedded single quote by
// doubling it.
function quotePowerShellArg(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function validEnvEntries(env: Record<string, string>): Array<[string, string]> {
  return Object.entries(env).filter(([key]) => ENV_KEY_PATTERN.test(key));
}

/**
 * Prefix `command` with the env vars in a shell-correct way for the location.
 *
 * POSIX / WSL shells accept an inline `KEY='value' command` prefix. PowerShell
 * (native Windows) does NOT — it parses `KEY='value'` as a command name and
 * fails with "not recognized as a name of a cmdlet". There we emit `$env:KEY =
 * 'value'` assignment statements separated from the command by `;`, which set
 * the vars in the session the command then inherits.
 */
function buildTerminalCommand(input: {
  command: string;
  env: Record<string, string> | undefined;
  locationKind: ProjectLocation["kind"];
}): string {
  if (!input.env) return input.command;
  const entries = validEnvEntries(input.env);
  if (entries.length === 0) return input.command;
  if (input.locationKind === "windows") {
    const assignments = entries
      .map(([key, value]) => `$env:${key} = ${quotePowerShellArg(value)}`)
      .join("; ");
    return `${assignments}; ${input.command}`;
  }
  const prefix = entries.map(([key, value]) => `${key}=${quotePosixShellArg(value)}`).join(" ");
  return `${prefix} ${input.command}`;
}

function isGeminiLoginCommand(input: { label: string; command: string }): boolean {
  return input.label.trim().toLowerCase() === "gemini" || /^\s*gemini(?:\s|$)/u.test(input.command);
}

function isCompleteLoginUrl(text: string): boolean {
  try {
    const url = new URL(text);
    if (url.pathname.includes("/authorize") && url.searchParams.has("response_type")) {
      return url.searchParams.has("client_id") && url.searchParams.has("redirect_uri");
    }
    // Device-code flow: provider prints a code-entry URL the user opens manually.
    if (url.pathname.includes("/device") && url.searchParams.has("user_code")) return true;
    return true;
  } catch {
    return false;
  }
}

function normalizeLoginUrl(text: string): string {
  try {
    const url = new URL(text);
    if (url.hostname === "accounts.x.ai" && url.pathname === "/oauth2/device") {
      const code = url.searchParams.get("user_code");
      const match = code ? /^([A-Z0-9]{4}-[A-Z0-9]{4})/u.exec(code) : null;
      const normalizedCode = match?.[1];
      if (normalizedCode) {
        url.searchParams.set("user_code", normalizedCode);
        return url.toString();
      }
    }
    if (url.hostname === "auth.openai.com" && /^\/codex\/device\d+$/u.test(url.pathname)) {
      url.pathname = "/codex/device";
      return url.toString();
    }
  } catch {
    return text;
  }
  return text;
}

function isLoopbackUrl(text: string): boolean {
  try {
    const { hostname } = new URL(text);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
}

function watchUrlsInNativeBrowser(
  shellId: string,
  remoteServerId?: string,
): (flushPending?: boolean) => void {
  let buffer = "";
  let done = false;
  let flushTimer = 0;
  let unsubscribe: () => void = () => undefined;
  const opened = new Set<string>();

  const openUrl = (url: string) => {
    if (isLoopbackUrl(url)) return;
    const normalizedUrl = normalizeLoginUrl(url);
    if (opened.has(normalizedUrl) || !isCompleteLoginUrl(normalizedUrl)) return;
    opened.add(normalizedUrl);
    void readBridge()
      .openExternalNative(normalizedUrl)
      .catch(() => undefined);
  };

  const scan = () => {
    const text = buffer.replace(/\s+(?=[/?#&=])/gu, "");
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>`]+/giu)) {
      openUrl(match[0].replace(/[),.;:!?]+$/u, ""));
    }
  };

  const flush = () => {
    flushTimer = 0;
    scan();
  };

  const scheduleFlush = () => {
    if (flushTimer !== 0) window.clearTimeout(flushTimer);
    flushTimer = window.setTimeout(flush, 250);
  };

  const timeout = window.setTimeout(() => {
    if (done) return;
    done = true;
    if (flushTimer !== 0) window.clearTimeout(flushTimer);
    unsubscribe();
  }, 10 * 60_000);

  const consumeOutput = (data: string) => {
    if (done) return;
    buffer = `${buffer}${stripAnsi(data).replace(/\r\n?/gu, "\n")}`.slice(-8192);
    scheduleFlush();
  };

  unsubscribe = remoteServerId
    ? watchRoutedTerminal(
        shellId,
        {
          onOutput: consumeOutput,
          onSnapshot: (snapshot) => consumeOutput(snapshot.data),
          onReset: () => undefined,
          onExited: () => undefined,
        },
        remoteServerId,
      )
    : readBridge().onSupervisorEvent((event) => {
        if (done || event.type !== "thread-output" || event.threadId !== shellId) return;
        consumeOutput(event.data);
      });

  return (flushPending = false) => {
    if (done) return;
    if (flushPending) {
      flush();
    }
    done = true;
    window.clearTimeout(timeout);
    if (flushTimer !== 0) window.clearTimeout(flushTimer);
    unsubscribe();
  };
}

function createCompletionToken(): string {
  return `lc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function completionMarker(token: string): string {
  return `\u001B]777;poracode-login-complete=${token}:`;
}

function appendCompletionSignal(command: string, project: Project, token: string): string {
  if (project.location.kind === "windows") {
    return `${command}; $lcExit = if ($LASTEXITCODE -ne $null) { $LASTEXITCODE } else { 0 }; Write-Host "$([char]27)]777;poracode-login-complete=${token}:$lcExit$([char]7)" -NoNewline`;
  }
  const bashCommand = `${command}; __lc_exit=$?; printf '\\033]777;poracode-login-complete=${token}:%s\\007' "$__lc_exit"`;
  return `command bash -lc ${quotePosixShellArg(bashCommand)}`;
}

function watchCommandCompletion(
  shellId: string,
  token: string,
  onCommandComplete: (exitCode: number) => void,
  remoteServerId?: string,
  options: { reportMissingCompletion?: boolean } = {},
): () => void {
  const parser = new CommandCompletionParser(completionMarker(token));
  let done = false;
  let unsubscribe: () => void = () => undefined;
  const finish = (exitCode?: number) => {
    if (done) return;
    done = true;
    window.clearTimeout(timeout);
    unsubscribe();
    if (exitCode !== undefined || options.reportMissingCompletion) {
      onCommandComplete(exitCode ?? -1);
    }
  };
  const timeout = window.setTimeout(() => finish(), 10 * 60_000);
  const consume = (output: string, replace = false) => {
    if (done) return;
    const exitCode = replace ? parser.replace(output) : parser.push(output);
    if (exitCode === null) return;
    finish(exitCode);
  };
  unsubscribe = watchRoutedTerminal(
    shellId,
    {
      onOutput: (output) => consume(output),
      onSnapshot: (snapshot) => consume(snapshot.data, true),
      onReset: () => parser.reset(),
      onExited: () => finish(),
    },
    remoteServerId,
  );
  if (done) unsubscribe();
  return () => {
    if (done) return;
    done = true;
    window.clearTimeout(timeout);
    unsubscribe();
  };
}
