/**
 * P2 — pre-launch checkpoint.
 *
 * Baseline: the original multi-process sequence against a deterministic
 * temporary repository (temporary index, `read-tree`, `add -A`, `write-tree`,
 * `rev-parse HEAD`, `commit-tree`). The candidate is one `checkpoint` request
 * to `poracode-git-helper`, which stages and commits in-process with libgit2.
 *
 * The two runs must produce the identical tree; the helper path must be
 * strictly faster. Historical baseline (RESULTS.md, 13,300 tracked files):
 * 1,695 ms in 8 processes, dominated by `add -A` (1,329 ms).
 */
import { execFile, execFileSync } from "node:child_process";
import {
  copyFileSync as copyFile,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import {
  CHECKPOINT_FALLBACK_IDENT_ENV,
  buildCheckpointCommitInput,
  buildCheckpointCommitMessage,
  isMissingGitIdentityError,
} from "@/supervisor/git/checkpointService";
import { withQuotePathDisabled } from "@/supervisor/git/exec";
import {
  nativeGitHelperTargetId,
  queryNativeCheckpoint,
} from "@/supervisor/git/gitNativeHelperClient";
import { measureAsync, perfReps, report } from "./benchUtil";

const execFileAsync = promisify(execFile);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const CHECKPOINT_REF = "refs/poracode/checkpoints/perf/benchmark";
const repoRoot = mkdtempSync(join(tmpdir(), "poracode-p2-checkpoint-"));
const FILE_COUNT = 200;

// Benchmark the helper staged into this checkout, never a copy installed with
// another app version whose protocol the client would reject.
const stagedTarget = nativeGitHelperTargetId();
if (stagedTarget) {
  const stagedHelper = join(
    process.cwd(),
    "resources/wsl-helpers/git-helper",
    stagedTarget,
    process.platform === "win32" ? "poracode-git-helper.exe" : "poracode-git-helper",
  );
  if (existsSync(stagedHelper)) {
    process.env.PORACODE_GIT_HELPER_BIN = stagedHelper;
  }
}

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const { stdout } = await execFileAsync("git", withQuotePathDisabled(args), {
    cwd,
    ...(env ? { env: { ...process.env, ...env } } : {}),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function seedRepo(): Promise<void> {
  await git(repoRoot, ["init", "-q"]);
  await git(repoRoot, ["config", "user.name", "Perf Test"]);
  await git(repoRoot, ["config", "user.email", "perf@example.invalid"]);
  for (let index = 0; index < FILE_COUNT; index += 1) {
    const directory = join(repoRoot, `src/module-${index % 12}`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, `file-${index}.ts`),
      `export const value${index} = ${index};\nexport function compute${index}() { return value${index}; }\n`,
    );
  }
  await git(repoRoot, ["add", "-A", "--", "."]);
  await git(repoRoot, ["commit", "-q", "-m", "seed"]);
}

/** A realistic pre-launch worktree: edited tracked files plus new untracked ones. */
function mutateRepo(): void {
  for (let index = 0; index < FILE_COUNT; index += 5) {
    const directory = join(repoRoot, `src/module-${index % 12}`);
    writeFileSync(
      join(directory, `file-${index}.ts`),
      `export const value${index} = ${index + 1};\nexport function compute${index}() { return value${index} + 1; }\n`,
    );
  }
  for (let index = 0; index < 20; index += 1) {
    writeFileSync(join(repoRoot, `src/module-${index % 12}`, `added-${index}.ts`), "new\n");
  }
}

/** Original multi-process checkpoint sequence, ending before `update-ref`. */
async function checkpointSequence(
  run: number,
  seeded: boolean,
): Promise<{ commit: string; tree: string }> {
  const indexPath = (
    await git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).trim();
  const tempIndex = `${indexPath}.poracode-perf-${run}`;
  try {
    const env = { GIT_INDEX_FILE: tempIndex };
    if (seeded) copyFile(indexPath, tempIndex);
    else {
      let baseTree: string;
      try {
        baseTree = (await git(repoRoot, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
      } catch {
        baseTree = EMPTY_TREE;
      }
      await git(repoRoot, ["read-tree", baseTree], env);
    }
    await git(repoRoot, ["add", "-A", "--", "."], env);
    const tree = (await git(repoRoot, ["write-tree"], env)).trim();
    const head = (await git(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
    const commitInput = buildCheckpointCommitInput(tree, head, {
      threadId: "perf",
      checkpointItemId: `perf-${run}`,
      capturedAt: new Date().toISOString(),
      ref: "refs/poracode/checkpoints/perf/not-written",
    });
    const commit = await commitTree(tempIndex, commitInput.args, commitInput.input).catch(
      async (error: unknown) => {
        if (!isMissingGitIdentityError(error)) throw error;
        return commitTree(
          tempIndex,
          commitInput.args,
          commitInput.input,
          CHECKPOINT_FALLBACK_IDENT_ENV,
        );
      },
    );
    return { commit: commit.trim(), tree };
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

async function nativeCheckpoint(run: number): Promise<{ commit: string; tree: string }> {
  const message = buildCheckpointCommitMessage({
    threadId: "perf",
    checkpointItemId: `helper-${run}`,
    capturedAt: new Date().toISOString(),
    ref: CHECKPOINT_REF,
  });
  const result = await queryNativeCheckpoint({
    rootPath: repoRoot,
    refName: CHECKPOINT_REF,
    message,
    timeoutMs: 30_000,
  });
  if (!result) {
    throw new Error(
      "poracode-git-helper is unavailable; stage it with scripts/prepare-git-helper.mjs",
    );
  }
  return result;
}

function commitTree(
  tempIndex: string,
  args: string[],
  input: string,
  extraEnv: Record<string, string> = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      "git",
      withQuotePathDisabled(args),
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          GIT_INDEX_FILE: tempIndex,
          LC_ALL: "C",
          ...extraEnv,
        },
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end(input);
  });
}

afterAll(() => {
  try {
    execFileSync("git", ["update-ref", "-d", CHECKPOINT_REF], {
      cwd: repoRoot,
      stdio: "ignore",
    });
  } catch {
    // The repository is removed below anyway.
  }
  rmSync(repoRoot, { recursive: true, force: true });
});

describe("P2 pre-launch checkpoint", () => {
  it("is faster as one in-process helper request with an identical tree", async () => {
    await seedRepo();
    mutateRepo();
    const headBefore = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();
    const runs = perfReps();

    const baseline = await checkpointSequence(1000, false);
    expect(baseline.commit).toMatch(/^[0-9a-f]{40,64}$/);
    const seeded = await checkpointSequence(2000, true);
    expect(seeded.tree).toBe(baseline.tree);

    let helperRun = 0;
    const helperProbe = await nativeCheckpoint(helperRun++);
    expect(helperProbe.tree).toBe(baseline.tree);
    expect((await git(repoRoot, ["rev-parse", `${CHECKPOINT_REF}^{commit}`])).trim()).toBe(
      helperProbe.commit,
    );
    expect((await git(repoRoot, ["rev-parse", `${helperProbe.commit}^`])).trim()).toBe(headBefore);

    let baselineRun = 3000;
    const legacyTiming = await measureAsync(async () => {
      const result = await checkpointSequence(baselineRun++, false);
      expect(result.tree).toBe(baseline.tree);
    }, runs);
    let seededRun = 4000;
    const seededTiming = await measureAsync(async () => {
      const result = await checkpointSequence(seededRun++, true);
      expect(result.tree).toBe(baseline.tree);
    }, runs);
    let nativeRun = 5000;
    const helperTiming = await measureAsync(async () => {
      const result = await nativeCheckpoint(nativeRun++);
      expect(result.tree).toBe(baseline.tree);
    }, runs);

    expect((await git(repoRoot, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);

    report("p2-checkpoint", {
      inputs: { files: FILE_COUNT, runs },
      legacyMs: legacyTiming,
      seededMs: seededTiming,
      helperMs: helperTiming,
    });
    // One helper request replaces the whole subprocess chain; it must beat
    // both the unseeded baseline and the stat-cache-seeded sequence.
    expect(helperTiming.median).toBeLessThan(legacyTiming.median);
    expect(helperTiming.median).toBeLessThan(seededTiming.median);
  });
});
