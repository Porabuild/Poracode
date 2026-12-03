import { describe, expect, it } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import {
  assertWorkspaceScopeUnchanged,
  snapshotWorkspaceScope,
  type ApprovedThreadWorkspaceScope,
} from "./workspaceScope";

const primary: ProjectLocation = { kind: "posix", path: "/repo", remoteServerId: "host" };
const scope = (): ApprovedThreadWorkspaceScope => ({
  primaryLocation: primary,
  additionalDirectories: [{ ...primary, path: "/extra" }],
  revision: 1,
});

const schemaError = (issues: unknown[]) => ({
  name: "ZodError",
  message: JSON.stringify(issues, null, 2),
});

const invalidList = { name: "Error", message: "Invalid approved workspace directory list." };

const invalidPath = {
  name: "Error",
  message: "Workspace locations must be absolute execution paths.",
};

const foreignEnvironment = {
  name: "Error",
  message: "Workspace directories must share the primary execution host and environment.",
};

describe("internal approved workspace snapshot", () => {
  describe("snapshotWorkspaceScope", () => {
    it.each<
      [
        string,
        { revision?: number; additionalDirectories?: unknown },
        { name: string; message: string },
      ]
    >([
      [
        "a negative revision",
        { revision: -1 },
        schemaError([
          {
            origin: "number",
            code: "too_small",
            minimum: 0,
            inclusive: true,
            path: [],
            message: "Too small: expected number to be >=0",
          },
        ]),
      ],
      [
        "a revision above the safe integer limit",
        { revision: Number.MAX_SAFE_INTEGER + 1 },
        schemaError([
          {
            code: "too_big",
            maximum: 9007199254740991,
            note: "Integers must be within the safe integer range.",
            origin: "int",
            inclusive: true,
            path: [],
            message: "Too big: expected int to be <=9007199254740991",
          },
          {
            origin: "number",
            code: "too_big",
            maximum: 9007199254740991,
            inclusive: true,
            path: [],
            message: "Too big: expected number to be <=9007199254740991",
          },
        ]),
      ],
      ["missing additional directories", { additionalDirectories: undefined }, invalidList],
      ["null additional directories", { additionalDirectories: null }, invalidList],
      [
        "seventeen directories",
        { additionalDirectories: Array.from({ length: 17 }, () => primary) },
        invalidList,
      ],
      [
        "a relative path",
        { additionalDirectories: [{ ...primary, path: "relative" }] },
        invalidPath,
      ],
      [
        "a path containing NUL",
        { additionalDirectories: [{ ...primary, path: "/bad\0path" }] },
        invalidPath,
      ],
      [
        "a path beyond the character limit",
        { additionalDirectories: [{ ...primary, path: "/" + "x".repeat(4096) }] },
        schemaError([
          {
            origin: "string",
            code: "too_big",
            maximum: 4096,
            inclusive: true,
            path: [0, "path"],
            message: "Too big: expected string to have <=4096 characters",
          },
        ]),
      ],
      [
        "directories beyond the serialized size limit",
        {
          additionalDirectories: Array.from({ length: 16 }, () => ({
            ...primary,
            path: "/" + "x".repeat(3000),
          })),
        },
        schemaError([
          {
            code: "custom",
            path: [],
            message: "Workspace directory selection exceeds serialized character limit",
          },
        ]),
      ],
      [
        "a local directory on a remote primary",
        { additionalDirectories: [{ kind: "posix", path: "/extra" }] },
        foreignEnvironment,
      ],
      [
        "a different remote host",
        { additionalDirectories: [{ ...primary, remoteServerId: "other" }] },
        foreignEnvironment,
      ],
      [
        "a different execution environment",
        { additionalDirectories: [{ kind: "windows", path: "C:\\extra", remoteServerId: "host" }] },
        foreignEnvironment,
      ],
    ])("%s", (_label, change, expected) => {
      expect(() =>
        snapshotWorkspaceScope({ ...scope(), ...change } as ApprovedThreadWorkspaceScope, primary),
      ).toThrow(expect.objectContaining({ name: expected.name, message: expected.message }));
    });

    it("keeps duplicate-primary intent nonempty for launch qualification", () => {
      expect(
        snapshotWorkspaceScope({ ...scope(), additionalDirectories: [primary] }, primary),
      ).toEqual({
        primaryLocation: { kind: "posix", path: "/repo", remoteServerId: "host" },
        additionalDirectories: [{ kind: "posix", path: "/repo", remoteServerId: "host" }],
        revision: 1,
      });
    });
  });

  it("snapshots normalized primary, metadata and entries without freezing caller objects", () => {
    const input = scope();
    const result = snapshotWorkspaceScope(input, primary);
    expect(result.primaryLocation).not.toBe(input.primaryLocation);
    expect(result.additionalDirectories).not.toBe(input.additionalDirectories);
    expect(result.additionalDirectories[0]).not.toBe(input.additionalDirectories[0]);
    expect(Object.isFrozen(result.primaryLocation)).toBe(true);
    expect(Object.isFrozen(result.additionalDirectories)).toBe(true);
    expect(Object.isFrozen(primary)).toBe(false);
    expect(() => snapshotWorkspaceScope(input, { ...primary, path: "/other" })).toThrow("primary");
  });

  it("validates WSL host mappings and distro identity before any resolution", () => {
    const location: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
    };
    const candidate = {
      primaryLocation: location,
      additionalDirectories: [
        { ...location, linuxPath: "/extra", uncPath: "\\\\wsl.localhost\\Ubuntu\\extra" },
      ],
      revision: 0,
    };
    expect(snapshotWorkspaceScope(candidate, location)).toEqual(candidate);
    expect(() =>
      snapshotWorkspaceScope(
        { ...candidate, additionalDirectories: [{ ...location, linuxPath: "/different" }] },
        location,
      ),
    ).toThrow("mapping");
    const foreign: ProjectLocation = {
      ...location,
      distro: "Debian",
      uncPath: "\\\\wsl.localhost\\Debian\\repo",
    };
    expect(() =>
      snapshotWorkspaceScope({ ...candidate, additionalDirectories: [foreign] }, location),
    ).toThrow("environment");
  });

  describe("assertWorkspaceScopeUnchanged", () => {
    const conflict =
      "Workspace scope conflicts with the owned runtime; replacement requires a host transaction.";

    const windowsScope = (path: string): ApprovedThreadWorkspaceScope => {
      const location = (dir: string): ProjectLocation => ({
        kind: "windows",
        path: dir,
        remoteServerId: "host",
      });
      return {
        primaryLocation: location(path),
        additionalDirectories: [location("C:\\extra")],
        revision: 0,
      };
    };

    it("accepts two undefined scopes", () => {
      expect(() => assertWorkspaceScopeUnchanged(undefined, undefined)).not.toThrow();
    });

    it("accepts identical separately-created scopes", () => {
      expect(() => assertWorkspaceScopeUnchanged(scope(), scope())).not.toThrow();
    });

    it("accepts Windows paths differing only in case", () => {
      expect(() =>
        assertWorkspaceScopeUnchanged(windowsScope("C:\\Repo"), windowsScope("C:\\repo")),
      ).not.toThrow();
    });

    it.each<
      [string, ApprovedThreadWorkspaceScope | undefined, ApprovedThreadWorkspaceScope | undefined]
    >([
      ["an owned scope against an absent request", scope(), undefined],
      ["an absent owned scope against a request", undefined, scope()],
      ["a different revision", scope(), { ...scope(), revision: 2 }],
      [
        "a different primary remote host",
        scope(),
        { ...scope(), primaryLocation: { ...primary, remoteServerId: "other" } },
      ],
      [
        "a different additional-directory remote host",
        scope(),
        {
          ...scope(),
          additionalDirectories: [{ ...primary, path: "/extra", remoteServerId: "other" }],
        },
      ],
      [
        "a different primary path",
        scope(),
        { ...scope(), primaryLocation: { ...primary, path: "/other" } },
      ],
      [
        "an added directory",
        scope(),
        {
          ...scope(),
          additionalDirectories: [...scope().additionalDirectories, { ...primary, path: "/third" }],
        },
      ],
      ["a removed directory", scope(), { ...scope(), additionalDirectories: [] }],
      [
        "swapped directory order",
        {
          ...scope(),
          additionalDirectories: [
            { ...primary, path: "/a" },
            { ...primary, path: "/b" },
          ],
        },
        {
          ...scope(),
          additionalDirectories: [
            { ...primary, path: "/b" },
            { ...primary, path: "/a" },
          ],
        },
      ],
    ])("rejects %s", (_label, current, requested) => {
      expect(() => assertWorkspaceScopeUnchanged(current, requested)).toThrow(new Error(conflict));
    });
  });
});
