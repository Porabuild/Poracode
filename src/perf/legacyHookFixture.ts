// Historical commands used only for compatibility tests and the P1 benchmark.
export const FORWARD_RUNTIME_FILE = "poracode-hook-runtime.mjs";

function getNativeHookPowerShellWrapperFilename(): string {
  return "poracode-hook.ps1";
}

/**
 * Render the wrapper script body. Two shapes:
 *
 *   - When `nodePath` is provided, the wrapper invokes that bare Node
 *     binary directly — fastest path (~30–50 ms cold) and what we always
 *     prefer.
 *   - Otherwise it falls back to running poracode's bundled Electron
 *     binary with `ELECTRON_RUN_AS_NODE=1`, which still produces a
 *     working Node runtime but pays a ~150 ms startup tax per spawn.
 *
 * `electronPath` is baked in absolute (typically `process.execPath`) so
 * the wrapper doesn't depend on PATH or env-var inheritance. `forward.mjs`
 * is resolved relative to the wrapper at runtime — keeps the wrapper
 * portable if the staging dir is relocated.
 */
export interface RenderNativeHookWrapperOptions {
  /** poracode's bundled Electron binary, used as the fallback runtime. */
  electronPath: string;
  /** Absolute path to a usable native Node binary (preferred runtime). */
  nodePath?: string;
}

function quotePowerShellSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function renderNativeHookPowerShellWrapper(opts: RenderNativeHookWrapperOptions): string {
  const useElectron = !opts.nodePath;
  const bin = opts.nodePath ?? opts.electronPath;
  return [
    "$ErrorActionPreference = 'Stop'",
    ...(useElectron ? ["$env:ELECTRON_RUN_AS_NODE = '1'"] : []),
    `$forward = Join-Path $PSScriptRoot 'forward.mjs'`,
    `& ${quotePowerShellSingleQuoted(bin)} $forward @args`,
    "exit $LASTEXITCODE",
    "",
  ].join("\r\n");
}

export function renderNativeHookWrapper(opts: RenderNativeHookWrapperOptions): string {
  const useElectron = !opts.nodePath;
  const bin = opts.nodePath ?? opts.electronPath;
  if (process.platform === "win32") {
    const safe = bin.replaceAll('"', '""');
    const ps1 = getNativeHookPowerShellWrapperFilename();
    const lines = [
      "@echo off",
      "setlocal",
      "where pwsh.exe >nul 2>nul",
      "if not errorlevel 1 (",
      `  pwsh.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0${ps1}" %*`,
      "  exit /b %errorlevel%",
      ")",
      "where powershell.exe >nul 2>nul",
      "if not errorlevel 1 (",
      `  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0${ps1}" %*`,
      "  exit /b %errorlevel%",
      ")",
    ];
    if (useElectron) lines.push("set ELECTRON_RUN_AS_NODE=1");
    lines.push(`"${safe}" "%~dp0forward.mjs" %*`, "");
    return lines.join("\r\n");
  }
  const safe = bin.replaceAll("'", "'\\''");
  const envPrefix = useElectron ? "env ELECTRON_RUN_AS_NODE=1 " : "";
  return [
    "#!/bin/sh",
    'dir=$(dirname "$0")',
    `exec ${envPrefix}'${safe}' "$dir/forward.mjs" "$@"`,
    "",
  ].join("\n");
}
