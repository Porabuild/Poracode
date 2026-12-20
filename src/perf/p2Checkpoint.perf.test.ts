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
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessByStdio,
} from "node:child_process";
import {
  copyFileSync as copyFile,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { perfReps, report, stats } from "./benchUtil";

const GIT_HELPER_PROTOCOL_VERSION = 6;
// The helper refuses inherited Git overrides. Give both paths the same clean fixture.
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^GIT_(CONFIG|INDEX_FILE|DIR|WORK_TREE)/iu.test(key),
  ),
);
const CHECKPOINT_FALLBACK_IDENT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Poracode",
  GIT_AUTHOR_EMAIL: "checkpoints@poracode.local",
  GIT_COMMITTER_NAME: "Poracode",
  GIT_COMMITTER_EMAIL: "checkpoints@poracode.local",
};
const MISSING_IDENTITY_RE =
  /identity unknown|unable to auto-detect email|empty ident name|no name was given|no email was given/i;

function withQuotePathDisabled(args: string[]): string[] {
  return ["-c", "core.quotepath=false", ...args];
}

function isMissingGitIdentityError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const parts = [
    "message" in error ? String((error as { message: unknown }).message ?? "") : "",
    "stderr" in error ? String((error as { stderr: unknown }).stderr ?? "") : "",
  ];
  return parts.some((part) => MISSING_IDENTITY_RE.test(part));
}

function buildCheckpointCommitMessage(metadata: unknown): string {
  return `Poracode checkpoint\n\n${JSON.stringify(metadata)}\n`;
}

function buildCheckpointCommitInput(
  tree: string,
  head: string | null,
  metadata: unknown,
): { args: string[]; input: string } {
  return {
    args: ["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"],
    input: buildCheckpointCommitMessage(metadata),
  };
}

function nativeGitHelperTargetId(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (platform === "darwin") return "darwin-universal";
  if (platform === "win32") {
    return arch === "x64" || arch === "arm64" ? `win32-${arch}` : undefined;
  }
  if (platform === "linux") {
    return arch === "x64" || arch === "arm64" ? `linux-${arch}` : undefined;
  }
  return undefined;
}

let helperProc: ChildProcessByStdio<Writable, Readable, null> | null = null;
let helperReqId = 1;
const helperPending = new Map<
  number,
  { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
>();
let helperStdoutBuffer = "";
let stopping = false;
const children = new Map<ChildProcess, Promise<void>>();

function trackChild(child: ChildProcess): void {
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      children.delete(child);
      resolve();
    });
  });
  children.set(child, closed);
}

function ensureRunning(): void {
  if (stopping) throw new Error("Checkpoint benchmark is stopping");
}

