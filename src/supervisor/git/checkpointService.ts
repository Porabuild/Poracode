import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { copyFile, rm } from "node:fs/promises";
import type {
  FileCheckpointChangedFile,
  FileCheckpointRecord,
  FileCheckpointTurn,
  ProjectLocation,
} from "@/shared/contracts";
import type { WslBridgeClient } from "../wsl/bridge/client";
import { execGit, removeWslPathViaBridge } from "./exec";
import { isNativeGitHelperActive, queryNativeCheckpoint } from "./gitNativeHelperClient";
import { GitProcessAdmissionError } from "./gitProcessAdmission";

/** Generous ceiling for one in-process checkpoint on a very large worktree. */
const CHECKPOINT_TIMEOUT_MS = 60_000;

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const REF_ROOT = "refs/poracode/checkpoints";
const LEGACY_REF_ROOT = "refs/lightcode/checkpoints";

type CheckpointMetadata = FileCheckpointRecord | FileCheckpointTurn;

/**
 * One `for-each-ref` returns every checkpoint's ref, object type, object and
 * message, so listing a thread spawns one git process instead of two per
 * checkpoint (about 84 ms each on Windows; 87 checkpoints took 7.3 s). `%00` is
 * a NUL, which a git message cannot contain.
 */
const LIST_FORMAT = "%(refname)%00%(objecttype)%00%(objectname)%00%(contents)%00";
const LIST_FIELDS = 4;

/** A listed ref with its commit and message, or just its name when it needs the per-ref read. */
type ListedRef = { ref: string; commit: string; body: string } | { ref: string };

/** Null when the output is not whole LIST_FIELDS-field records, so the caller can fall back. */
function parseListedRefs(output: string): ListedRef[] | null {
  const fields = output.split("\0");
  if (fields.length % LIST_FIELDS !== 1 || fields.at(-1)!.trim() !== "") return null;
  const listed: ListedRef[] = [];
  for (let offset = 0; offset + LIST_FIELDS < fields.length; offset += LIST_FIELDS) {
    const [ref, objectType, commit, body] = fields.slice(offset, offset + LIST_FIELDS) as [
      string,
      string,
      string,
      string,
    ];
    // A non-commit ref keeps the per-ref read, which peels it to a commit.
    listed.push(objectType === "commit" ? { ref: ref.trim(), commit, body } : { ref: ref.trim() });
  }
  return listed;
}

/**
 * Checkpoints are internal, never-published commits, so a repository without a
 * configured `user.name`/`user.email` must still be able to snapshot. These env
 * vars outrank config, so they are applied ONLY as a retry after git reports a
 * missing identity — a configured identity keeps authoring its own snapshots.
 */
export const CHECKPOINT_FALLBACK_IDENT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Poracode",
  GIT_AUTHOR_EMAIL: "checkpoints@poracode.local",
  GIT_COMMITTER_NAME: "Poracode",
  GIT_COMMITTER_EMAIL: "checkpoints@poracode.local",
};

const MISSING_IDENTITY_RE =
  /identity unknown|unable to auto-detect email|empty ident name|no name was given|no email was given/i;

export function isMissingGitIdentityError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const parts = [
    "message" in error ? String((error as { message: unknown }).message ?? "") : "",
    "stderr" in error ? String((error as { stderr: unknown }).stderr ?? "") : "",
  ];
  return parts.some((part) => MISSING_IDENTITY_RE.test(part));
}

export function buildCheckpointCommitMessage(metadata: unknown): string {
  return `Poracode checkpoint\n\n${JSON.stringify(metadata)}\n`;
}

export function buildCheckpointCommitInput(
  tree: string,
  head: string | null,
  metadata: unknown,
): { args: string[]; input: string } {
  return {
    args: ["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"],
    input: buildCheckpointCommitMessage(metadata),
  };
}

export class GitCheckpointService {
  private wslClient: WslBridgeClient | undefined;

  setWslClient(client: WslBridgeClient): void {
    this.wslClient = client;
  }

  async create(input: {
    threadId: string;
    checkpointItemId: string;
    projectLocation: ProjectLocation;
  }): Promise<FileCheckpointRecord> {
    return this.writeSnapshot(input.projectLocation, {
      threadId: input.threadId,
      checkpointItemId: input.checkpointItemId,
      capturedAt: new Date().toISOString(),
    });
  }

