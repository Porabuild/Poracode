import { describe, expect, it } from "vitest";
import {
  browseHostDirectoryResultSchema,
  detectSetupScriptResultSchema,
  ghCheckAvailableResultSchema,
  ghGetPrForBranchResultSchema,
  ghGetPrDetailsResultSchema,
  ghMergePrPayloadSchema,
  ghMergePrAtHeadPayloadSchema,
  gitCommitResultSchema,
  gitProjectSnapshotResultSchema,
  importSkillsResultSchema,
  mcpOauthBeginResultSchema,
  mcpProbeResultSchema,
  prDataSchema,
  readAbsoluteFileResultSchema,
  readExternalFileResultSchema,
  readProjectFileResultSchema,
  skillScanResultSchema,
} from "../../contracts";
import {
  subAgentSubscribePayloadSchema,
  subAgentSubscribeResultSchema,
  workflowGetRunResultSchema,
} from "../../ipc/schemas";
import { omittedResultSchema, remoteProcedureCallEnvelopeSchema } from "../../ipc/resultCodec";

describe("remote procedure result fixtures", () => {
  it("preserves file sizes and accepts older hosts that omit them", () => {
    for (const schema of [
      readAbsoluteFileResultSchema,
      readExternalFileResultSchema,
      readProjectFileResultSchema,
    ]) {
      const file = { path: "large.txt", status: "too_large", modifiedAtMs: 1.25 };
      expect(schema.parse(file)).not.toHaveProperty("sizeBytes");
      expect(schema.parse({ ...file, sizeBytes: 32_000_000 }).sizeBytes).toBe(32_000_000);
      expect(schema.safeParse({ ...file, sizeBytes: -1 }).success).toBe(false);
    }
  });

  it("preserves previous merge payloads and requires the guard on the distinct internal operation", () => {
    const previous = {
      projectLocation: { kind: "posix", path: "/repo" },
      prNumber: 12,
      method: "squash",
      admin: false,
    };
    expect(ghMergePrPayloadSchema.parse(previous)).toEqual(previous);
    expect(
      ghMergePrAtHeadPayloadSchema.parse({ ...previous, expectedHeadSha: "a".repeat(40) })
        .expectedHeadSha,
    ).toBe("a".repeat(40));
    expect(
      ghMergePrAtHeadPayloadSchema.parse({ ...previous, expectedHeadSha: "A".repeat(40) })
        .expectedHeadSha,
    ).toBe("A".repeat(40));
    expect(
      ghMergePrAtHeadPayloadSchema.safeParse({ ...previous, expectedHeadSha: "--admin" }).success,
    ).toBe(false);
    expect(ghMergePrAtHeadPayloadSchema.safeParse(previous).success).toBe(false);
  });

  it("accepts the previous details-only PR result and the additive core state", () => {
    const previous = {
      details: {
        number: 12,
        title: "Fix",
        body: "",
        baseBranch: "main",
        headBranch: "feature",
        additions: 0,
        deletions: 0,
        changedFiles: 0,
        commits: [],
        comments: [],
        reviews: [],
        checks: [],
      },
    };
    expect(ghGetPrDetailsResultSchema.parse(previous)).toEqual(previous);
    const current = {
      ...previous,
      pr: {
        number: 12,
        title: "Fix",
        state: "merged",
        url: "https://github.com/acme/app/pull/12",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-10-15T12:00:00Z",
      },
    };
    expect(ghGetPrDetailsResultSchema.parse(current)).toEqual(current);
    for (const isInMergeQueue of [false, true]) {
      const withQueue = { ...current, isMergeQueueEnabled: true, isInMergeQueue };
      expect(ghGetPrDetailsResultSchema.parse(withQueue)).toEqual(withQueue);
    }
  });

  it("validates representative handler-shaped results", () => {
    expect(gitCommitResultSchema.parse({ hash: "abc123", message: "fix: parse" }).hash).toBe(
      "abc123",
    );
    expect(
      gitProjectSnapshotResultSchema.parse({
        status: null,
        branches: null,
        worktrees: null,
        ghAvailable: null,
      }).status,
    ).toBeNull();
    expect(ghCheckAvailableResultSchema.parse({ available: true }).available).toBe(true);
    expect(ghGetPrForBranchResultSchema.parse(null)).toBeNull();
    expect(
      prDataSchema.parse({
        number: 12,
        state: "open",
        title: "Ship remote contract",
        url: "https://github.com/acme/app/pull/12",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-08-12T00:00:00.000Z",
      }).number,
    ).toBe(12);
    expect(
      browseHostDirectoryResultSchema.parse({
        path: "/Users/dev",
        parentPath: "/Users",
        homePath: "/Users/dev",
        entries: [{ name: "src", path: "/Users/dev/src", type: "directory" }],
        truncated: false,
      }).parentPath,
    ).toBe("/Users");
    expect(
      readProjectFileResultSchema.parse({
        path: "README.md",
        status: "ready",
        modifiedAtMs: 1,
        content: "# hi",
        lineEnding: "lf",
      }).status,
    ).toBe("ready");
    expect(detectSetupScriptResultSchema.parse({}).setupScript).toBeUndefined();
    expect(
      skillScanResultSchema.parse({
        skills: [],
        effectiveSkillIds: [],
        invocation: null,
        issues: [],
        canLinkToGlobal: false,
      }).invocation,
    ).toBeNull();
    expect(importSkillsResultSchema.parse({ imported: [] }).imported).toEqual([]);
    expect(
      mcpProbeResultSchema.parse({
        status: "available",
        latencyMs: 12,
        environment: { runtime: "host", projectScoped: false },
        toolCount: 2,
      }).status,
    ).toBe("available");
    expect(mcpOauthBeginResultSchema.parse({ status: "authorized" }).status).toBe("authorized");
    expect(workflowGetRunResultSchema.parse({ run: null }).run).toBeNull();
    expect(subAgentSubscribeResultSchema.parse({ history: [] }).history).toEqual([]);
  });

  it("accepts legacy and viewer-leased subagent subscription shapes", () => {
    const legacyRequest = { threadId: "thread-1", parentItemId: "agent-1" };
    expect(subAgentSubscribePayloadSchema.parse(legacyRequest)).toEqual(legacyRequest);

    const viewerId = "11111111-1111-4111-8111-111111111111";
    expect(subAgentSubscribePayloadSchema.parse({ ...legacyRequest, viewerId })).toMatchObject({
      viewerId,
    });
    expect(
      subAgentSubscribePayloadSchema.safeParse({ ...legacyRequest, viewerId: "not-a-uuid" })
        .success,
    ).toBe(false);

    expect(subAgentSubscribeResultSchema.parse({ history: [] })).toEqual({ history: [] });
    expect(subAgentSubscribeResultSchema.parse({ history: [], leaseMs: 90_000 })).toMatchObject({
      leaseMs: 90_000,
    });
    expect(subAgentSubscribeResultSchema.safeParse({ history: [], leaseMs: 0 }).success).toBe(
      false,
    );
  });

  it("rejects missing-vs-null and invalid enum/number mutations", () => {
    expect(ghGetPrForBranchResultSchema.safeParse(undefined).success).toBe(false);
    expect(
      prDataSchema.safeParse({
        number: 12,
        state: "OPEN",
        title: "x",
        url: "https://example.com",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-08-12T00:00:00.000Z",
      }).success,
    ).toBe(false);
    expect(
      gitCommitResultSchema.safeParse({ hash: "abc", message: "m", stashReapplied: null }).success,
    ).toBe(false);
    expect(
      readProjectFileResultSchema.parse({
        path: "a",
        status: "ready",
        modifiedAtMs: 1.25,
      }).modifiedAtMs,
    ).toBe(1.25);
    expect(
      readProjectFileResultSchema.safeParse({
        path: "a",
        status: "ready",
        modifiedAtMs: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);
    expect(
      readProjectFileResultSchema.safeParse({
        path: "a",
        status: "ready",
        modifiedAtMs: -1,
      }).success,
    ).toBe(false);
    const voidEnvelope = remoteProcedureCallEnvelopeSchema(omittedResultSchema);
    expect(voidEnvelope.safeParse({ result: null }).success).toBe(false);
    expect(JSON.parse(JSON.stringify({ result: undefined }))).toEqual({});
  });
});
