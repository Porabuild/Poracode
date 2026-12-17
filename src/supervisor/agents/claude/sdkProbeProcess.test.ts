import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { MOCK_AGENTS_ENV, MockAgentLaunchBlockedError } from "@/supervisor/agentLaunchGuard";

const mockChildProcess = vi.hoisted(() => ({
  spawn:
    vi.fn<(command: string, args: string[], options: Record<string, unknown>) => SpawnedProcess>(),
}));

const mockProcessTree = vi.hoisted(() => ({
  terminateChildProcessTree: vi.fn<(child: unknown, options?: unknown) => void>(),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: mockChildProcess.spawn,
  };
});

vi.mock("@/shared/processTree", () => mockProcessTree);

import { spawnClaudeProbeProcess } from "./sdkProbeProcess";

function epipeError(): NodeJS.ErrnoException {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
}

function ebadfError(): NodeJS.ErrnoException {
  return Object.assign(new Error("write EBADF"), { code: "EBADF", syscall: "write" });
}

function makeSpawnedProcess(): SpawnedProcess {
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    exitCode: null,
    kill: vi.fn<() => boolean>().mockReturnValue(true),
    on() {},
    once() {},
    off() {},
  } as unknown as SpawnedProcess;
}

const originalPlatform = process.platform;
const tempDirs: string[] = [];

beforeEach(() => {
  mockChildProcess.spawn.mockReset();
  mockChildProcess.spawn.mockImplementation(() => makeSpawnedProcess());
  mockProcessTree.terminateChildProcessTree.mockReset();
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("spawnClaudeProbeProcess", () => {
  it("contains probe-owned stdin EPIPE from the Claude SDK child", () => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const child = spawnClaudeProbeProcess({
      command: "claude",
      args: ["--sdk-mcp-server"],
      cwd: "/tmp",
      env: {},
      signal: new AbortController().signal,
    });

    expect(() => child.stdin.emit("error", epipeError())).not.toThrow();
    expect(mockChildProcess.spawn).toHaveBeenCalledWith(
      "claude",
      ["--sdk-mcp-server"],
      expect.objectContaining({
        cwd: "/tmp",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }),
    );
  });

  it("does not hide unrelated probe stdin errors", () => {
    const child = spawnClaudeProbeProcess({
      command: "claude",
      args: ["--sdk-mcp-server"],
      cwd: "/tmp",
      env: {},
      signal: new AbortController().signal,
    });

    expect(() => child.stdin.emit("error", ebadfError())).toThrow("write EBADF");
  });

  it("tree-kills the SDK probe child when its abort signal fires", () => {
    const abort = new AbortController();
    const child = makeSpawnedProcess();
    mockChildProcess.spawn.mockReturnValueOnce(child);

    spawnClaudeProbeProcess({
      command: "claude",
      args: ["--sdk-mcp-server"],
      cwd: "/tmp",
      env: {},
      signal: abort.signal,
    });
    abort.abort();

    expect(mockProcessTree.terminateChildProcessTree).toHaveBeenCalledExactlyOnceWith(child, {
      ownedProcessGroup: process.platform !== "win32",
    });
    expect(mockChildProcess.spawn.mock.calls[0]?.[2]).not.toHaveProperty("signal");
    expect(mockChildProcess.spawn.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ detached: process.platform !== "win32" }),
    );
  });

  it("tree-kills immediately when the abort signal is already aborted", () => {
    const abort = new AbortController();
    abort.abort();
    const child = makeSpawnedProcess();
    mockChildProcess.spawn.mockReturnValueOnce(child);

    spawnClaudeProbeProcess({
      command: "claude",
      args: ["--sdk-mcp-server"],
      cwd: "/tmp",
      env: {},
      signal: abort.signal,
    });

    expect(mockProcessTree.terminateChildProcessTree).toHaveBeenCalledExactlyOnceWith(child, {
      ownedProcessGroup: process.platform !== "win32",
    });
  });

  it("tree-kills the SDK probe process group when the direct child closes", () => {
    const abort = new AbortController();
    let closeListener: (() => void) | undefined;
    const child = {
      ...makeSpawnedProcess(),
      once(event: string, listener: () => void) {
        if (event === "close") closeListener = listener;
        return this;
      },
    } as unknown as SpawnedProcess;
    mockChildProcess.spawn.mockReturnValueOnce(child);

    spawnClaudeProbeProcess({
      command: "claude",
      args: ["--sdk-mcp-server"],
      cwd: "/tmp",
      env: {},
      signal: abort.signal,
    });
    closeListener?.();

    expect(mockProcessTree.terminateChildProcessTree).toHaveBeenCalledExactlyOnceWith(child, {
      ownedProcessGroup: process.platform !== "win32",
    });
    abort.abort();
    expect(mockProcessTree.terminateChildProcessTree).toHaveBeenCalledTimes(1);
  });

  it("wraps native Windows SDK .cmd shims instead of spawning them directly", () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const dir = mkdtempSync(join(tmpdir(), "poracode-claude-probe-shim-"));
    tempDirs.push(dir);
    const scriptPath = join(dir, "node_modules", "@anthropic-ai", "claude-code", "cli.mjs");
    mkdirSync(join(scriptPath, ".."), { recursive: true });
    writeFileSync(scriptPath, "", "utf8");
    writeFileSync(join(dir, "node.exe"), "", "utf8");
    const shimPath = join(dir, "claude.cmd");
    writeFileSync(
      shimPath,
      [
        "@ECHO off",
        "SETLOCAL",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%dp0%\\node.exe" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.mjs" %*',
      ].join("\r\n"),
      "utf8",
    );

    spawnClaudeProbeProcess({
      command: shimPath,
      args: ["--sdk-mcp-server"],
      cwd: "C:\\repo",
      env: { FOO: "bar" },
      signal: new AbortController().signal,
    });

    expect(mockChildProcess.spawn).toHaveBeenCalledOnce();
    const [command, args, options] = mockChildProcess.spawn.mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command).not.toBe(shimPath);
    expect(args).not.toContain(shimPath);
    expect(options).toMatchObject({
      cwd: "C:\\repo",
      env: expect.objectContaining({ FOO: "bar" }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  });

  it("refuses to spawn the SDK probe child in a mock QA session", () => {
    vi.stubEnv(MOCK_AGENTS_ENV, "1");
    vi.stubEnv("PORACODE_IS_DEV", "1");
    expect(() =>
      spawnClaudeProbeProcess({
        command: "claude",
        args: ["--sdk-mcp-server"],
        cwd: "/tmp",
        env: {},
        signal: new AbortController().signal,
      }),
    ).toThrow(MockAgentLaunchBlockedError);
    expect(mockChildProcess.spawn).not.toHaveBeenCalled();
  });

  it("still spawns the SDK probe child without the flag (real-mode parity)", () => {
    vi.stubEnv(MOCK_AGENTS_ENV, "");
    spawnClaudeProbeProcess({
      command: "claude",
      args: ["--sdk-mcp-server"],
      cwd: "/tmp",
      env: {},
      signal: new AbortController().signal,
    });
    expect(mockChildProcess.spawn).toHaveBeenCalledOnce();
  });
});