  async finalize(input: {
    threadId: string;
    checkpointItemId: string;
    baseCheckpointItemId: string;
    projectLocation: ProjectLocation;
  }): Promise<FileCheckpointTurn> {
    const base = await this.readCheckpoint(input.projectLocation, {
      threadId: input.threadId,
      checkpointItemId: input.baseCheckpointItemId,
    });
    const ref = checkpointRef(input.threadId, input.checkpointItemId);
    const baseRef = base.ref;
    await this.writeSnapshot(input.projectLocation, {
      threadId: input.threadId,
      checkpointItemId: input.checkpointItemId,
      capturedAt: new Date().toISOString(),
      baseCheckpointItemId: input.baseCheckpointItemId,
      baseRef,
      changedFiles: [],
    });
    const changedFiles = await changedFilesBetween(input.projectLocation, baseRef, ref);

    const snapshot = await this.writeSnapshot(input.projectLocation, {
      threadId: input.threadId,
      checkpointItemId: input.checkpointItemId,
      capturedAt: new Date().toISOString(),
      baseCheckpointItemId: input.baseCheckpointItemId,
      baseRef,
      changedFiles,
    });

    return {
      ...snapshot,
      baseCheckpointItemId: input.baseCheckpointItemId,
      baseRef: base.ref,
      changedFiles,
    };
  }

  async list(input: { threadId: string; projectLocation: ProjectLocation }): Promise<{
    checkpoints: FileCheckpointRecord[];
    turns: FileCheckpointTurn[];
  }> {
    const prefixes = [REF_ROOT, LEGACY_REF_ROOT].map(
      (root) => `${root}/${refSegment(input.threadId)}/`,
    );
    const listed =
      (await this.listBatched(input.projectLocation, prefixes)) ??
      (await this.listRefNames(input.projectLocation, prefixes));
    const checkpoints: FileCheckpointRecord[] = [];
    const turns: FileCheckpointTurn[] = [];

    for (const entry of listed) {
      const metadata = await this.metadataFor(input.projectLocation, entry);
      if (!metadata || metadata.threadId !== input.threadId) continue;
      checkpoints.push(metadata);
      if ("baseCheckpointItemId" in metadata) turns.push(metadata);
    }

    return { checkpoints, turns };
  }

  async restore(input: {
    threadId: string;
    checkpointItemId: string;
    projectLocation: ProjectLocation;
  }): Promise<void> {
    const checkpoint = await this.readCheckpoint(input.projectLocation, input);
    const ref = checkpoint.ref;
    await execGit(input.projectLocation, ["clean", "-fd"]);
    await execGit(input.projectLocation, ["read-tree", "--reset", "-u", ref]);
    if (await resolveHeadCommit(input.projectLocation)) {
      await execGit(input.projectLocation, ["reset", "--mixed", "--quiet", "HEAD"]);
    }
  }

  private async metadataFor(
    projectLocation: ProjectLocation,
    entry: ListedRef,
  ): Promise<CheckpointMetadata | null> {
    return "body" in entry
      ? parseCheckpointMetadata(entry.body, entry.ref, entry.commit)
      : this.readCheckpointMetadata(projectLocation, entry.ref);
  }

  /** Null when the batch cannot be used (it failed, e.g. oversized output, or is malformed). */
  private async listBatched(
    projectLocation: ProjectLocation,
    prefixes: readonly string[],
  ): Promise<ListedRef[] | null> {
    try {
      return parseListedRefs(
        await execGit(projectLocation, ["for-each-ref", `--format=${LIST_FORMAT}`, ...prefixes]),
      );
    } catch (error) {
      // An admission refusal is a typed overload signal; running more git processes
      // would only worsen it. Anything else (e.g. oversized output) takes the per-ref
      // path, which re-runs git, so a genuinely broken repository still throws there.
      if (error instanceof GitProcessAdmissionError) throw error;
      return null;
    }
  }

