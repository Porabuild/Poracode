import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { execGit } from "./exec";
import { findCompatibleGitHelper } from "./gitHelperFixture";
import {
  disposeGitExecWorker,
  execGitOnWorkerThread,
  gitExecResponseLineCap,
  setGitExecWorkerPathForTests,
} from "./gitExecWorkerClient";

const location: ProjectLocation = { kind: "posix", path: process.cwd() };

// Probe once at collection time. No compatible already-built helper means the
// real-binary suites skip; unit shards never invoke cargo.
const collectedHelper = findCompatibleGitHelper();
const helperSuiteAvailable = collectedHelper !== undefined;

let artifactsDir: string;
let helperBinaryPath: string;

beforeAll(() => {
  mkdirSync(resolvePath("tmp"), { recursive: true });
  artifactsDir = mkdtempSync(resolvePath("tmp/git-exec-worker-"));
  if (collectedHelper) helperBinaryPath = collectedHelper;
});

afterEach(async () => {
  await disposeGitExecWorker();
  setGitExecWorkerPathForTests(undefined);
});

afterAll(() => {
  if (artifactsDir) rmSync(artifactsDir, { recursive: true, force: true });
});

function useHelper(): void {
  setGitExecWorkerPathForTests(helperBinaryPath);
}

/** A minimal `--exec-v1` helper that exercises client restart/recovery paths. */
type FakeHelperMode = "normal" | "hang" | "crash" | "oversized-once";

