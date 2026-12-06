import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { gitStatusResultSchema, type GitStatusResult } from "../contracts";
import { gitStatePatchSchema } from "../gitState";
import {
  gitProjectStateSchema,
  gitStateSnapshotWireSchema,
  gitTargetStateSchema,
} from "./contract/gitStateWire";
import { toRemoteThreadGitSummary } from "./gitSummaries";
import { remoteGitSummariesEventSchema, remoteThreadGitSummarySchema } from "./protocol/core";

/**
 * Compatibility boundary: `remoteFetchProblem` was added as an optional field to
 * `GitStatusResult` (git-state snapshot/patch statuses) and to the
 * `remote-git-summaries` item. Remote protocol version is unchanged, so an
 * old reader must tolerate it and a new reader must tolerate its absence.
 */

const problem = {
  remote: "origin",
  message: "fatal: unable to access",
  failedAt: "2026-12-06T10:00:00.000Z",
};

const baseStatus = {
  isRepo: true,
  branch: "main",
  tracking: "origin/main",
  hasRemote: true,
  remoteInfo: null,
  ahead: 2,
  behind: 1,
  staged: [],
  unstaged: [],
  totalInsertions: 3,
  totalDeletions: 1,
};

const baseSummary = {
  isRepo: true,
  branch: "main",
  totalInsertions: 3,
  totalDeletions: 1,
  ahead: 2,
  behind: 1,
  pr: null,
};

const oldPayloadStatus: GitStatusResult = { ...baseStatus };

// Frozen "previous release" readers: today's schemas minus the new field.
const oldStatusSchema = gitStatusResultSchema.omit({ remoteFetchProblem: true });
const oldSummarySchema = remoteThreadGitSummarySchema.omit({ remoteFetchProblem: true });
const oldTargetStateSchema = gitTargetStateSchema.extend({ status: oldStatusSchema.optional() });
const oldProjectStateSchema = gitProjectStateSchema.extend({ status: oldStatusSchema.optional() });
const oldSnapshotSchema = gitStateSnapshotWireSchema.extend({
  projects: z.record(z.string(), oldProjectStateSchema),
  targets: z.record(z.string(), oldTargetStateSchema),
});
const oldSummariesEventSchema = z.object({
  type: z.literal("remote-git-summaries"),
  summaries: z.record(z.string(), oldSummarySchema),
});

const refreshedAt = "2026-12-06T10:00:00.000Z";
const projectRef = { hostId: "h", projectId: "p" };

function snapshotWith(status: Record<string, unknown>) {
  return {
    revision: 1,
    projects: { pk: { ref: projectRef, status, refreshedAt } },
    targets: { tk: { ref: projectRef, status, refreshedAt } },
    pullRequests: {},
    pullRequestKeyByBranch: {},
    projectPullRequestLists: {},
  };
}

describe("remoteFetchProblem: old reader, new payload", () => {
  it("strips the field from a git-state snapshot status instead of rejecting", () => {
    const payload = snapshotWith({ ...baseStatus, remoteFetchProblem: problem });
    const parsed = oldSnapshotSchema.parse(payload);
    expect(parsed.targets.tk?.status).toMatchObject({ branch: "main", ahead: 2 });
    expect(parsed.targets.tk?.status).not.toHaveProperty("remoteFetchProblem");
    expect(parsed.projects.pk?.status).not.toHaveProperty("remoteFetchProblem");
  });

  it("strips the field from a git-state patch status (patch statuses ride in target/project states)", () => {
    const patch = {
      revision: 2,
      targets: {
        tk: {
          ref: projectRef,
          status: { ...baseStatus, remoteFetchProblem: problem },
          refreshedAt,
        },
      },
    };
    // The patch envelope is opaque to the schema, so an old reader accepts it unchanged.
    expect(gitStatePatchSchema.safeParse(patch).success).toBe(true);
    const target = oldTargetStateSchema.parse(patch.targets.tk);
    expect(target.status).toMatchObject({ branch: "main", ahead: 2, behind: 1 });
    expect(target.status).not.toHaveProperty("remoteFetchProblem");
  });

  it("strips the field from a remote-git-summaries item", () => {
    const parsed = oldSummarySchema.parse({ ...baseSummary, remoteFetchProblem: problem });
    expect(parsed).toEqual(baseSummary);
    const event = oldSummariesEventSchema.parse({
      type: "remote-git-summaries",
      summaries: { "thread-1": { ...baseSummary, remoteFetchProblem: problem } },
    });
    expect(event.summaries).toEqual({ "thread-1": baseSummary });
  });
});

