import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { findCompatibleGitHelper } from "./git/gitHelperFixture";
import { setGitExecWorkerPathForTests } from "./git/gitExecWorkerClient";
import { ProjectWatcherClient } from "./projectWatcherClient";
import { ProjectWatcher } from "./projectWatcher";
import type { ProjectWatchScope } from "./projectWatcherProtocol";

let artifacts: string;
let helperBinaryPath: string;
let linkedWorktree: { root: string; main: string; metadata: string };
const fixtures: string[] = [];
const clients: ProjectWatcherClient[] = [];
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

// Shared fixture probe: helperVersion >= 0.6.0 and the current protocol. The
// real watcher suite skips when no already-built compatible helper exists;
// unit shards never invoke cargo.
const collectedHelper = findCompatibleGitHelper();
const helperSuiteAvailable = collectedHelper !== undefined;

beforeAll(() => {
  if (!helperSuiteAvailable) return;
  mkdirSync(resolve("tmp"), { recursive: true });
  artifacts = mkdtempSync(resolve("tmp/project-watcher-worker-"));
  // Prepare both checkouts before watching so registration involves no fixture writes.
  const root = join(artifacts, "linked");
  const main = join(artifacts, "linked-repository");
  const common = join(main, ".git");
  const metadata = join(common, "worktrees/topic");
  mkdirSync(root);
  mkdirSync(join(common, "refs/heads"), { recursive: true });
  mkdirSync(metadata, { recursive: true });
  writeFileSync(join(metadata, "commondir"), "../..\n");
  writeFileSync(join(metadata, "HEAD"), "ref: refs/heads/topic\n");
  writeFileSync(join(root, ".git"), `gitdir: ${metadata}\n`);
  linkedWorktree = { root, main, metadata };
  // Pin the shared resolver to the compatible helper the fixture selected so
  // ProjectWatcher's internal client cannot pick an ambient stale binary.
  helperBinaryPath = collectedHelper!;
  setGitExecWorkerPathForTests(helperBinaryPath);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((instance) => instance.dispose()));
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});
afterAll(() => {
  setGitExecWorkerPathForTests(undefined);
  if (artifacts) rmSync(artifacts, { recursive: true, force: true });
});

function fixture() {
  const path = mkdtempSync(join(artifacts, "fixture-"));
  fixtures.push(path);
  return path;
}
function client() {
  const instance = new ProjectWatcherClient({ nativeBinaryPath: helperBinaryPath });
  clients.push(instance);
  return instance;
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check() && Date.now() < deadline) await delay(20);
  expect(check()).toBe(true);
}

