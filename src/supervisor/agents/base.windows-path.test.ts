import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const hostdBinaryMock = vi.hoisted(() => vi.fn<() => string | undefined>());
const runNativeCommandMock = vi.hoisted(() =>
  vi.fn<typeof import("@/shared/native/runNativeCommand").runNativeCommand>(),
);
const runNativeCommandSyncMock = vi.hoisted(() =>
  vi.fn<typeof import("@/shared/native/runNativeCommandSync").runNativeCommandSync>(),
);

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawnSync: spawnSyncMock,
  };
});

vi.mock("@/shared/native/runNativeCommand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/runNativeCommand")>()),
  runNativeCommand: runNativeCommandMock,
}));
vi.mock("@/shared/native/runNativeCommandSync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/runNativeCommandSync")>()),
  runNativeCommandSync: runNativeCommandSyncMock,
}));
vi.mock("@/shared/native/hostdBinary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/hostdBinary")>()),
  tryResolveHostdBinary: hostdBinaryMock,
}));

import {
  buildAgentCommand,
  clearExecutablePathCache,
  extractWindowsCmdShimScript,
  getRefreshedWindowsPath,
  invalidateExecutablePathCache,
  resolveExecutablePath,
  resolveExecutablePathAsync,
} from "./base";

const USER_REGISTRY_PATH = "%USERPROFILE%\\.local\\bin;C:\\Users\\demo\\scoop\\shims";
const MACHINE_REGISTRY_PATH = "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd";
const REGISTRY_PATH_RESPONSE = JSON.stringify({
  userPath: USER_REGISTRY_PATH,
  machinePath: MACHINE_REGISTRY_PATH,
});