describe("remoteFetchProblem: new reader, old payload", () => {
  it("parses status payloads without the field and projects none", () => {
    const parsed = gitStatusResultSchema.parse(baseStatus);
    expect(parsed).not.toHaveProperty("remoteFetchProblem");
    const snapshot = gitStateSnapshotWireSchema.parse(snapshotWith(baseStatus));
    expect(snapshot.targets.tk?.status).not.toHaveProperty("remoteFetchProblem");
    expect(snapshot.projects.pk?.status).not.toHaveProperty("remoteFetchProblem");
  });

  it("parses summary items without the field and the builder omits the key", () => {
    const parsed = remoteThreadGitSummarySchema.parse(baseSummary);
    expect(parsed).not.toHaveProperty("remoteFetchProblem");
    expect(
      remoteGitSummariesEventSchema.parse({
        type: "remote-git-summaries",
        summaries: { "thread-1": baseSummary },
      }).summaries["thread-1"],
    ).not.toHaveProperty("remoteFetchProblem");
    expect(toRemoteThreadGitSummary(oldPayloadStatus, null)).not.toHaveProperty(
      "remoteFetchProblem",
    );
  });

  it("round-trips the field on the new reader", () => {
    expect(
      remoteThreadGitSummarySchema.parse({ ...baseSummary, remoteFetchProblem: problem })
        .remoteFetchProblem,
    ).toEqual(problem);
    expect(
      gitStateSnapshotWireSchema.parse(snapshotWith({ ...baseStatus, remoteFetchProblem: problem }))
        .targets.tk?.status?.remoteFetchProblem,
    ).toEqual(problem);
  });
});

describe("remoteFetchProblem: generated remote-v3 JSON schema stays additive for native validators", () => {
  const bundle = JSON.parse(
    readFileSync(
      resolve(__dirname, "../../../protocol/remote/v3/generated/json-schema.bundle.json"),
      "utf8",
    ),
  ) as unknown;

  function ownersOfField(
    node: unknown,
    path: string,
    out: { path: string; owner: Record<string, unknown> }[],
  ) {
    if (Array.isArray(node)) {
      node.forEach((child, index) => ownersOfField(child, `${path}/${index}`, out));
    } else if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const properties = record.properties as Record<string, unknown> | undefined;
      if (properties && "remoteFetchProblem" in properties) out.push({ path, owner: record });
      for (const [key, child] of Object.entries(record))
        ownersOfField(child, `${path}/${key}`, out);
    }
  }

  it("never rejects unknown keys on a status or summary object that carries the field, and never requires it", () => {
    const owners: { path: string; owner: Record<string, unknown> }[] = [];
    ownersOfField(bundle, "", owners);
    // getGitStatus, git snapshot status, worktree status batch, shell snapshot and thread list summaries.
    expect(owners.length).toBeGreaterThanOrEqual(5);
    const violations: string[] = [];
    for (const { path, owner } of owners) {
      const field = (owner.properties as Record<string, Record<string, unknown>>)
        .remoteFetchProblem!;
      if (owner.additionalProperties === false) violations.push(`${path}: rejects unknown keys`);
      if (((owner.required as string[] | undefined) ?? []).includes("remoteFetchProblem")) {
        violations.push(`${path}: requires remoteFetchProblem`);
      }
      if (field.additionalProperties === false) violations.push(`${path}: problem is closed`);
    }
    expect(violations).toEqual([]);
  });
});
