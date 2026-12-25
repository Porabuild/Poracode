import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "bun:test";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { RemoteClientError, type RemoteDesktopClient } from "@/shared/remote/client";
import { repositoryDetail } from "../../plugin/repositories";
import { resolveLaunchRepositories } from "./repositories";
import * as S from "./test-support";

const location = (path: string) => ({ kind: "posix", path });
const repository = (name: string, extra: Record<string, unknown> = {}) => ({
  id: name,
  name,
  location: location(`/work/${name}`),
  source: "found",
  submodule: false,
  state: "ready",
  hidden: false,
  ...extra,
});
const listed = (...repositories: unknown[]) => ({
  projectId: "project-1",
  layout: "folder",
  repositories,
});
const change = (path: string) => ({
  path,
  status: "M",
  staged: false,
  insertions: 1,
  deletions: 0,
});
const status = (branch: string, extra: Record<string, unknown> = {}) => ({
  isRepo: true,
  branch,
  tracking: "",
  hasRemote: false,
  remoteInfo: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [],
  totalInsertions: 0,
  totalDeletions: 0,
  ...extra,
});
const unsupported = () => new RemoteClientError("Not available.", 403, "git_procedure_not_allowed");

test("status lists each repository with its branch and changed files", async () => {
  const calls: [string, unknown][] = [];
  const client = S.promptClient({
    callRemoteProcedure: async (name: string, payload: Record<string, unknown>) => {
      calls.push([name, payload]);
      if (name === "listProjectRepositories")
        return listed(
          repository("api"),
          repository("web-app"),
          repository("design-tokens", { state: "missing" }),
          repository("old", { hidden: true }),
        );
      const path = (payload.projectLocation as { path: string }).path;
      if (path === "/work/web-app") throw new Error("Git failed.");
      return status("main", { staged: [change("a")], unstaged: [change("a"), change("b")] });
    },
  });
  const rows = await S.router(client).value.threadRepositories("ses_thread-1");
  expect(rows).toEqual([
    { name: "api", branch: "main", changedFiles: 2 },
    { name: "web-app" },
    { name: "design-tokens" },
  ]);
  expect(rows!.map(repositoryDetail)).toEqual([
    "main · 2 changed files",
    "unavailable",
    "unavailable",
  ]);
  expect(calls.filter(([name]) => name === "getGitStatus")).toHaveLength(2);
});

test("a thread folder lists its own repositories", async () => {
  const worktree = (name: string) => ({
    repositoryId: name,
    name,
    location: location(`/trees/fix/${name}`),
    branch: "fix",
    createdByUs: true,
    state: "ready",
  });
  const asked: unknown[] = [];
  const client = S.promptClient({
    boundedThreadListPage: async () => ({
      page: { threads: [{ ...S.promptFixture.thread, worktreePath: "/trees/fix" }] },
    }),
    callRemoteProcedure: async (name: string, payload: unknown) => {
      if (name === "getGitStatus") return status("fix");
      asked.push([name, payload]);
      return [worktree("api"), worktree("web-app"), { ...worktree("acme"), repositoryId: "" }];
    },
  });
  // The repository at the project folder comes first.
  expect(await S.router(client).value.threadRepositories("ses_thread-1")).toEqual([
    { name: "acme", branch: "fix", changedFiles: 0 },
    { name: "api", branch: "fix", changedFiles: 0 },
    { name: "web-app", branch: "fix", changedFiles: 0 },
  ]);
  expect(asked).toEqual([
    ["listWorktreeRepositories", { projectId: "project-1", worktreePath: "/trees/fix" }],
  ]);
});

test("one repository or an older host shows no list; a failed read is an error", async () => {
  const rows = (answer: () => unknown) =>
    S.router(
      S.promptClient({ callRemoteProcedure: async () => answer() }),
    ).value.threadRepositories("ses_thread-1");
  expect(await rows(() => listed(repository("api")))).toBeUndefined();
  expect(
    await rows(() => {
      throw unsupported();
    }),
  ).toBeUndefined();
  expect(
    rows(() => {
      throw new Error("The folder could not be read.");
    }),
  ).rejects.toThrow("could not be read");
});

