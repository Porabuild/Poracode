import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { threadSchema, startThreadPayloadSchema } from "../../../src/shared/contracts/thread";
import { remoteEnvironmentDescriptorSchema } from "../../../src/shared/remote/protocol";

const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/workspace-grant-read-projections.json", import.meta.url),
    "utf8",
  ),
) as {
  valid: { id: string; thread: Record<string, unknown> }[];
  invalid: { id: string; fields: Record<string, unknown> }[];
};
const legacy = fixture.valid[0]!.thread;

const expectedIssues: Record<
  string,
  { code: string; path: (string | number)[]; discriminator?: string }[]
> = {
  "null-roots": [{ code: "invalid_type", path: ["additionalDirectories"] }],
  "object-roots": [{ code: "invalid_type", path: ["additionalDirectories"] }],
  "null-location": [{ code: "invalid_type", path: ["additionalDirectories", 0] }],
  "unknown-kind": [
    {
      code: "invalid_union",
      path: ["additionalDirectories", 0, "kind"],
      discriminator: "kind",
    },
  ],
  "empty-path": [{ code: "too_small", path: ["additionalDirectories", 0, "path"] }],
  "numeric-path": [{ code: "invalid_type", path: ["additionalDirectories", 0, "path"] }],
  "missing-wsl-unc": [{ code: "invalid_type", path: ["additionalDirectories", 0, "uncPath"] }],
  "null-host-id": [{ code: "invalid_type", path: ["additionalDirectories", 0, "remoteServerId"] }],
  "empty-host-id": [{ code: "too_small", path: ["additionalDirectories", 0, "remoteServerId"] }],
  "null-revision": [{ code: "invalid_type", path: ["workspaceGrantRevision"] }],
  "negative-revision": [{ code: "too_small", path: ["workspaceGrantRevision"] }],
  "fractional-revision": [{ code: "invalid_type", path: ["workspaceGrantRevision"] }],
  "unsafe-revision": [
    { code: "too_big", path: ["workspaceGrantRevision"] },
    { code: "too_big", path: ["workspaceGrantRevision"] },
  ],
  "string-revision": [{ code: "invalid_type", path: ["workspaceGrantRevision"] }],
  "bool-revision": [{ code: "invalid_type", path: ["workspaceGrantRevision"] }],
};

describe("readonly workspace grant projections", () => {
  it.each(fixture.valid)("retains $id without inferring absent authorization", ({ thread }) => {
    const parsed = threadSchema.parse(thread);
    expect(parsed.additionalDirectories).toEqual(thread.additionalDirectories);
    expect(parsed.workspaceGrantRevision).toEqual(thread.workspaceGrantRevision);
    expect(threadSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it.each(fixture.invalid)("rejects malformed present $id", ({ id, fields }) => {
    const expected = expectedIssues[id];
    if (!expected) throw new Error(`missing pinned diagnostics for fixture ${id}`);
    const parsed = threadSchema.safeParse({ ...legacy, ...fields });
    expect(
      parsed.error?.issues.map((issue) => ({
        code: issue.code,
        path: issue.path,
        ...(issue.code === "invalid_union" ? { discriminator: issue.discriminator } : {}),
      })),
    ).toEqual(expected);
  });

  it("enforces entry and source execution-path limits before deduplication", () => {
    const parse = (additionalDirectories: unknown[]) =>
      threadSchema.safeParse({ ...legacy, additionalDirectories });
    const root = { kind: "posix", path: "/root" };
    expect(parse(Array(16).fill(root)).success).toBe(true);
    expect(parse(Array(17).fill(root)).success).toBe(false);
    expect(parse([{ ...root, path: "😀".repeat(4_096) }]).success).toBe(true);
    expect(parse([{ ...root, path: "x".repeat(4_097) }]).success).toBe(false);
    // Public read projection carries structural bounds only. The host separately
    // enforces the aggregate authorization budget; readers do not infer grants.
    expect(parse(Array(16).fill({ ...root, path: "x".repeat(4_096) })).success).toBe(true);
  });

  it("does not expose saved read fields as a launch input or grant capability", () => {
    expect(Object.keys(startThreadPayloadSchema.shape)).not.toContain("additionalDirectories");
    expect(Object.keys(startThreadPayloadSchema.shape)).not.toContain("workspaceGrantRevision");
    const capabilities = remoteEnvironmentDescriptorSchema.shape.capabilities.unwrap();
    expect(Object.keys(capabilities.shape)).not.toContain("threadWorkspaceGrants");
  });
});