async function waitForClose(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function queryNativeCheckpoint(args: {
  rootPath: string;
  refName: string;
  message: string;
  timeoutMs: number;
}): Promise<{ commit: string; tree: string } | null> {
  ensureRunning();
  const target = nativeGitHelperTargetId();
  const exe = process.platform === "win32" ? "poracode-git-helper.exe" : "poracode-git-helper";
  const bin =
    process.env.PORACODE_GIT_HELPER_BIN?.trim() ||
    (target
      ? resolvePath(process.cwd(), "resources/wsl-helpers/git-helper", target, exe)
      : undefined);
  if (!bin || !existsSync(bin)) return null;
  if (!helperProc || helperProc.exitCode !== null || helperProc.killed) {
    const child = spawn(bin, ["--serve-v3"], {
      env: gitEnv,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    trackChild(child);
    helperProc = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      helperStdoutBuffer += chunk;
      for (;;) {
        const idx = helperStdoutBuffer.indexOf("\n");
        if (idx === -1) break;
        const line = helperStdoutBuffer.slice(0, idx).trim();
        helperStdoutBuffer = helperStdoutBuffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number } & Record<string, unknown>;
        const id = msg.id;
        const entry = typeof id === "number" ? helperPending.get(id) : undefined;
        if (entry && typeof id === "number") {
          helperPending.delete(id);
          entry.resolve(msg);
        }
      }
    });
    child.on("close", (code) => {
      helperProc = null;
      for (const [, p] of helperPending) p.reject(new Error(`git-helper exited ${code}`));
      helperPending.clear();
    });
  }
  const id = helperReqId++;
  const res = await new Promise<Record<string, unknown>>((resFn, rejFn) => {
    const timer = setTimeout(() => {
      helperPending.delete(id);
      rejFn(new Error("git-helper checkpoint timed out"));
    }, args.timeoutMs);
    helperPending.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resFn(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        rejFn(err);
      },
    });
    helperProc!.stdin.write(
      `${JSON.stringify({
        protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
        id,
        kind: "checkpoint",
        rootPath: args.rootPath,
        refName: args.refName,
        message: args.message,
        timeoutMs: args.timeoutMs,
      })}\n`,
    );
  });
  if (res.error) throw new Error(JSON.stringify(res.error));
  return typeof res.commit === "string" && typeof res.tree === "string"
    ? { commit: res.commit, tree: res.tree }
    : null;
}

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
  ensureRunning();
  const operation = execFileAsync("git", withQuotePathDisabled(args), {
    cwd,
    env: { ...gitEnv, ...env },
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  trackChild(operation.child);
  const { stdout } = await operation;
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

/** Original multi-process checkpoint sequence, including the same ref update as the helper. */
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
      ref: CHECKPOINT_REF,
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
    const commitId = commit.trim();
    await git(repoRoot, ["update-ref", CHECKPOINT_REF, commitId]);
    return { commit: commitId, tree };
  } finally {
    if (!stopping) rmSync(tempIndex, { force: true });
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
  ensureRunning();
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      "git",
      withQuotePathDisabled(args),
      {
        cwd: repoRoot,
        env: {
          ...gitEnv,
          GIT_INDEX_FILE: tempIndex,
          LC_ALL: "C",
          ...extraEnv,
        },
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    trackChild(child);
    child.stdin?.end(input);
  });
}

afterAll(async () => {
  stopping = true;
  const active = [...children];
  await Promise.all(
    active.map(async ([child, closed]) => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child !== helperProc && !child.killed) {
          // Keep the child process handle open while taskkill uses its PID.
          spawnSync(
            join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
            ["/PID", String(child.pid), "/T", "/F"],
            { stdio: "ignore", windowsHide: true, timeout: 3_000 },
          );
        }
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
      if (!(await waitForClose(closed, 5_000))) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (!(await waitForClose(closed, 1_000))) {
          throw new Error("Checkpoint child did not close");
        }
      }
    }),
  );
  helperProc = null;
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

    // Rotate the order so filesystem and object caches are shared across all
    // paths. Every path writes the same tree and updates the same ref.
    const legacy: number[] = [];
    const seededSamples: number[] = [];
    const helper: number[] = [];
    const paths = [
      { samples: legacy, capture: (id: number) => checkpointSequence(id, false) },
      { samples: seededSamples, capture: (id: number) => checkpointSequence(id, true) },
      { samples: helper, capture: nativeCheckpoint },
    ];
    let run = 3000;
    for (let round = 0; round < runs; round += 1) {
      for (let offset = 0; offset < paths.length; offset += 1) {
        const { samples, capture } = paths[(round + offset) % paths.length]!;
        const start = performance.now();
        const result = await capture(run++);
        samples.push(performance.now() - start);
        expect(result.tree).toBe(baseline.tree);
        expect((await git(repoRoot, ["rev-parse", `${CHECKPOINT_REF}^{commit}`])).trim()).toBe(
          result.commit,
        );
        expect((await git(repoRoot, ["rev-parse", `${result.commit}^`])).trim()).toBe(headBefore);
      }
    }
    const legacyTiming = stats(legacy);
    const seededTiming = stats(seededSamples);
    const helperTiming = stats(helper);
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