  private async listRefNames(
    projectLocation: ProjectLocation,
    prefixes: readonly string[],
  ): Promise<ListedRef[]> {
    const output = await execGit(projectLocation, [
      "for-each-ref",
      "--format=%(refname)",
      ...prefixes,
    ]);
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((ref) => ({ ref }));
  }

  private async readCheckpoint(
    projectLocation: ProjectLocation,
    input: { threadId: string; checkpointItemId: string },
  ): Promise<FileCheckpointRecord> {
    for (const root of [REF_ROOT, LEGACY_REF_ROOT]) {
      const ref = checkpointRef(input.threadId, input.checkpointItemId, root);
      const metadata = await this.readCheckpointMetadata(projectLocation, ref);
      if (metadata) return metadata;
    }
    throw new Error(`No file checkpoint exists for item ${input.checkpointItemId}.`);
  }

  private async writeSnapshot(
    projectLocation: ProjectLocation,
    metadata: Omit<FileCheckpointRecord, "ref" | "commit"> &
      Partial<Pick<FileCheckpointTurn, "baseCheckpointItemId" | "baseRef" | "changedFiles">>,
  ): Promise<FileCheckpointRecord> {
    const ref = checkpointRef(metadata.threadId, metadata.checkpointItemId);
    if (projectLocation.kind === "wsl") {
      if (!this.wslClient) {
        throw new Error("WSL bridge unavailable for checkpoint snapshot");
      }
      const { commit } = await this.wslClient.createGitCheckpointSnapshot(projectLocation, {
        ref,
        metadata: { ...metadata, ref },
      });
      return {
        threadId: metadata.threadId,
        checkpointItemId: metadata.checkpointItemId,
        ref,
        commit,
        capturedAt: metadata.capturedAt,
      };
    }

    // P2: one in-process helper request replaces the temporary index plus
    // read-tree/add -A/write-tree/commit-tree/update-ref subprocess chain.
    const checkpointMetadata = { ...metadata, ref };
    // The helper client imports the same exec module; unit suites mock execGit
    // to count subprocesses, so never let the real helper bypass that stub.
    if (!("mock" in execGit) && isNativeGitHelperActive()) {
      const native = await queryNativeCheckpoint({
        rootPath: projectLocation.path,
        refName: ref,
        message: buildCheckpointCommitMessage(checkpointMetadata),
        timeoutMs: CHECKPOINT_TIMEOUT_MS,
      });
      if (native) {
        return {
          threadId: metadata.threadId,
          checkpointItemId: metadata.checkpointItemId,
          ref,
          commit: native.commit,
          capturedAt: metadata.capturedAt,
        };
      }
    }

    await execGit(projectLocation, ["rev-parse", "--is-inside-work-tree"]);
    const { tempIndex, seeded } = await createTempIndexPath(projectLocation);
    try {
      const env = { GIT_INDEX_FILE: tempIndex };
      if (!seeded) {
        const baseTree = await resolveHeadTree(projectLocation);
        await execGit(projectLocation, ["read-tree", baseTree], { env });
      }
      // P2: when the real index was copied, `add -A` reuses its stat cache for
      // unchanged files instead of re-hashing the whole tree. The resulting
      // worktree tree is identical either way.
      await execGit(projectLocation, ["add", "-A", "--", "."], { env });
      const tree = (await execGit(projectLocation, ["write-tree"], { env })).trim();
      const head = await resolveHeadCommit(projectLocation);
      const commitInput = buildCheckpointCommitInput(tree, head, checkpointMetadata);
      const commit = (await commitCheckpointTree(projectLocation, commitInput, env)).trim();
      await execGit(projectLocation, ["update-ref", ref, commit]);
      return {
        threadId: metadata.threadId,
        checkpointItemId: metadata.checkpointItemId,
        ref,
        commit,
        capturedAt: metadata.capturedAt,
      };
    } finally {
      await removeTempIndex(projectLocation, tempIndex);
    }
  }

  private async readCheckpointMetadata(
    projectLocation: ProjectLocation,
    ref: string,
  ): Promise<CheckpointMetadata | null> {
    let commit: string;
    try {
      commit = (
        await execGit(projectLocation, ["rev-parse", "--verify", `${ref}^{commit}`])
      ).trim();
    } catch {
      return null;
    }
    const body = await execGit(projectLocation, ["log", "-1", "--format=%B", ref]);
    return parseCheckpointMetadata(body, ref, commit);
  }
}