function writeFakeHelper(
  mode: FakeHelperMode,
  marker?: string,
  hello: { helperVersion?: string; protocolVersion?: number } = {},
): string {
  const path = join(artifactsDir, `fake-helper-${mode}-${Math.random().toString(36).slice(2)}.cjs`);
  const config = JSON.stringify(marker === undefined ? { mode } : { mode, marker });
  const helperVersion = JSON.stringify(hello.helperVersion ?? "0.8.0");
  const protocolVersion = hello.protocolVersion ?? 6;
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      `const CONFIG = ${config};`,
      "const args = process.argv.slice(2);",
      'if (args.includes("--hello")) {',
      "  process.stdout.write(",
      "    JSON.stringify({",
      '      helper: "poracode-git-helper",',
      `      helperVersion: ${helperVersion},`,
      `      protocolVersion: ${protocolVersion},`,
      '      platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",',
      '      arch: process.arch === "x64" || process.arch === "arm64" ? process.arch : "x64",',
      '    }) + "\\n",',
      "  );",
      "  process.exit(0);",
      "}",
      'if (CONFIG.mode === "hang") {',
      "  process.stdin.resume();",
      '} else if (CONFIG.mode === "crash") {',
      "  process.stdin.resume();",
      "  setTimeout(() => process.exit(1), 50);",
      "} else {",
      '  const fs = require("node:fs");',
      '  if (CONFIG.mode === "oversized-once" && !fs.existsSync(CONFIG.marker)) {',
      '    fs.writeFileSync(CONFIG.marker, "1");',
      '    process.stdout.write("x".repeat(70 * 1024 * 1024));',
      '    setInterval(() => process.stdout.write("x".repeat(1024)), 5);',
      "  } else {",
      '    process.stdin.setEncoding("utf8");',
      '    let buffer = "";',
      '    process.stdin.on("data", (chunk) => {',
      "      buffer += chunk;",
      "      for (;;) {",
      '        const newline = buffer.indexOf("\\n");',
      "        if (newline < 0) break;",
      "        const line = buffer.slice(0, newline);",
      "        buffer = buffer.slice(newline + 1);",
      "        let request;",
      "        try { request = JSON.parse(line); } catch { continue; }",
      '        process.stdout.write(JSON.stringify({ id: request.id, ok: true, stdout: "recovered", stderr: "" }) + "\\n");',
      "      }",
      "    });",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

function fakeExecRequest(overrides: { timeout?: number; maxBuffer?: number } = {}) {
  return {
    command: "git",
    args: ["--version"],
    cwd: process.cwd(),
    env: process.env,
    timeout: overrides.timeout ?? 5_000,
    maxBuffer: overrides.maxBuffer ?? 1024 * 1024,
  };
}

describe("gitExecResponseLineCap", () => {
  it("covers stdout, stderr, and the echoed stderr message at the default maxBuffer", () => {
    const maxBuffer = 50 * 1024 * 1024;
    // Three maxBuffer copies (stdout, stderr, message stderr) can each expand
    // sixfold when their bytes are JSON control escapes. Budgeting three
    // copies keeps any 0.6.0 helper that echoes full stderr compatible, even
    // though current helpers truncate the echoed preview.
    expect(gitExecResponseLineCap(maxBuffer)).toBeGreaterThanOrEqual(maxBuffer * 18);
  });

  it("accounts for the escaped command and args echoed by failure messages", () => {
    const requestLineBytes = 16 * 1024 * 1024;
    expect(gitExecResponseLineCap(1024, requestLineBytes)).toBeGreaterThanOrEqual(
      requestLineBytes * 6,
    );
  });

  it("keeps the base line bound for small requests", () => {
    expect(gitExecResponseLineCap(1024)).toBe(gitExecResponseLineCap(0));
  });
});

describe.skipIf(process.platform === "win32")("gitExecWorkerClient helper recovery", () => {
  it("falls back to inline exec for an incompatible helper instead of rejecting", async () => {
    setGitExecWorkerPathForTests(writeFakeHelper("normal", undefined, { helperVersion: "0.5.0" }));
    expect(execGitOnWorkerThread(fakeExecRequest())).toBeNull();

    const insideWorkTree = await execGit(location, ["rev-parse", "--is-inside-work-tree"]);
    expect(insideWorkTree.trim()).toBe("true");
  });

  it("ignores a killed helper's stale stdout before the next exec response", async () => {
    setGitExecWorkerPathForTests(
      writeFakeHelper(
        "oversized-once",
        join(artifactsDir, `oversized-marker-${Math.random().toString(36).slice(2)}`),
      ),
    );
    const oversized = execGitOnWorkerThread(fakeExecRequest({ timeout: 10_000 }));
    expect(oversized).not.toBeNull();
    await expect(oversized!).rejects.toThrow(/exceeded .* bytes/);

    // Immediately reuse the client: the replacement helper starts while the
    // killed helper may still flush buffered chunks into the old stream.
    const recovered = execGitOnWorkerThread(fakeExecRequest());
    expect(recovered).not.toBeNull();
    await expect(recovered!).resolves.toEqual({ stdout: "recovered", stderr: "" });
  });

  it("rejects the stale helper's pending jobs when a replacement is selected", async () => {
    setGitExecWorkerPathForTests(writeFakeHelper("hang"));
    const stale = execGitOnWorkerThread(fakeExecRequest({ timeout: 10_000 }));
    expect(stale).not.toBeNull();

    setGitExecWorkerPathForTests(writeFakeHelper("normal"));
    const replacement = execGitOnWorkerThread(fakeExecRequest());
    expect(replacement).not.toBeNull();

    await expect(stale!).rejects.toThrow(/replaced/i);
    await expect(replacement!).resolves.toEqual({ stdout: "recovered", stderr: "" });
  });

  it("rejects every pending job when the helper crashes", async () => {
    setGitExecWorkerPathForTests(writeFakeHelper("crash"));
    const first = execGitOnWorkerThread(fakeExecRequest({ timeout: 10_000 }));
    const second = execGitOnWorkerThread(fakeExecRequest({ timeout: 10_000 }));
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    await expect(first!).rejects.toThrow(/exited/i);
    await expect(second!).rejects.toThrow(/exited/i);
  });
});

describe.skipIf(!helperSuiteAvailable)("gitExecWorkerClient", () => {
  it("runs git status and stdin plumbing on the native helper without blocking supervisor", async () => {
    useHelper();

    const insideWorkTree = await execGit(location, ["rev-parse", "--is-inside-work-tree"]);
    expect(insideWorkTree.trim()).toBe("true");

    const hashed = await execGit(location, ["hash-object", "--stdin"], {
      input: "poracode-worker-git-check\n",
    });
    expect(hashed.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("preserves stderr details and acceptedExitCodes across the helper boundary", async () => {
    useHelper();

    await expect(execGit(location, ["poracode-invalid-subcommand"])).rejects.toThrow(
      /git command/i,
    );

    const diffCheck = await execGit(location, ["diff", "--quiet", "HEAD", "HEAD"], {
      acceptedExitCodes: [0, 1],
    });
    expect(diffCheck).toBe("");
  });

  it("isolates synchronous spawn errors from concurrent results and timeouts", async () => {
    useHelper();
    const options = {
      command: process.execPath,
      cwd: process.cwd(),
      env: process.env,
      maxBuffer: 1024,
    };
    const completing = execGitOnWorkerThread({
      ...options,
      args: ["-e", "setTimeout(() => process.stdout.write('done'), 200)"],
      timeout: 2_000,
    });
    const timingOut = execGitOnWorkerThread({
      ...options,
      args: ["-e", "setTimeout(() => {}, 2000)"],
      timeout: 300,
    });
    const malformed = execGitOnWorkerThread({
      ...options,
      args: ["-e", "bad\0argument"],
      timeout: 2_000,
    });
    const missing = execGitOnWorkerThread({
      command: join(artifactsDir, "definitely-missing-binary"),
      args: [],
      cwd: process.cwd(),
      env: process.env,
      timeout: 2_000,
      maxBuffer: 1024,
    });

    await Promise.all([
      expect(completing).resolves.toEqual({ stdout: "done", stderr: "" }),
      expect(timingOut).rejects.toMatchObject({ killed: true }),
      expect(malformed).rejects.toMatchObject({
        name: "TypeError",
        code: "ERR_INVALID_ARG_VALUE",
        stdout: "",
        stderr: "",
      }),
      expect(missing).rejects.toMatchObject({ code: "ENOENT", stdout: "", stderr: "" }),
    ]);
  });

  it("rejects an oversized request locally instead of waiting for an unanswered id", async () => {
    useHelper();
    const oversized = execGitOnWorkerThread({
      command: "git",
      args: ["x".repeat(17 * 1024 * 1024)],
      cwd: process.cwd(),
      env: process.env,
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    expect(oversized).not.toBeNull();
    await expect(oversized!).rejects.toThrow(/request limit/i);
    // The rejected request never reached the helper, so it still serves.
    const insideWorkTree = await execGit(location, ["rev-parse", "--is-inside-work-tree"]);
    expect(insideWorkTree.trim()).toBe("true");
  });

  it("clears undefined env entries instead of leaking inherited values", async () => {
    useHelper();
    const result = execGitOnWorkerThread({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.env.PORACODE_UNDEFINED_ENV_CHECK ?? 'missing')"],
      cwd: process.cwd(),
      env: { ...process.env, PORACODE_UNDEFINED_ENV_CHECK: undefined },
      timeout: 2_000,
      maxBuffer: 1024,
    });
    expect(result).not.toBeNull();
    await expect(result).resolves.toEqual({ stdout: "missing", stderr: "" });
  });

  it("cancels an in-flight helper git command when its AbortSignal aborts", async () => {
    useHelper();
    const controller = new AbortController();
    const pending = execGitOnWorkerThread({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      cwd: process.cwd(),
      env: process.env,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      signal: controller.signal,
    });
    expect(pending).not.toBeNull();
    controller.abort();

    await expect(pending!).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
  });

  it("retires an idle exec-v1 daemon and respawns cleanly on the next exec request", async () => {
    useHelper();
    const previousIdle = process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS;
    process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS = "120";
    try {
      const readPpid = () =>
        execGitOnWorkerThread({
          command: process.execPath,
          args: ["-e", "process.stdout.write(String(process.ppid))"],
          cwd: process.cwd(),
          env: process.env,
          timeout: 5_000,
          maxBuffer: 1024,
        });
      const first = await readPpid();
      expect(first).not.toBeNull();
      const firstPid = Number(first!.stdout.trim());
      expect(firstPid).toBeGreaterThan(0);

      await vi.waitFor(
        () => {
          let alive = true;
          try {
            process.kill(firstPid, 0);
          } catch {
            alive = false;
          }
          expect(alive).toBe(false);
        },
        { timeout: 3_000 },
      );

      const second = await readPpid();
      expect(second).not.toBeNull();
      const secondPid = Number(second!.stdout.trim());
      expect(secondPid).toBeGreaterThan(0);
      expect(secondPid).not.toBe(firstPid);
    } finally {
      if (previousIdle === undefined) delete process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS;
      else process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS = previousIdle;
    }
  });

  it("keeps exec-v1 resident when PORACODE_GIT_HELPER_IDLE_EXIT_MS=0 and retires stale helper when unavailable", async () => {
    useHelper();
    const previousIdle = process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS;
    process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS = "0";
    try {
      const readPpid = () =>
        execGitOnWorkerThread({
          command: process.execPath,
          args: ["-e", "process.stdout.write(String(process.ppid))"],
          cwd: process.cwd(),
          env: process.env,
          timeout: 5_000,
          maxBuffer: 1024,
        });
      const first = await readPpid();
      const firstPid = Number(first!.stdout.trim());
      expect(firstPid).toBeGreaterThan(0);

      await new Promise((resolve) => setTimeout(resolve, 150));
      const second = await readPpid();
      expect(Number(second!.stdout.trim())).toBe(firstPid);

      // Disabling the binary path must retire an idle exec-v1 daemon instead of leaving it orphaned.
      setGitExecWorkerPathForTests(join(artifactsDir, "nope-poracode-git-helper"));
      expect(
        execGitOnWorkerThread({
          command: process.execPath,
          args: ["-e", ""],
          cwd: process.cwd(),
          env: process.env,
          timeout: 5_000,
          maxBuffer: 1024,
        }),
      ).toBeNull();

      await vi.waitFor(
        () => {
          let alive = true;
          try {
            process.kill(firstPid, 0);
          } catch {
            alive = false;
          }
          expect(alive).toBe(false);
        },
        { timeout: 5_000 },
      );
    } finally {
      if (previousIdle === undefined) delete process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS;
      else process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS = previousIdle;
    }
  });

  it("falls back to native command execution when the Git helper binary is absent", async () => {
    setGitExecWorkerPathForTests(join(artifactsDir, "nope-poracode-git-helper"));
    expect(execGitOnWorkerThread(fakeExecRequest({ maxBuffer: 1024 }))).toBeNull();

    const insideWorkTree = await execGit(location, ["rev-parse", "--is-inside-work-tree"]);
    expect(insideWorkTree.trim()).toBe("true");
  });

  it.skipIf(process.platform !== "win32").each(["timeout", "abort", "output limit"] as const)(
    "terminates Windows shim descendants on %s",
    async (reason) => {
      useHelper();
      const fixture = mkdtempSync(join(artifactsDir, "shim-"));
      const pidFile = join(fixture, "pids.json");
      const wrapperFile = join(fixture, "wrapper.cmd");
      writeFileSync(wrapperFile, `@"${process.execPath}" "%~dp0leaf.cjs"\r\n`);
      writeFileSync(
        join(fixture, "leaf.cjs"),
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.ppid, child: process.pid }));
${reason === "output limit" ? "process.stdout.write('x'.repeat(4096));" : ""}
setInterval(() => {}, 1000);`,
      );
      const controller = new AbortController();
      let pids: { parent: number; child: number } | undefined;
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        const pending = execGitOnWorkerThread({
          command: process.env.ComSpec!,
          args: ["/d", "/c", wrapperFile],
          cwd: fixture,
          env: process.env,
          timeout: reason === "timeout" ? 2_000 : 10_000,
          maxBuffer: 1024,
          signal: controller.signal,
        });
        expect(pending).not.toBeNull();
        const outcome = pending!.catch((error: unknown) => error);
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 2_000 });
        pids = JSON.parse(readFileSync(pidFile, "utf8")) as typeof pids;
        if (reason === "abort") controller.abort();
        expect(await outcome).toMatchObject(
          reason === "abort"
            ? { name: "AbortError" }
            : reason === "output limit"
              ? { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }
              : { killed: true },
        );
        await vi.waitFor(
          () => {
            expect(alive(pids!.parent)).toBe(false);
            expect(alive(pids!.child)).toBe(false);
          },
          { timeout: 2_000 },
        );
      } finally {
        controller.abort();
        if (!pids && existsSync(pidFile)) {
          pids = JSON.parse(readFileSync(pidFile, "utf8")) as typeof pids;
        }
        for (const pid of pids ? [pids.child, pids.parent] : []) {
          if (alive(pid)) process.kill(pid);
        }
      }
    },
  );
});