describe.skipIf(!helperSuiteAvailable)("native filesystem watcher", () => {
  it("resolves the real poracode-git-helper --watch-v3 binary", () => {
    expect(helperBinaryPath).toBeDefined();
    expect(helperBinaryPath).toBe(collectedHelper);
    expect(helperBinaryPath.replaceAll("\\", "/")).toContain("poracode-git-helper");
  });

  it("watches through the native helper by default", async () => {
    const root = fixture();
    const changes: ProjectWatchScope[] = [];
    const instance = client();
    const subscription = instance.watch(root, (scope) => changes.push(scope));
    await subscription.ready;
    writeFileSync(join(root, "immediate.ts"), "export {}\n");
    await until(() => changes.length > 0);
    expect(changes).toEqual(["worktree"]);
  });

  it("captures edits immediately after awaited public project and worktree registration", async () => {
    const root = fixture(),
      worktree = fixture();
    const changes: Array<[string, string | undefined]> = [];
    const watcher = new ProjectWatcher({
      onGitChanged: () => {},
      onTreeChanged: (id, path) => changes.push([id, path]),
    });
    try {
      await watcher.watch("project", {
        kind: process.platform === "win32" ? "windows" : "posix",
        path: root,
      });
      writeFileSync(join(root, "immediate.ts"), "export {}\n");
      await watcher.watchWorktrees("project", [worktree]);
      writeFileSync(join(worktree, "immediate.ts"), "export {}\n");
      await until(() => changes.length === 2);
      expect(changes).toEqual(
        expect.arrayContaining([
          ["project", undefined],
          ["project", worktree],
        ]),
      );
    } finally {
      await watcher.dispose();
    }
  });

  it("coalesces real changes in both scopes and isolates subscriptions and unwatch", async () => {
    const root = fixture(),
      other = fixture();
    for (const path of [
      "src",
      ".git/objects/aa",
      "node_modules/a",
      ".poracode/worktrees/topic/src",
    ])
      mkdirSync(join(root, path), { recursive: true });
    const instance = client();
    const changes: ProjectWatchScope[] = [],
      unrelated: ProjectWatchScope[] = [];
    const subscription = instance.watch(root, (scope) => changes.push(scope));
    const second = instance.watch(other, (scope) => unrelated.push(scope));
    await Promise.all([subscription.ready, second.ready]);
    for (let i = 0; i < 80; i++) {
      writeFileSync(join(root, "src", `file-${i}.ts`), "export {}\n");
      writeFileSync(join(root, ".git/index.lock"), String(i));
      writeFileSync(join(root, "node_modules/a", `file-${i}.js`), "noise");
      writeFileSync(join(root, ".poracode/worktrees/topic/src", `file-${i}.ts`), "noise");
    }
    writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/changed\n");
    await until(() => changes.length === 2);
    await delay(400);
    expect([...changes].sort()).toEqual(["git", "worktree"]);
    expect(unrelated).toEqual([]);
    subscription.unsubscribe();
    writeFileSync(join(root, "src/late.ts"), "late");
    await delay(450);
    expect([...changes].sort()).toEqual(["git", "worktree"]);
    writeFileSync(join(other, "active.ts"), "active");
    await until(() => unrelated.length > 0);
    expect(unrelated).toEqual(["worktree"]);
  });

  it("retains every Git scope when the native watcher receives an ignored-tree flood", async () => {
    const parent = fixture();
    const roots = Array.from({ length: 8 }, (_, index) => join(parent, `repo-${index}`));
    for (const root of roots) {
      for (const path of [
        "src",
        "node_modules/a",
        "native/a/target/debug",
        ".poracode/worktrees/topic/src",
        ".git",
      ]) {
        mkdirSync(join(root, path), { recursive: true });
      }
      for (let slot = 0; slot < 128; slot++) {
        for (const [path, extension] of [
          ["src", "ts"],
          ["node_modules/a", "js"],
          ["native/a/target/debug", "rmeta"],
          [".poracode/worktrees/topic/src", "ts"],
        ]) {
          writeFileSync(join(root, path!, `${slot}.${extension}`), "base\n");
        }
      }
      writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(root, ".git/index.lock"), "");
    }
    const instance = client();
    const changes = roots.map(() => new Set<ProjectWatchScope>());
    await Promise.all(
      roots.map((root, index) => instance.watch(root, (scope) => changes[index]!.add(scope)).ready),
    );
    await new Promise<void>((done, reject) => {
      execFile(
        process.execPath,
        [
          "-e",
          `
        const { appendFileSync, writeFileSync } = require('node:fs');
        const { join } = require('node:path');
        const roots = Array.from({length:8}, (_, index) => join(process.argv[1], 'repo-' + index));
        for (let iteration=0; iteration<600; iteration++) for (const root of roots) {
          const slot=iteration%128;
          for (const [path, ext] of [['src','ts'],['node_modules/a','js'],['native/a/target/debug','rmeta'],['.poracode/worktrees/topic/src','ts']]) appendFileSync(join(root,path,slot+'.'+ext),'x\\n');
          writeFileSync(join(root,'.git/index.lock'),String(iteration));
        }
        for(const root of roots) writeFileSync(join(root,'.git/HEAD'),'ref: refs/heads/changed\\n');
      `,
          parent,
        ],
        { windowsHide: true },
        (error) => (error ? reject(error) : done()),
      );
    });
    await expect
      .poll(() => changes.map((scopes) => [...scopes].sort()))
      .toEqual(roots.map(() => ["git", "worktree"]));
  });

  it("discovers .git created immediately after registration", async () => {
    const root = fixture();
    const head = join(root, ".git/HEAD");
    const initial = "ref: refs/heads/main\n";
    const instance = client();
    const rootChanges: ProjectWatchScope[] = [];
    const main = instance.watch(root, (scope) => rootChanges.push(scope));
    await main.ready;
    mkdirSync(join(root, ".git/refs/heads"), { recursive: true });
    writeFileSync(head, initial);
    await until(() => rootChanges.includes("git"));
    expect(readFileSync(head, "utf8")).toBe(initial);
  });

  it("follows linked worktree HEAD and common refs and ignores index locks", async ({
    onTestFailed,
    signal,
  }) => {
    const { root, main, metadata } = linkedWorktree;
    const head = join(metadata, "HEAD");
    const commonRef = join(main, ".git/refs/heads/main");
    const indexLock = join(metadata, "index.lock");
    const replacement = "ref: refs/heads/replacement\n";
    const changes: ProjectWatchScope[] = [];
    let phase = "linked HEAD";
    let target = head;
    let mainReady = false;
    let linkedReady = false;
    onTestFailed(() => {
      let contents: string | { readError: string };
      try {
        contents = readFileSync(target, "utf8");
      } catch (error) {
        contents = { readError: String(error) };
      }
      // Report a second error even when Vitest times out before until() can assert.
      throw new Error(
        `Linked worktree watch failed during ${phase}: ${JSON.stringify({
          target,
          contents,
          callbackScopes: changes,
          mainReady,
          linkedReady,
        })}`,
      );
    });

    const instance = client();
    await instance.watch(main, () => {}).ready;
    signal.throwIfAborted();
    mainReady = true;
    const subscription = instance.watch(root, (scope) => changes.push(scope));
    await subscription.ready;
    signal.throwIfAborted();
    linkedReady = true;
    writeFileSync(head, replacement);
    await until(() => changes.length > 0);
    signal.throwIfAborted();
    expect(changes).toEqual(["git"]);
    expect(readFileSync(head, "utf8")).toBe(replacement);
    changes.length = 0;
    phase = "common ref";
    target = commonRef;
    writeFileSync(commonRef, "new-ref\n");
    await until(() => changes.length > 0);
    signal.throwIfAborted();
    expect(changes).toEqual(["git"]);
    changes.length = 0;
    phase = "index lock";
    target = indexLock;
    writeFileSync(indexLock, "noise");
    await delay(450);
    expect(changes).toEqual([]);
  });
});