function parseCheckpointMetadata(
  body: string,
  ref: string,
  commit: string,
): CheckpointMetadata | null {
  const jsonLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("{") && line.endsWith("}"));
  if (!jsonLine) return null;
  try {
    const parsed = JSON.parse(jsonLine) as CheckpointMetadata;
    return { ...parsed, ref, commit };
  } catch {
    return null;
  }
}

/**
 * Run `commit-tree`, retrying once with a fallback identity when the repository
 * (and the user's global config) provides none. Without the retry every
 * checkpoint fails with "Author identity unknown" on a fresh machine.
 */
async function commitCheckpointTree(
  projectLocation: ProjectLocation,
  commitInput: { args: string[]; input: string },
  env: Record<string, string>,
): Promise<string> {
  // Force English error text so isMissingGitIdentityError() can match it
  // regardless of the machine's system locale.
  const identityCheckEnv = { ...env, LC_ALL: "C" };
  try {
    return await execGit(projectLocation, commitInput.args, {
      env: identityCheckEnv,
      input: commitInput.input,
    });
  } catch (error) {
    if (!isMissingGitIdentityError(error) && !isMissingGitIdentityError((error as Error)?.cause)) {
      throw error;
    }
    return await execGit(projectLocation, commitInput.args, {
      env: { ...env, ...CHECKPOINT_FALLBACK_IDENT_ENV },
      input: commitInput.input,
    });
  }
}

async function resolveHeadTree(projectLocation: ProjectLocation): Promise<string> {
  try {
    return (await execGit(projectLocation, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
  } catch {
    return EMPTY_TREE;
  }
}

async function resolveHeadCommit(projectLocation: ProjectLocation): Promise<string | null> {
  try {
    return (await execGit(projectLocation, ["rev-parse", "--verify", "HEAD"])).trim();
  } catch {
    return null;
  }
}

async function createTempIndexPath(
  projectLocation: ProjectLocation,
): Promise<{ tempIndex: string; seeded: boolean }> {
  const indexPath = (
    await execGit(projectLocation, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).trim();
  const tempIndex = `${indexPath}.poracode-${randomUUID()}`;
  let seeded = false;
  try {
    // Seed the temporary index with the real one's stat cache. Without this,
    // `add -A` re-hashes every tracked file (the checkpoint's dominant cost).
    await copyFile(indexPath, tempIndex);
    seeded = true;
  } catch {
    // No index yet (or unreadable): fall back to read-tree.
  }
  return { tempIndex, seeded };
}

async function removeTempIndex(projectLocation: ProjectLocation, tempIndex: string): Promise<void> {
  if (projectLocation.kind === "wsl") {
    await removeWslPathViaBridge(projectLocation, tempIndex, { force: true });
    return;
  }
  const resolved = isAbsolute(tempIndex) ? tempIndex : join(projectLocation.path, tempIndex);
  await rm(resolved, { force: true });
}

async function changedFilesBetween(
  projectLocation: ProjectLocation,
  baseRef: string,
  targetRef: string,
): Promise<FileCheckpointChangedFile[]> {
  const output = await execGit(projectLocation, [
    "diff",
    "--name-status",
    "-M",
    baseRef,
    targetRef,
  ]);
  return output
    .split(/\r?\n/)
    .map((line) => parseNameStatusLine(line))
    .filter((file): file is FileCheckpointChangedFile => file !== null);
}

function parseNameStatusLine(line: string): FileCheckpointChangedFile | null {
  const parts = line.split("\t");
  const status = parts[0];
  if (!status) return null;
  if (status.startsWith("R") || status.startsWith("C")) {
    const oldPath = parts[1];
    const path = parts[2];
    return oldPath && path ? { status, oldPath, path } : null;
  }
  const path = parts[1];
  return path ? { status, path } : null;
}

function checkpointRef(threadId: string, checkpointItemId: string, root = REF_ROOT): string {
  return `${root}/${refSegment(threadId)}/${refSegment(checkpointItemId)}`;
}

function refSegment(value: string): string {
  return Buffer.from(value).toString("base64url");
}