test("--repo is resolved against the host or refused", async () => {
  const resolve = (answer: () => unknown, project = S.titleProject) =>
    resolveLaunchRepositories(
      { callRemoteProcedure: async () => answer() } as unknown as RemoteDesktopClient,
      project,
      ["api@main", "web-app"],
    );
  const both = () => listed(repository("api"), repository("web-app"));
  expect(await resolve(both)).toEqual({
    projectId: "project-1",
    names: ["api", "web-app"],
    repositories: [{ repositoryId: "api", baseBranch: "main" }, { repositoryId: "web-app" }],
  });
  expect(
    resolve(() => {
      throw unsupported();
    }),
  ).rejects.toThrow("does not support --repo");
  expect(resolve(both, { ...S.titleProject, id: HOME_PROJECT_ID })).rejects.toThrow(
    "requires a project",
  );
});

test("the project's own repository is named first unless it only holds the others", async () => {
  const names = async (source: "added" | "found", ...values: string[]) => {
    const answer = {
      ...listed(
        repository("acme", { id: "", source: "root" }),
        repository("api", { source: "added" }),
        repository("web-app", { source }),
      ),
      layout: "superproject",
    };
    const choice = await resolveLaunchRepositories(
      { callRemoteProcedure: async () => answer } as unknown as RemoteDesktopClient,
      S.titleProject,
      values,
    );
    return choice.names;
  };
  expect(await names("added", "api")).toEqual(["acme", "api"]);
  expect(await names("added", "web-app", ".@dev", "api")).toEqual(["acme", "web-app", "api"]);
  expect(await names("added", "acme")).toEqual(["acme"]);
  expect(await names("found", "api", ".")).toEqual(["api"]);
  expect(await names("found", ".")).toEqual(["acme"]);
});

const launchRepositories = {
  projectId: "project-1",
  names: ["api"],
  repositories: [{ repositoryId: "api", baseBranch: "main" }],
};
async function firstPrompt(options: {
  start?: () => Promise<unknown>;
  launch?: typeof launchRepositories;
}) {
  const home = await mkdtemp(join(tmpdir(), "poracode-repositories-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const starts: Record<string, unknown>[] = [];
  const procedures: string[] = [];
  const client = S.promptClient({
    boundedThreadListPage: async () => ({
      page: {
        threads: starts.length
          ? [
              {
                ...S.startedThread,
                id: starts[0]!.threadId,
                worktreePath: "/trees/fix",
                worktreeBranch: "fix",
              },
            ]
          : [],
      },
    }),
    startNewThread: async (input: Record<string, unknown>) => {
      starts.push(input);
      return options.start?.() ?? { threadId: input.threadId };
    },
    callRemoteProcedure: async (name: string) => {
      procedures.push(name);
      return null;
    },
  });
  const { value } = S.router(client, home, undefined, undefined, {
    ...(options.launch ? { launchRepositories: options.launch } : {}),
  });
  const post = (path: string, body: unknown) =>
    value.handle(
      new Request(`http://poracode.invalid${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  await post("/api/session", {
    id: "ses_new",
    model: { providerID: "codex", id: "m1" },
    location: { directory: "C:/repo" },
  });
  const response = await post("/api/session/ses_new/prompt", { text: "Go" });
  return { response, start: starts[0]!, procedures };
}

test("a new thread carries the --repo choice and leaves its folder to the host", async () => {
  const chosen = await firstPrompt({ launch: launchRepositories });
  expect(chosen.response.status).toBe(200);
  expect(chosen.start.repositories).toEqual(launchRepositories.repositories);
  expect(chosen.start).not.toHaveProperty("worktreePath");
  expect(chosen.procedures).not.toContain("createFileCheckpoint");

  for (const launch of [undefined, { ...launchRepositories, projectId: "other" }]) {
    const plain = await firstPrompt({ ...(launch ? { launch } : {}) });
    expect(plain.response.status).toBe(200);
    expect(plain.start).not.toHaveProperty("repositories");
    expect(plain.procedures).toContain("createFileCheckpoint");
  }
});

test("a refused folder reaches the user as text", async () => {
  const { response } = await firstPrompt({
    launch: launchRepositories,
    start: async () => {
      throw new RemoteClientError("api has no branch main.", 400, "invalid_request");
    },
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ message: "api has no branch main." });
});
