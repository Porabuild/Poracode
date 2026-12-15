import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { execGit, execGitBatchWslBridge } from "./exec";
import { GIT_ADMISSION_WAIT_TIMEOUT_CODE, GitProcessAdmissionError } from "./gitProcessAdmission";
import { GitService } from "../git";
import { GitStatusService } from "./statusService";

vi.mock("./exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./exec")>()),
  execGit: vi.fn<typeof execGit>(),
  execGitBatchWslBridge: vi.fn<typeof execGitBatchWslBridge>(),
}));

vi.mock("./gitNativeHelperClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gitNativeHelperClient")>()),
  isNativeGitHelperActive: () => false,
}));

function makeLocation(path: string): ProjectLocation {
  return process.platform === "win32" ? { kind: "windows", path } : { kind: "posix", path };
}

function gitCommandError(
  message: string,
  causeProps: {
    killed?: boolean;
    signal?: string;
    code?: string | number;
    stderr?: string;
    name?: string;
  },
): Error {
  const cause = new Error(message) as Error & typeof causeProps;
  Object.assign(cause, causeProps);
  return new Error(`Git command failed: ${message}`, { cause });
}

describe("GitStatusService transient failure handling", () => {
  let rootDir: string;
  let repoDir: string;
  let location: ProjectLocation;
  let service: GitStatusService;

  beforeEach(() => {
    vi.mocked(execGit).mockReset();
    rootDir = mkdtempSync(join(tmpdir(), "poracode-git-transient-"));
    repoDir = join(rootDir, "repo");
    mkdirSync(repoDir);
    location = makeLocation(repoDir);
    service = new GitStatusService();
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it.each([
    {
      label: "command timeout (killed)",
      error: gitCommandError("Command timed out", { killed: true, code: 1, stderr: "" }),
    },
    {
      label: "command timeout (ETIMEDOUT)",
      error: gitCommandError("ETIMEDOUT", { code: "ETIMEDOUT", stderr: "" }),
    },
    {
      label: "corrupt or locked index",
      error: gitCommandError("Command failed", {
        code: 128,
        stderr: "fatal: index file corrupt",
      }),
    },
    {
      label: "git execution worker restart",
      error: gitCommandError("Git execution worker exited (1).", { stderr: "" }),
    },
    {
      label: "unspawnable git binary on existing directory",
      error: gitCommandError("spawn git ENOENT", { code: "ENOENT", stderr: "" }),
    },
    {
      label: "stdout maxBuffer exceeded",
      error: gitCommandError("Git output exceeded the 1048576-byte limit", { stderr: "" }),
    },
    {
      label: "helper request line limit exceeded",
      error: gitCommandError(
        "Git execution request exceeded the helper's 16777216-byte request limit (20000000 bytes).",
        {
          stderr: "",
        },
      ),
    },
    {
      label: "nested 2-hop cause wrapping ETIMEDOUT",
      error: new Error("outer wrapper", {
        cause: gitCommandError("ETIMEDOUT", { code: "ETIMEDOUT", stderr: "" }),
      }),
    },
    {
      label: "nested cause wrapping GitProcessAdmissionError",
      error: new Error("outer wrapper", {
        cause: new GitProcessAdmissionError(
          GIT_ADMISSION_WAIT_TIMEOUT_CODE,
          { gitClass: "short", units: 1, limit: 8, active: 8, queued: 1, retryAfterMs: 10_000 },
          "Git short admission wait exceeded the 10000ms deadline",
        ),
      }),
    },
  ])(
    "rejects getStatus and getStatusSummary on $label instead of marking isRepo=false",
    async ({ error }) => {
      vi.mocked(execGit).mockRejectedValue(error);

      await expect(service.getStatus(location)).rejects.toThrow(error.message);
      await expect(service.getStatusSummary(location)).rejects.toThrow(error.message);
    },
  );

  it("returns isRepo=false when git reports not a git repository or directory was removed", async () => {
    vi.mocked(execGit).mockRejectedValue(
      gitCommandError("Command failed", {
        code: 128,
        stderr: "fatal: not a git repository (or any of the parent directories): .git",
      }),
    );

    expect((await service.getStatus(location)).isRepo).toBe(false);
    expect((await service.getStatusSummary(location)).isRepo).toBe(false);

    const missingLocation = makeLocation(join(rootDir, "deleted-worktree"));
    vi.mocked(execGit).mockRejectedValue(
      gitCommandError("spawn git ENOENT", { code: "ENOENT", stderr: "" }),
    );
    expect((await service.getStatus(missingLocation)).isRepo).toBe(false);
    expect((await service.getStatusSummary(missingLocation)).isRepo).toBe(false);
  });

  it("omits transiently failed worktrees in GitService.getWorktreeStatusBatch while keeping healthy siblings", async () => {
    const wtHealthy = join(rootDir, "wt-healthy");
    const wtTimeout = join(rootDir, "wt-timeout");
    mkdirSync(wtHealthy);
    mkdirSync(wtTimeout);

    vi.mocked(execGit).mockImplementation(async (loc, args) => {
      if (loc.kind !== "wsl" && loc.path === wtTimeout) {
        throw gitCommandError("Command timed out", { killed: true, code: "ETIMEDOUT", stderr: "" });
      }
      if (args[0] === "rev-parse") return "true\n";
      if (args[0] === "status") {
        return "# branch.oid abc123\n# branch.head feat/ok\n";
      }
      return "";
    });

    const batch = await new GitService().getWorktreeStatusBatch(
      location,
      [wtHealthy, wtTimeout],
      "full",
    );

    expect(Object.keys(batch)).toEqual([wtHealthy]);
    expect(batch[wtHealthy]?.isRepo).toBe(true);
    expect(batch[wtHealthy]?.branch).toBe("feat/ok");
  });

  it("handles WSL batch transient failures vs genuine non-repo exits symmetrically", async () => {
    const wslLocation: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/dev/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo",
    };

    // Transient failures (signal, timedOut, corrupt index) must reject single-repo reads.
    for (const failed of [
      { ok: false, stdout: "", stderr: "", exitCode: 1, signal: "SIGTERM", error: "terminated" },
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 1,
        timedOut: true,
        error: "Command failed: git",
      },
      {
        ok: false,
        stdout: "",
        stderr: "fatal: index file corrupt",
        exitCode: 128,
        error: "Command failed: git status --porcelain=v2 -b",
      },
    ]) {
      vi.mocked(execGitBatchWslBridge).mockResolvedValue([failed]);
      await expect(service.getStatus(wslLocation)).rejects.toThrow(/failed|terminated/i);
      await expect(service.getStatusSummary(wslLocation)).rejects.toThrow(/failed|terminated/i);
    }

    // Genuine non-repo WSL exits return isRepo=false even when bridge wraps error as "Command failed:".
    const notRepoTail = { ok: false, stdout: "", stderr: "", exitCode: 128 };
    vi.mocked(execGitBatchWslBridge).mockResolvedValue([
      {
        ok: false,
        stdout: "",
        stderr: "fatal: not a git repository (or any of the parent directories): .git",
        exitCode: 128,
        error: "Command failed: git rev-parse --is-inside-work-tree",
      },
      notRepoTail,
      notRepoTail,
      notRepoTail,
      notRepoTail,
    ]);
    expect((await service.getStatus(wslLocation)).isRepo).toBe(false);
    expect((await service.getStatusSummary(wslLocation)).isRepo).toBe(false);

    vi.mocked(execGitBatchWslBridge).mockResolvedValue([
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 128,
        error: "Command failed: git rev-parse --is-inside-work-tree",
      },
      notRepoTail,
      notRepoTail,
      notRepoTail,
      notRepoTail,
    ]);
    expect((await service.getStatus(wslLocation)).isRepo).toBe(false);

    // Worktree batches keep healthy siblings while omitting only transiently failed worktrees.
    const wtOk = "/home/dev/wt-ok";
    const wtTimeout = "/home/dev/wt-timeout";
    vi.mocked(execGitBatchWslBridge).mockResolvedValueOnce([
      { ok: true, stdout: "true\n", stderr: "", exitCode: 0 },
      { ok: true, stdout: "# branch.oid abc123\n# branch.head feat/ok\n", stderr: "", exitCode: 0 },
      { ok: true, stdout: "", stderr: "", exitCode: 0 },
      { ok: true, stdout: "", stderr: "", exitCode: 0 },
      { ok: true, stdout: "", stderr: "", exitCode: 0 },
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 1,
        timedOut: true,
        error: "Command timed out",
      },
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 1,
        timedOut: true,
        error: "Command timed out",
      },
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 1,
        timedOut: true,
        error: "Command timed out",
      },
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 1,
        timedOut: true,
        error: "Command timed out",
      },
      {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: 1,
        timedOut: true,
        error: "Command timed out",
      },
    ]);
    const fullBatch = await service.getWorktreeStatusBatchWsl(wslLocation, [wtOk, wtTimeout]);
    expect(Object.keys(fullBatch)).toEqual([wtOk]);
    expect(fullBatch[wtOk]?.branch).toBe("feat/ok");
  });
});