describe.skipIf(process.platform !== "win32")("Windows executable path fallback", () => {
  const originalPlatform = process.platform;
  const originalPath = process.env.Path;
  const originalPATH = process.env.PATH;
  const originalSystemRoot = process.env.SystemRoot;
  const originalUserProfile = process.env.USERPROFILE;
  let tempDirs: string[] = [];

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    clearExecutablePathCache();
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ error: new Error("not found"), status: null, stdout: "" });
    hostdBinaryMock.mockReset().mockReturnValue("C:\\Program Files\\Poracode\\poracode-hostd.exe");
    runNativeCommandMock.mockReset();
    runNativeCommandSyncMock.mockReset().mockImplementation((command, args, options) => {
      const result = spawnSyncMock(command, args, options) as {
        status?: number | null;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        error?: Error;
      };
      return {
        status: result.status ?? null,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
        ...(result.error ? { error: result.error } : {}),
      };
    });
    tempDirs = [];
    process.env.SystemRoot = "C:\\Windows";
    process.env.USERPROFILE = "C:\\Users\\demo";
    process.env.Path = "C:\\Windows\\System32";
    delete process.env.PATH;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    if (originalPath === undefined) {
      delete process.env.Path;
    } else {
      process.env.Path = originalPath;
    }
    if (originalPATH === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPATH;
    }
    if (originalSystemRoot === undefined) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = originalSystemRoot;
    }
    if (originalUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = originalUserProfile;
    }
    vi.restoreAllMocks();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    "C:\\Tools\\agent.exe",
    "C:\\Tools With Spaces\\agent.COM",
    "\\\\host\\tools\\agent.exe",
  ])("does not search PATH for an absolute executable: %s", (command) => {
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" });
    const args = ["--input", "literal & $value"];

    const spec = buildAgentCommand({ kind: "windows", path: "C:\\repo" }, command, args);

    expect(spec.command).toBe(command);
    expect(spec.args).toEqual(args);
    expect(spawnSyncMock.mock.calls.some(([binary]) => String(binary).endsWith("where.exe"))).toBe(
      false,
    );
  });

  it("falls back to the registry-backed Windows Path when ambient lookup misses", () => {
    spawnSyncMock
      .mockReturnValueOnce({ error: undefined, status: 1, stdout: "", stderr: "" })
      .mockReturnValueOnce({
        error: undefined,
        status: 0,
        stdout: REGISTRY_PATH_RESPONSE,
        stderr: "",
      })
      .mockReturnValueOnce({
        error: undefined,
        status: 0,
        stdout: "C:\\Users\\demo\\.local\\bin\\opencode.exe\r\n",
        stderr: "",
      });

    expect(resolveExecutablePath("opencode")).toBe("C:\\Users\\demo\\.local\\bin\\opencode.exe");

    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      2,
      "C:\\Program Files\\Poracode\\poracode-hostd.exe",
      ["--windows-registry-path-stdio"],
      expect.objectContaining({ timeout: 5_000, maxBuffer: 64 * 1024, shell: false }),
    );

    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      3,
      "C:\\Windows\\System32\\where.exe",
      ["opencode"],
      expect.objectContaining({
        env: expect.objectContaining({
          Path: expect.stringContaining("C:\\Users\\demo\\.local\\bin"),
          PATH: expect.stringContaining("C:\\Users\\demo\\.local\\bin"),
        }),
      }),
    );
    expect(spawnSyncMock.mock.calls.some(([binary]) => String(binary).endsWith("reg.exe"))).toBe(
      false,
    );
  });

  it("prefers npm .cmd shims over extensionless POSIX shims", () => {
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [
        "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini",
        "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini.cmd",
      ].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("gemini")).toBe(
      "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini.cmd",
    );
  });

  it("does not repeat a failed lookup when the registry adds no PATH entries", () => {
    process.env.Path = "C:\\Windows\\System32";
    spawnSyncMock.mockReturnValueOnce({ status: 1, stdout: "" }).mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({
        userPath: "C:\\Windows\\System32",
        machinePath: "C:\\Windows\\System32",
      }),
    });

    expect(resolveExecutablePath("missing-agent")).toBeUndefined();
    expect(
      spawnSyncMock.mock.calls.filter(([command]) => String(command).endsWith("where.exe")),
    ).toHaveLength(1);
  });

  it("resolves npm .cmd shims to their package exe target when present", () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-claude-shim-"));
    tempDirs.push(root);
    const cmdPath = join(root, "claude.cmd");
    const exePath = join(root, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    mkdirSync(join(root, "node_modules", "@anthropic-ai", "claude-code", "bin"), {
      recursive: true,
    });
    writeFileSync(
      cmdPath,
      '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\n',
    );
    writeFileSync(exePath, "");
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(root, "claude"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("claude")).toBe(exePath);
  });

  it("resolves pnpm .cmd shims wrapping a native .exe (e.g. claude.cmd -> claude.exe)", () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-pnpm-claude-shim-"));
    tempDirs.push(root);
    const binDir = join(root, "bin");
    const cmdPath = join(binDir, "claude.cmd");
    const exePath = join(
      root,
      "global",
      "v11",
      "a629ed560f8a9823615acc093e3df41c7eada60ae1154f0ad09c3368e4ae3d0e",
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "bin",
      "claude.exe",
    );
    mkdirSync(join(exePath, ".."), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cmdPath,
      [
        "@SETLOCAL",
        '@"%~dp0\\..\\global\\v11\\a629ed560f8a9823615acc093e3df41c7eada60ae1154f0ad09c3368e4ae3d0e\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"  %*',
        "",
      ].join("\r\n"),
    );
    writeFileSync(exePath, "");
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(binDir, "claude"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("claude")).toBe(exePath);
  });

  it("resolves Scoop .exe shims to their executable target", () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-scoop-shim-"));
    tempDirs.push(root);
    const shimDir = join(root, "scoop", "shims");
    const target = join(root, "scoop", "apps", "opencode", "current", "opencode.exe");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(join(shimDir, "opencode.exe"), "");
    writeFileSync(join(shimDir, "opencode.shim"), `path = "${target}"\n`);
    writeFileSync(target, "");
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: `${join(shimDir, "opencode.exe")}\r\n`,
      stderr: "",
    });

    expect(resolveExecutablePath("opencode")).toBe(target);
  });

  it("keeps Scoop shims that supply fixed arguments", () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-scoop-args-shim-"));
    tempDirs.push(root);
    const shim = join(root, "tool.exe");
    const target = join(root, "target.exe");
    writeFileSync(shim, "");
    writeFileSync(join(root, "tool.shim"), `path = "${target}"\nargs = "--fixed"\n`);
    writeFileSync(target, "");
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: `${shim}\r\n`,
      stderr: "",
    });

    expect(resolveExecutablePath("tool")).toBe(shim);
  });

  it("keeps the .cmd path for npm node-shim wrappers (e.g. command-code.cmd → node index.mjs)", () => {
    // Regression: a previous version of resolveWindowsCmdExeTarget greedily
    // matched `"%dp0%\node.exe"` in npm's standard Node-script shim and
    // returned node.exe directly. That stripped the script entry, so
    // buildAgentCommand spawned `node.exe --model ... --enable ...` and Node
    // rejected the agent's flags with "bad option: --model". The .cmd must
    // remain so resolveWindowsNodeCmdShim can extract the script entry later.
    const root = mkdtempSync(join(tmpdir(), "poracode-command-code-shim-"));
    tempDirs.push(root);
    const cmdPath = join(root, "command-code.cmd");
    const nodeExePath = join(root, "node.exe");
    const jsPath = join(root, "node_modules", "command-code", "dist", "index.mjs");
    mkdirSync(join(root, "node_modules", "command-code", "dist"), { recursive: true });
    writeFileSync(nodeExePath, "");
    writeFileSync(jsPath, "");
    writeFileSync(
      cmdPath,
      [
        "@ECHO off",
        "SETLOCAL",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%dp0%\\node.exe"  "%dp0%\\node_modules\\command-code\\dist\\index.mjs" %*',
        "",
      ].join("\r\n"),
    );
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(root, "command-code"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("command-code")).toBe(cmdPath);
  });

  it("keeps the .cmd path for npm shims with an extensionless bin script (e.g. grok.cmd)", () => {
    // Regression: @xai-official/grok's npm bin entry has no .js extension
    // (`"%_prog%"  "%dp0%\node_modules\@xai-official\grok\bin\grok" %*`), so
    // the .js-only shim guard missed it and the exe substitution matched the
    // shim's `IF EXIST "%dp0%\node.exe"` line — resolving `grok` to node.exe.
    // Detection then read node's version and the ACP probe spawned
    // `node.exe agent stdio`, breaking version, models, and account info.
    const root = mkdtempSync(join(tmpdir(), "poracode-grok-shim-"));
    tempDirs.push(root);
    const cmdPath = join(root, "grok.cmd");
    const nodeExePath = join(root, "node.exe");
    writeFileSync(nodeExePath, "");
    writeFileSync(
      cmdPath,
      [
        "@ECHO off",
        "SETLOCAL",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@xai-official\\grok\\bin\\grok" %*',
        "",
      ].join("\r\n"),
    );
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(root, "grok"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("grok")).toBe(cmdPath);
  });

  it("keeps the .cmd path for npm 11.19 variable-indirection shims (e.g. npx.cmd)", () => {
    // Regression: npm 11.19 routes npx.cmd through variables
    // (`SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js"` then
    // `"%NODE_EXE%" "%NPX_CLI_JS%" %*`). The shim guard missed it and the
    // exe substitution matched the shim's `SET "NODE_EXE=%~dp0\node.exe"`
    // line — resolving `npx` to node.exe and dropping the CLI script, so the
    // probe spawned `node.exe -y codex-acp@1.0.0 --help`.
    const root = mkdtempSync(join(tmpdir(), "poracode-npm11-npx-shim-"));
    tempDirs.push(root);
    const cmdPath = join(root, "npx.cmd");
    const nodeExePath = join(root, "node.exe");
    const jsPath = join(root, "node_modules", "npm", "bin", "px-cli.js");
    mkdirSync(join(jsPath, ".."), { recursive: true });
    writeFileSync(nodeExePath, "");
    writeFileSync(jsPath, "");
    writeFileSync(
      cmdPath,
      [
        ":: Created by npm, please don't edit manually.",
        "@ECHO OFF",
        "",
        "SETLOCAL",
        "",
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'IF NOT EXIST "%NODE_EXE%" (',
        '  SET "NODE_EXE=node"',
        ")",
        "",
        'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\px-cli.js"',
        'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
        '  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\px-cli.js"',
        ")",
        'IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (',
        '  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"',
        ")",
        "",
        '"%NODE_EXE%" "%NPX_CLI_JS%" %*',
        "",
      ].join("\r\n"),
    );
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(root, "npx"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("npx")).toBe(cmdPath);
  });

  it("keeps the .cmd path for pnpm node-shim wrappers (e.g. command-code.cmd -> node index.mjs)", () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-pnpm-command-code-shim-"));
    tempDirs.push(root);
    const binDir = join(root, "bin");
    const cmdPath = join(binDir, "command-code.cmd");
    const nodeExePath = join(binDir, "node.exe");
    const jsPath = join(
      root,
      "global",
      "v11",
      "hash",
      "node_modules",
      "command-code",
      "dist",
      "index.mjs",
    );
    mkdirSync(join(jsPath, ".."), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(nodeExePath, "");
    writeFileSync(jsPath, "");
    writeFileSync(
      cmdPath,
      [
        "@SETLOCAL",
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\..\\global\\v11\\hash\\node_modules\\command-code\\dist\\index.mjs" %*',
        ") ELSE (",
        '  node  "%~dp0\\..\\global\\v11\\hash\\node_modules\\command-code\\dist\\index.mjs" %*',
        ")",
        "",
      ].join("\r\n"),
    );
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(binDir, "command-code"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("command-code")).toBe(cmdPath);
  });

  it("keeps the .cmd path for pnpm shims with an extensionless bin script (e.g. grok.cmd)", () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-pnpm-grok-shim-"));
    tempDirs.push(root);
    const binDir = join(root, "bin");
    const cmdPath = join(binDir, "grok.cmd");
    const nodeExePath = join(binDir, "node.exe");
    const scriptPath = join(
      root,
      "global",
      "v11",
      "hash",
      "node_modules",
      "@xai-official",
      "grok",
      "bin",
      "grok",
    );
    mkdirSync(join(scriptPath, ".."), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(nodeExePath, "");
    writeFileSync(scriptPath, "");
    writeFileSync(
      cmdPath,
      [
        "@SETLOCAL",
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\..\\global\\v11\\hash\\node_modules\\@xai-official\\grok\\bin\\grok" %*',
        ") ELSE (",
        '  node  "%~dp0\\..\\global\\v11\\hash\\node_modules\\@xai-official\\grok\\bin\\grok" %*',
        ")",
        "",
      ].join("\r\n"),
    );
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: [join(binDir, "grok"), cmdPath].join("\r\n"),
      stderr: "",
    });

    expect(resolveExecutablePath("grok")).toBe(cmdPath);
  });

  it("applies the same fallback to async resolution", async () => {
    runNativeCommandMock.mockRejectedValueOnce(new Error("not found")).mockResolvedValueOnce({
      stdout: "C:\\Users\\demo\\scoop\\shims\\opencode.exe\r\n",
      stderr: "",
    });
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: REGISTRY_PATH_RESPONSE,
      stderr: "",
    });

    await expect(resolveExecutablePathAsync("opencode")).resolves.toBe(
      "C:\\Users\\demo\\scoop\\shims\\opencode.exe",
    );

    expect(runNativeCommandMock).toHaveBeenLastCalledWith(
      "C:\\Windows\\System32\\where.exe",
      ["opencode"],
      expect.objectContaining({
        env: expect.objectContaining({
          Path: expect.stringContaining("C:\\Users\\demo\\scoop\\shims"),
          PATH: expect.stringContaining("C:\\Users\\demo\\scoop\\shims"),
        }),
        timeout: 5_000,
      }),
    );
  });

  it("prefers npm .cmd shims during async resolution", async () => {
    runNativeCommandMock.mockResolvedValueOnce({
      stdout: [
        "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini",
        "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini.cmd",
      ].join("\r\n"),
      stderr: "",
    });

    await expect(resolveExecutablePathAsync("gemini")).resolves.toBe(
      "C:\\Users\\demo\\AppData\\Roaming\\npm\\gemini.cmd",
    );
  });

  it("getRefreshedWindowsPath merges registry PATH beyond the live process Path", () => {
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: REGISTRY_PATH_RESPONSE,
      stderr: "",
    });

    const refreshed = getRefreshedWindowsPath();
    expect(refreshed).toContain("C:\\Windows\\System32");
    expect(refreshed).toContain("C:\\Users\\demo\\.local\\bin");
    expect(refreshed).toContain("C:\\Program Files\\Git\\cmd");
  });

  it("getRefreshedWindowsPath returns undefined when the registry adds nothing new", () => {
    // A live process always has a PATH; assert against it (the case-insensitive
    // delete in beforeEach drops it, so set it explicitly here).
    process.env.Path = "C:\\Windows\\System32";
    const onlySystem32 = JSON.stringify({
      userPath: "C:\\Windows\\System32",
      machinePath: "C:\\Windows\\System32",
    });
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: onlySystem32,
      stderr: "",
    });

    expect(getRefreshedWindowsPath()).toBeUndefined();
  });

  it("re-reads the registry PATH after invalidateExecutablePathCache (post-install)", () => {
    process.env.Path = "C:\\Windows\\System32";
    // Before install: the registry PATH matches the process PATH, so a spawned
    // shell would only see System32 — the just-installed CLI is absent.
    const beforeInstall = JSON.stringify({
      userPath: "C:\\Windows\\System32",
      machinePath: "C:\\Windows\\System32",
    });
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: beforeInstall,
      stderr: "",
    });
    expect(getRefreshedWindowsPath()).toBeUndefined();

    // The installer added a new dir to the user registry PATH; the post-install
    // refresh invalidates the cache, so the next read picks it up immediately.
    invalidateExecutablePathCache();
    spawnSyncMock.mockReturnValueOnce({
      error: undefined,
      status: 0,
      stdout: REGISTRY_PATH_RESPONSE,
      stderr: "",
    });
    expect(getRefreshedWindowsPath()).toContain("C:\\Users\\demo\\.local\\bin");
  });
});

