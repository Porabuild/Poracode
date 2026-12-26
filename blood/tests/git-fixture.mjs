import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
export async function makeRepository({ dir, env }) {
  const repository = join(dir, "garden");
  const worktree = join(dir, "linked");
  const filename = "design notes.md";
  await mkdir(repository);
  const git = (...args) =>
    execFileSync("git", args, { cwd: repository, env, encoding: "utf8" }).trim();
  git("init", "-b", "main", "--quiet");
  git("config", "--local", "user.name", "Example");
  git("config", "--local", "user.email", "example@invalid.test");
  git("config", "--local", "core.autocrlf", "false");
  await writeFile(join(repository, filename), "# Garden\nOriginal\n");
  git("add", filename);
  git("commit", "-qm", "Create a garden");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(repository, filename), "# Garden\nCafé 🌱\n");
  return { repository, worktree, filename, git, base };
}
