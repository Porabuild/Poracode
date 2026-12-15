import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { GitService } from "./git";

it("stages literal paths together and reads committed history and ranges", async () => {
  const path = await mkdtemp(join(tmpdir(), "poracode-git-history-"));
  const projectLocation = {
    kind: process.platform === "win32" ? ("windows" as const) : ("posix" as const),
    path,
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: path, encoding: "utf8" },
    );
  try {
    git("init", "-q");
    const service = new GitService();
    expect((await service.getStatus(projectLocation)).headSha).toBe("(initial)");
    git("commit", "--allow-empty", "-qm", "root");
    const filePaths = ["a b", "a[1]"];
    for (const file of [...filePaths, "a1"]) await writeFile(join(path, file), "test\n");
    await service.stagePaths({ projectLocation, filePaths, unstage: false });
    expect(git("diff", "--cached", "--name-only").trim().split("\n")).toEqual(filePaths);
    await service.stagePaths({ projectLocation, filePaths, unstage: true });
    expect(git("diff", "--cached", "--name-only")).toBe("");
    await service.stagePaths({ projectLocation, filePaths, unstage: false });
    git("commit", "-qm", "second", "-m", "body");
    expect((await service.getStatus(projectLocation)).headSha).toBe(
      git("rev-parse", "HEAD").trim(),
    );
    const { commits } = await service.getLog({
      projectLocation,
      filePaths: [],
      maxCount: 2,
      includeBody: true,
    });
    expect(commits.map((c) => c.subject)).toEqual(["second", "root"]);
    expect(commits[0]?.body?.trim()).toBe("body");
    const range = await service.getRangeDiff({
      projectLocation,
      base: "HEAD^",
      head: "HEAD",
      mergeBase: true,
      filePaths: ["a[1]"],
      format: "names",
    });
    expect(range.diff.trim()).toBe("a[1]");
    const single = await service.getRangeDiff({
      projectLocation,
      commit: "HEAD",
      mergeBase: true,
      filePaths: [],
      format: "patch",
    });
    expect(single.diff).toContain("+test");
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});
