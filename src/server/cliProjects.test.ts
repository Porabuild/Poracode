import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { parseProjectCli, runProjectCli } from "./cliProjects";
import { parseServerCliCommand } from "./cliParse";
import { cliCommandHelp } from "./cliHelp";
import { renderAdminResult } from "./cliAdminOutput";

it("parses project commands before owner discovery and preserves explicit targets", () => {
  expect(parseServerCliCommand(["projects", "add", "."])).toBe("admin");
  expect(parseServerCliCommand(["projects", "add", "--help"])).toBe("help");
  expect(parseProjectCli(["projects", "add", ".", "--name", " Saved ", "--json"])).toEqual({
    command: { action: "projects-add", path: resolve("."), name: "Saved" },
    json: true,
  });
  expect(parseProjectCli(["projects", "list"])).toEqual({
    command: { action: "projects-list", limit: 50 },
    json: false,
  });
  expect(parseProjectCli(["projects", "list", "--limit", "2", "--cursor", "opaque"])).toMatchObject(
    { command: { limit: 2, cursor: "opaque" } },
  );
  expect(cliCommandHelp("projects", "add")).toContain("local-admin v14");
});

const projectPositionalsError = {
  constructor: Error,
  message:
    "Specify one project ID for inspect, or an existing directory for add. Run projects --help.",
};
const projectLimitError = {
  constructor: Error,
  message: "Project page limit must be an integer from 1 to 100.",
};

const invalidProjectCases: readonly {
  description: string;
  args: readonly string[];
  expectedClass: typeof Error | typeof ZodError;
  expectedFields: Readonly<Record<string, unknown>>;
}[] = [
  {
    description: "unsupported remove",
    args: ["projects", "remove", "id"],
    expectedClass: Error,
    expectedFields: {
      constructor: Error,
      message: "Usage: poracode projects list|inspect|add. Run projects --help.",
    },
  },
  {
    description: "missing add path",
    args: ["projects", "add"],
    expectedClass: Error,
    expectedFields: projectPositionalsError,
  },
  {
    description: "empty add path",
    args: ["projects", "add", ""],
    expectedClass: Error,
    expectedFields: projectPositionalsError,
  },
  {
    description: "unexpected inspect token",
    args: ["projects", "inspect", "id", "extra"],
    expectedClass: Error,
    expectedFields: projectPositionalsError,
  },
  {
    description: "unexpected list token",
    args: ["projects", "list", "extra"],
    expectedClass: Error,
    expectedFields: projectPositionalsError,
  },
  {
    description: "zero limit",
    args: ["projects", "list", "--limit", "0"],
    expectedClass: Error,
    expectedFields: projectLimitError,
  },
  {
    description: "large limit",
    args: ["projects", "list", "--limit", "101"],
    expectedClass: ZodError,
    expectedFields: {
      issues: [
        { origin: "number", code: "too_big", maximum: 100, inclusive: true, path: ["limit"] },
      ],
    },
  },
  {
    description: "fractional limit",
    args: ["projects", "list", "--limit", "1.5"],
    expectedClass: Error,
    expectedFields: projectLimitError,
  },
  {
    description: "exponential limit",
    args: ["projects", "list", "--limit", "1e1"],
    expectedClass: Error,
    expectedFields: projectLimitError,
  },
  {
    description: "empty cursor",
    args: ["projects", "list", "--cursor", ""],
    expectedClass: ZodError,
    expectedFields: {
      issues: [
        { origin: "string", code: "too_small", minimum: 1, inclusive: true, path: ["cursor"] },
      ],
    },
  },
  {
    description: "blank name",
    args: ["projects", "add", ".", "--name", " "],
    expectedClass: ZodError,
    expectedFields: {
      issues: [
        { origin: "string", code: "too_small", minimum: 1, inclusive: true, path: ["name"] },
      ],
    },
  },
  {
    description: "inspect with name flag",
    args: ["projects", "inspect", "id", "--name", "new"],
    expectedClass: TypeError,
    expectedFields: {
      code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      message: expect.stringMatching(/^Unknown option '--name'\./),
    },
  },
];

describe("parseProjectCli", () => {
  it.each(invalidProjectCases)("$description", ({ args, expectedClass, expectedFields }) => {
    let thrown: unknown;
    try {
      parseProjectCli(args);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toBeInstanceOf(expectedClass);
    expect(thrown).toMatchObject(expectedFields);
  });
});

it("renders escaped project metadata and pagination while refusing private response fields", async () => {
  const project = {
    id: "saved-id",
    name: "Untrusted\u001b[31m",
    location: { kind: "posix" as const, path: "/repo" },
    disabled: false,
    createdAt: "2026-10-21T00:00:00Z",
  };
  const result = {
    formatVersion: 1,
    scope: "persisted-profile",
    projects: [project],
    nextCursor: "next",
  };
  const text = renderAdminResult({ action: "projects-list", limit: 2 }, result);
  expect(text).not.toContain("\u001b");
  expect(text).toContain("--limit 2 --cursor next");
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await runProjectCli(
      parseProjectCli(["projects", "list", "--json"])!,
      async () => async () => result,
    );
    expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toEqual(result);
    stdout.mockClear();
    await expect(
      runProjectCli(parseProjectCli(["projects", "list", "--json"])!, async () => async () => ({
        ...result,
        secret: "must-not-print",
      })),
    ).rejects.toThrow("Unrecognized key");
    expect(stdout).not.toHaveBeenCalled();
  } finally {
    stdout.mockRestore();
  }
});

it("does not print a mismatched inspected subject or oversized requested page", async () => {
  const project = {
    id: "other-project",
    name: "Other",
    location: { kind: "posix", path: "/repo" },
    disabled: false,
    createdAt: "2026-10-21T00:00:00Z",
  };
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await expect(
      runProjectCli(
        parseProjectCli(["projects", "inspect", "selected", "--json"])!,
        async () => async () => ({ formatVersion: 1, scope: "persisted-profile", project }),
      ),
    ).rejects.toThrow("different project");
    await expect(
      runProjectCli(
        parseProjectCli(["projects", "list", "--limit", "1", "--json"])!,
        async () => async () => ({
          formatVersion: 1,
          scope: "persisted-profile",
          projects: [project, project],
          nextCursor: null,
        }),
      ),
    ).rejects.toThrow("more projects");
    expect(stdout).not.toHaveBeenCalled();
  } finally {
    stdout.mockRestore();
  }
});
