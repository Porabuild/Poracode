import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import type { AvailableWindowsShell, SharedSettings, WindowsShellKind } from "@/shared/settings";
import { WINDOWS_SHELL_AUTO } from "@/shared/settings";
import { getWindowsSystemCommand } from "./agents/base/shellBasics";

export interface WindowsShellPreference {
  shell: string;
  kind: WindowsShellKind;
  args: string[];
}

export interface DetectedPowerShell {
  path: string;
  kind: "pwsh" | "powershell";
  version?: string;
}

export type ResolveWindowsExecutable = (name: string) => string | undefined;
type ResolveConfiguredPowerShell = () => DetectedPowerShell | undefined;

let resolveConfiguredPowerShell: ResolveConfiguredPowerShell | undefined;

/**
 * The supervisor is a singleton process, so agent command builders can consult
 * the same persisted internal-shell selection without threading it through
 * every provider adapter. The disposer prevents test/runtime instances from
 * leaving a stale resolver behind.
 */
export function setWindowsPowerShellPreferenceResolver(
  resolver: ResolveConfiguredPowerShell,
): () => void {
  resolveConfiguredPowerShell = resolver;
  return () => {
    if (resolveConfiguredPowerShell === resolver) resolveConfiguredPowerShell = undefined;
  };
}

/** Store/MSIX App Execution Alias, deprioritized when a real package image is discoverable. */
export function isWindowsAppExecutionAlias(path: string): boolean {
  return /\\appdata\\local\\microsoft\\windowsapps\\[^\\]+$/i.test(path.replaceAll("/", "\\"));
}

function uniqueExistingPaths(
  paths: readonly (string | undefined)[],
  pathExists: (path: string) => boolean,
): string[] {
  const seen = new Set<string>();
  const existing: string[] = [];
  for (const path of paths) {
    if (!path || !pathExists(path)) continue;
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    existing.push(path);
  }
  return existing;
}

function windowsProgramFilesDirs(): string[] {
  return uniqueExistingPaths(
    [process.env.ProgramW6432, process.env.ProgramFiles, process.env["ProgramFiles(x86)"]],
    (path) => path.length > 0,
  );
}

