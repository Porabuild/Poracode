import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { clearExecutablePathCache } from "../agents/base/processRuntime";
import { execGit, GIT_HOOK_TIMEOUT } from "./exec";

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function resolvedGitDirectory(): string {
  const result = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" });
  const gitPath = result.stdout.trim();
  if (result.status !== 0 || !gitPath) throw new Error("git is required for this test");
  return dirname(gitPath);
}

describe.skipIf(process.platform === "win32")("execGit POSIX login environment", () => {
  const originalShell = process.env.SHELL;
  const originalPath = process.env.PATH;
  const roots: string[] = [];

  afterEach(() => {
    if (originalShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = originalShell;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    clearExecutablePathCache();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function makeFixture(): {
    location: ProjectLocation;
    repo: string;
    shellLog: string;
    useMinimalGuiPath: () => void;
  } {
    const root = mkdtempSync(join(tmpdir(), "poracode-git-login-env-"));
    roots.push(root);
    const repo = join(root, "repo");
    const loginBin = join(root, "login-bin");
    const shellLog = join(root, "shell-invocations");
    mkdirSync(repo);
    mkdirSync(loginBin);

    writeExecutable(
      join(loginBin, "poracode-hook-tool"),
      '#!/bin/sh\nprintf ran > "$PWD/hook-tool-ran"\n',
    );
    mkdirSync(join(repo, ".githooks"));
    writeExecutable(
      join(repo, ".githooks", "pre-commit"),
      [
        "#!/bin/sh",
        'printf %s "$PATH" > "$PWD/hook-path"',
        "command -v poracode-hook-tool >/dev/null 2>&1 || exit 127",
        "poracode-hook-tool",
        "",
      ].join("\n"),
    );

    const fakeLoginShell = join(root, "fake-login-shell");
    const loginGitDirectory = resolvedGitDirectory();
    writeExecutable(
      fakeLoginShell,
      [
        "#!/bin/sh",
        `printf x >> ${shellQuote(shellLog)}`,
        `export PATH=${shellQuote(`${loginBin}:${loginGitDirectory}:/usr/bin:/bin`)}`,
        'while [ "$1" != "-c" ]; do',
        '  [ "$#" -gt 0 ] || exit 64',
        "  shift",
        "done",
        "shift",
        'exec /bin/sh -c "$1"',
        "",
      ].join("\n"),
    );

    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.name", "Poracode Test"]);
    git(repo, ["config", "user.email", "poracode@example.test"]);
    git(repo, ["config", "core.hooksPath", ".githooks"]);
    writeFileSync(join(repo, "tracked.txt"), "change\n");
    git(repo, ["add", "tracked.txt"]);

    return {
      location: { kind: "posix", path: repo },
      repo,
      shellLog,
      useMinimalGuiPath: () => {
        process.env.SHELL = fakeLoginShell;
        process.env.PATH = [...new Set([resolvedGitDirectory(), "/usr/bin", "/bin"])].join(":");
        clearExecutablePathCache();
      },
    };
  }

  it("runs a commit hook with the project login-shell PATH under a minimal GUI PATH", async () => {
    const { location, repo, useMinimalGuiPath } = makeFixture();
    useMinimalGuiPath();

    const output = await execGit(location, ["commit", "-m", "test login environment"], {
      timeout: GIT_HOOK_TIMEOUT,
    });

    expect(output).toContain("test login environment");
    expect(readFileSync(join(repo, "hook-tool-ran"), "utf8")).toBe("ran");
    expect(readFileSync(join(repo, "hook-path"), "utf8")).toContain("login-bin");
  });

  it("runs a post-checkout hook with the login-shell PATH when switching branches", async () => {
    const { location, repo, useMinimalGuiPath } = makeFixture();
    git(repo, ["commit", "--no-verify", "-m", "initial"]);
    writeExecutable(
      join(repo, ".githooks", "post-checkout"),
      [
        "#!/bin/sh",
        "command -v poracode-hook-tool >/dev/null 2>&1 || exit 127",
        "poracode-hook-tool",
        "",
      ].join("\n"),
    );
    useMinimalGuiPath();

    await execGit(location, ["switch", "-c", "feature"]);

    expect(readFileSync(join(repo, "hook-tool-ran"), "utf8")).toBe("ran");
  });

  it("does not spawn a project shell probe for a short status read", async () => {
    const { location, shellLog, useMinimalGuiPath } = makeFixture();
    useMinimalGuiPath();

    await execGit(location, ["status", "--porcelain=v2", "-b"]);

    expect(existsSync(shellLog)).toBe(false);
  });
});