describe("extractWindowsCmdShimScript", () => {
  it("extracts .js/.mjs script entries", () => {
    const body = '"%dp0%\\node.exe"  "%dp0%\\node_modules\\command-code\\dist\\index.mjs" %*';
    expect(extractWindowsCmdShimScript(body)).toBe("node_modules\\command-code\\dist\\index.mjs");
  });

  it("extracts extensionless %_prog% bin scripts", () => {
    const body = '"%_prog%"  "%dp0%\\node_modules\\@xai-official\\grok\\bin\\grok" %*';
    expect(extractWindowsCmdShimScript(body)).toBe("node_modules\\@xai-official\\grok\\bin\\grok");
  });

  it("returns undefined for exe-wrapping shims", () => {
    const body = '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*';
    expect(extractWindowsCmdShimScript(body)).toBeUndefined();
  });

  it("extracts pnpm .js/.mjs script entries with %~dp0 and node.exe", () => {
    const body =
      '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\global\\v11\\hash\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)';
    expect(extractWindowsCmdShimScript(body)).toBe(
      "..\\global\\v11\\hash\\node_modules\\@openai\\codex\\bin\\codex.js",
    );
  });

  it("extracts pnpm extensionless bin scripts with direct node invocation", () => {
    const body =
      '@SETLOCAL\r\nnode  "%~dp0\\..\\global\\v11\\hash\\node_modules\\@xai-official\\grok\\bin\\grok" %*';
    expect(extractWindowsCmdShimScript(body)).toBe(
      "..\\global\\v11\\hash\\node_modules\\@xai-official\\grok\\bin\\grok",
    );
  });

  it('returns undefined for pnpm exe-wrapping shims with @"%~dp0\\..."', () => {
    const body =
      '@SETLOCAL\r\n@"%~dp0\\..\\global\\v11\\hash\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"  %*';
    expect(extractWindowsCmdShimScript(body)).toBeUndefined();
  });

  it("extracts npm 11.19 npx.cmd via variable indirection", () => {
    const body = [
      ":: Created by npm, please don't edit manually.",
      "@ECHO OFF",
      "",
      "SETLOCAL",
      "",
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'IF NOT EXIST "%NODE_EXE%" (',
      '  SET "NODE_EXE=node"',
      ")",
      "",
      'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
      'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\px-cli.js"',
      'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
      '  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\px-cli.js"',
      ")",
      'IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (',
      '  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"',
      ")",
      "",
      '"%NODE_EXE%" "%NPX_CLI_JS%" %*',
    ].join("\r\n");
    expect(extractWindowsCmdShimScript(body)).toBe("node_modules\\npm\\bin\\px-cli.js");
  });

  it("extracts npm 11.19 npm.cmd via variable indirection", () => {
    const body = [
      "@ECHO OFF",
      "SETLOCAL",
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'IF NOT EXIST "%NODE_EXE%" (',
      '  SET "NODE_EXE=node"',
      ")",
      'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
      'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
      'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
      '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
      ")",
      'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
      '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
      ")",
      '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
    ].join("\r\n");
    expect(extractWindowsCmdShimScript(body)).toBe("node_modules\\npm\\bin\\npm-cli.js");
  });

  it("returns undefined when the indirection variable is not dp0-relative", () => {
    const body = [
      "@ECHO OFF",
      "SETLOCAL",
      'SET "MY_CLI_JS=C:\\tools\\cli\\entry.js"',
      '"%~dp0\\node.exe" "%MY_CLI_JS%" %*',
    ].join("\r\n");
    expect(extractWindowsCmdShimScript(body)).toBeUndefined();
  });
});