/** MSI, winget, Scoop, Chocolatey, and user-scope WinGet package layouts. */
export function windowsPwshWellKnownPaths(): string[] {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA;
  const chocolatey = process.env.ChocolateyInstall ?? "C:\\ProgramData\\chocolatey";
  const paths = windowsProgramFilesDirs().flatMap((programFiles) => [
    win32.join(programFiles, "PowerShell", "7", "pwsh.exe"),
    win32.join(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
  ]);
  paths.push(
    win32.join(home, "scoop", "apps", "pwsh", "current", "pwsh.exe"),
    win32.join(chocolatey, "bin", "pwsh.exe"),
  );
  if (localAppData) {
    paths.push(
      win32.join(localAppData, "Microsoft", "WinGet", "Links", "pwsh.exe"),
      win32.join(localAppData, "Microsoft", "powershell", "pwsh.exe"),
    );
  }
  return paths;
}

function listPwshInChildFolders(root: string, pathExists: (path: string) => boolean): string[] {
  try {
    const found: string[] = [];
    for (const name of readdirSync(root)) {
      if (name.toLowerCase() === "current") continue;
      const candidate = win32.join(root, name, "pwsh.exe");
      if (pathExists(candidate)) found.push(candidate);
    }
    return found;
  } catch {
    return [];
  }
}

function listPwshUnderPackageRoot(root: string, pathExists: (path: string) => boolean): string[] {
  try {
    const found: string[] = [];
    for (const name of readdirSync(root)) {
      if (!/^Microsoft\.PowerShell/i.test(name)) continue;
      const packageDir = win32.join(root, name);
      const direct = win32.join(packageDir, "pwsh.exe");
      if (pathExists(direct)) {
        found.push(direct);
        continue;
      }
      try {
        for (const child of readdirSync(packageDir)) {
          const nested = win32.join(packageDir, child, "pwsh.exe");
          if (pathExists(nested)) found.push(nested);
        }
      } catch {
        // Nested version folders are optional (WinGet package roots).
      }
    }
    return found;
  } catch {
    return [];
  }
}

/**
 * Installed MSIX images are supplied by the Rust shell catalog. This helper
 * remains filesystem-only so synchronous launch resolution never starts a
 * PowerShell process.
 */
export function findInstalledWindowsPwsh(
  pathExists: (path: string) => boolean = existsSync,
): string[] {
  const localAppData = process.env.LOCALAPPDATA;
  const scoopRoot = win32.join(homedir(), "scoop", "apps", "pwsh");
  const msixFromFs = [
    ...(localAppData
      ? listPwshUnderPackageRoot(
          win32.join(localAppData, "Microsoft", "WinGet", "Packages"),
          pathExists,
        )
      : []),
    ...windowsProgramFilesDirs().flatMap((programFiles) =>
      listPwshUnderPackageRoot(win32.join(programFiles, "WindowsApps"), pathExists),
    ),
  ];
  return uniqueExistingPaths(
    [
      ...windowsProgramFilesDirs().flatMap((programFiles) =>
        listPwshInChildFolders(win32.join(programFiles, "PowerShell"), pathExists),
      ),
      ...windowsPwshWellKnownPaths().filter(pathExists),
      ...listPwshInChildFolders(scoopRoot, pathExists),
      ...msixFromFs,
    ],
    pathExists,
  );
}

function canonicalizeWindowsPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function inferPwshVersion(path: string): string | undefined {
  const normalized = path.replaceAll("/", "\\");
  const msix = /Microsoft\.PowerShell(?:Preview)?_(\d+(?:\.\d+){1,3})/i.exec(normalized)?.[1];
  if (msix) {
    return /^\d+\.\d+\.\d+\.0$/u.test(msix) ? msix.slice(0, -2) : msix;
  }
  const folder = /\\(?:PowerShell|pwsh)\\([^\\]+)\\pwsh\.exe$/i.exec(normalized)?.[1];
  if (folder && folder.toLowerCase() !== "current") return folder;
  return undefined;
}

function collectLaunchablePwsh(
  resolved: string | undefined,
  installed: readonly string[],
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (path: string | undefined, allowAlias = false) => {
    if (!path || (!allowAlias && isWindowsAppExecutionAlias(path))) return;
    const key = canonicalizeWindowsPath(path).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(path);
  };
  add(resolved);
  for (const path of installed) add(path);
  if (ordered.length === 0) add(resolved, true);
  return ordered;
}

export function inferWindowsShellKind(path: string): WindowsShellKind {
  const name = win32.basename(path).toLowerCase();
  if (name === "pwsh" || name === "pwsh.exe") return "pwsh";
  if (name === "powershell" || name === "powershell.exe") return "powershell";
  return "cmd";
}

export function detectPowerShell(
  resolveExecutable: ResolveWindowsExecutable,
): DetectedPowerShell | undefined {
  if (process.platform !== "win32") return undefined;
  const configured = resolveConfiguredPowerShell?.();
  if (configured) return configured;
  const pwsh = resolveExecutable("pwsh.exe") ?? resolveExecutable("pwsh");
  if (pwsh) {
    const version = inferPwshVersion(pwsh);
    return { path: pwsh, kind: "pwsh", ...(version ? { version } : {}) };
  }
  const powershell = resolveExecutable("powershell.exe") ?? resolveExecutable("powershell");
  return powershell ? { path: powershell, kind: "powershell" } : undefined;
}

/** Resolve a launch host without enumerating the full Settings catalog. */
export function createWindowsPowerShellLaunchResolver(
  resolveExecutable: ResolveWindowsExecutable,
  pathExists: (path: string) => boolean = existsSync,
  nativeShells: () => readonly AvailableWindowsShell[] = () => [],
): (configuredPath: string) => DetectedPowerShell | undefined {
  let automatic: DetectedPowerShell | undefined;
  return (configuredPath) => {
    if (process.platform !== "win32") return undefined;
    const configuredKind = inferWindowsShellKind(configuredPath);
    if (
      configuredPath !== WINDOWS_SHELL_AUTO &&
      configuredKind !== "cmd" &&
      pathExists(configuredPath)
    ) {
      return { path: configuredPath, kind: configuredKind };
    }
    if (automatic && pathExists(automatic.path)) return automatic;

    const catalogPaths = nativeShells()
      .filter((shell) => shell.kind === "pwsh")
      .map((shell) => shell.path);
    const pathCandidates = (process.env.Path ?? process.env.PATH ?? "")
      .split(";")
      .map((directory) => directory.trim().replace(/^"(.*)"$/u, "$1"))
      .filter((directory) => win32.isAbsolute(directory))
      // Match resolveExecutablePath's last non-alias PATH match.
      .reverse()
      .map((directory) => win32.join(directory, "pwsh.exe"));
    let pwsh = [...pathCandidates, ...windowsPwshWellKnownPaths()].find(
      (path) => !isWindowsAppExecutionAlias(path) && pathExists(path),
    );
    if (!pwsh) {
      const resolved = resolveExecutable("pwsh.exe") ?? resolveExecutable("pwsh");
      const nativeAlias = catalogPaths.find(
        (path) => isWindowsAppExecutionAlias(path) && pathExists(path),
      );
      pwsh =
        resolved && !isWindowsAppExecutionAlias(resolved) && pathExists(resolved)
          ? resolved
          : (collectLaunchablePwsh(resolved, [
              ...catalogPaths,
              ...findInstalledWindowsPwsh(pathExists),
            ])[0] ?? nativeAlias);
    }
    const legacy = getWindowsSystemCommand("WindowsPowerShell\\v1.0\\powershell.exe");
    automatic = pwsh
      ? { path: pwsh, kind: "pwsh" }
      : pathExists(legacy)
        ? { path: legacy, kind: "powershell" }
        : undefined;
    return automatic;
  };
}

/** Parse a compact argument field into argv without invoking a shell. */
export function parseWindowsShellArguments(value: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let tokenStarted = false;

  const push = () => {
    if (tokenStarted) args.push(current);
    current = "";
    tokenStarted = false;
  };

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote === '"' && character === "\\") {
      const escaped = value[index + 1];
      if (escaped === '"' || escaped === "\\") {
        current += escaped;
        index += 1;
      } else {
        current += "\\";
      }
      tokenStarted = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
      tokenStarted = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      tokenStarted = true;
      continue;
    }
    if (/\s/u.test(character)) {
      push();
      continue;
    }
    current += character;
    tokenStarted = true;
  }
  push();
  return args;
}

function preferredWindowsShellArgs(kind: WindowsShellKind, argumentsText: string): string[] {
  return [...(kind === "cmd" ? [] : ["-NoLogo"]), ...parseWindowsShellArguments(argumentsText)];
}

export function selectWindowsShell(
  settings: Pick<SharedSettings, "windowsShellPath" | "windowsShellArguments">,
  availableShells: readonly AvailableWindowsShell[],
): WindowsShellPreference {
  const explicitOverride = settings.windowsShellPath !== WINDOWS_SHELL_AUTO;
  const selected = explicitOverride
    ? availableShells.find(
        (shell) => shell.path.toLowerCase() === settings.windowsShellPath.toLowerCase(),
      )
    : undefined;
  const staleOverride = explicitOverride && !selected;
  const shell = selected ?? availableShells[0];
  const argumentsText = staleOverride ? "" : settings.windowsShellArguments;
  if (!shell) {
    return {
      shell: getWindowsSystemCommand("cmd.exe"),
      kind: "cmd",
      args: preferredWindowsShellArgs("cmd", argumentsText),
    };
  }

  return {
    shell: shell.path,
    kind: shell.kind,
    args: preferredWindowsShellArgs(shell.kind, argumentsText),
  };
}
