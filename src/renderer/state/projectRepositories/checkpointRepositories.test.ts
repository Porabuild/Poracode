import { describe, expect, it } from "vitest";
import type { FileCheckpointChangedFile, FileCheckpointTurn } from "@/shared/contracts";
import { testRepository } from "@/renderer/testUtils/repositories";
import { filesChangedSince, groupChangedFiles } from "./checkpointRepositories";

const file = (path: string, repositoryId?: string): FileCheckpointChangedFile => ({
  path,
  status: "M",
  ...(repositoryId ? { repositoryId } : {}),
});
const turn = (baseCheckpointItemId: string, changedFiles: FileCheckpointChangedFile[]) =>
  ({ baseCheckpointItemId, changedFiles }) as FileCheckpointTurn;

describe("groupChangedFiles", () => {
  it("keeps the same path apart per repository, in the project's order", () => {
    const groups = groupChangedFiles(
      [file("a.ts", "web-app"), file("a.ts", "api"), file("a.ts"), file("a.ts", "api")],
      [testRepository(""), testRepository("api"), testRepository("web-app")],
      "acme-workspace",
    );
    expect(groups.map((group) => [group.name, group.files.length])).toEqual([
      ["acme-workspace", 1],
      ["api", 1],
      ["web-app", 1],
    ]);
  });

  it("still names a repository that left the project", () => {
    expect(groupChangedFiles([file("a.ts", "old")], [], "acme-workspace")[0]?.name).toBe("old");
  });
});

it("collects only the files of the turns a rewind undoes", () => {
  const turns = {
    one: turn("c1", [file("before.ts", "api")]),
    two: turn("c2", [file("a.ts", "api")]),
    three: turn("c3", [file("b.ts", "web-app")]),
  };
  const items = ["c1", "m1", "c2", "m2", "c3"];
  expect(filesChangedSince(items, turns, "c2").map((entry) => entry.path)).toEqual([
    "a.ts",
    "b.ts",
  ]);
  expect(filesChangedSince(items, turns, "gone")).toEqual([]);
});
