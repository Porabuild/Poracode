import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { pullRequestScope } from "./ci-change-scope.mjs";
import { matchingPrRun, previousPrRun } from "./ci-pr-evidence.mjs";

const repository = "owner/repo";
const repo = { full_name: repository };
const before = "a".repeat(40);
const after = "b".repeat(40);
const tree = "c".repeat(40);
const head = "d".repeat(40);
const context = { repository, before, after, tree, workflow: "native-ci" };
const success = { status: "completed", conclusion: "success" };
const workflow = parse(
  readFileSync(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
);

function fixture() {
  const pull = {
    merged_at: "2026-12-12T02:42:29Z",
    merge_commit_sha: after,
    number: 1611,
    base: { ref: "master", repo },
    head: { sha: head, repo },
  };
  const run = {
    ...success,
    id: 42,
    run_number: 100,
    run_attempt: 2,
    repository: repo,
    head_repository: repo,
    event: "pull_request",
    path: ".github/workflows/native-ci.yml",
    head_sha: head,
  };
  const step = { ...success, name: `Require native build evidence #1611 ${before} ${tree}` };
  const gate = { ...success, name: workflow.jobs.native_gate.name, head_sha: head, steps: [step] };
  const pulls = [pull];
  const runs = { total_count: 1, workflow_runs: [run] };
  const jobs = { total_count: 1, jobs: [gate] };
  const request = (path) => {
    if (path === `commits/${after}/pulls`) return pulls;
    if (
      path ===
      `actions/workflows/native-ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`
    )
      return runs;
    assert.equal(path, "actions/runs/42/attempts/2/jobs?per_page=100");
    return jobs;
  };
  return { pulls, pull, runs, run, jobs, gate, step, request };
}

void test("only the merged PR's latest successful native gate qualifies an identical base and tree", async () => {
  const { request } = fixture();
  assert.equal(await matchingPrRun(context, request), 42);
  const name = workflow.jobs.native_gate.steps[0].name;
  assert.ok(name.startsWith("Require native build evidence "));
  assert.ok(
    name.includes(
      "format('#{0} {1} {2}', github.event.pull_request.number, github.event.pull_request.base.sha, needs.changes.outputs.tree)",
    ),
  );
  assert.equal(workflow.jobs.changes.outputs.tree, "${{ steps.scope.outputs.tree }}");
  assert.equal(
    workflow.jobs.changes.steps.find((s) => s.id === "scope").env.CI_WORKFLOW,
    "native-ci",
  );
  for (const change of [
    ({ pulls }) => pulls.pop(),
    ({ pulls, pull }) => pulls.push(pull),
    ({ pull }) => (pull.head.repo = { full_name: "fork/repo" }),
    ({ pull }) => (pull.base.ref = "other"),
    ({ pull }) => (pull.merged_at = null),
    ({ pull }) => (pull.merge_commit_sha = head),
    ({ pull }) => pull.number++,
    ({ run }) => (run.event = "push"),
    ({ run }) => (run.path = ".github/workflows/ci.yml"),
    ({ run }) => (run.head_repository = null),
    ({ run }) => (run.head_sha = after),
    ({ runs }) => runs.total_count++,
    ({ runs, run }) => {
      runs.total_count++;
      runs.workflow_runs.push({ ...run, run_number: 101, status: "in_progress" });
    },
    ({ run }) => (run.conclusion = "failure"),
    ({ jobs }) => jobs.total_count++,
    ({ gate }) => (gate.head_sha = after),
    ({ gate }) => (gate.name = "other"),
    ({ gate }) => (gate.conclusion = "skipped"),
    ({ step }) => (step.name = "Require native build evidence"),
    ({ step }) => (step.conclusion = "cancelled"),
  ]) {
    const f = fixture();
    change(f);
    assert.equal(await matchingPrRun(context, f.request), null, String(change));
  }
  for (const unmatched of [{ before: head }, { tree: head }, { before: "0".repeat(40) }]) {
    assert.equal(await matchingPrRun({ ...context, ...unmatched }, request), null);
  }
});

void test("the core proof is specific to its own Test gate and cannot cover native qualification", async () => {
  const ci = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const f = fixture();
  f.run.path = ".github/workflows/ci.yml";
  f.gate.name = ci.jobs.ci_gate.name;
  f.step.name = `Require all core checks #1611 ${before} ${tree}`;
  const request = (path) => f.request(path.replace("workflows/ci.yml", "workflows/native-ci.yml"));
  assert.equal(await matchingPrRun({ ...context, workflow: "ci" }, request), 42);
  assert.equal(await matchingPrRun(context, request), null);
  assert.ok(ci.jobs.ci_gate.steps[0].name.startsWith("Require all core checks "));
});

void test("an unavailable GitHub API falls back to a fresh native run", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 403 }));
  t.mock.method(console, "warn", () => {});
  assert.equal(await previousPrRun(context, "fixture"), null);
});

void test("packaging PRs exercise the release recipe without starting unrelated simulators", () => {
  const packaging = pullRequestScope([
    ".github/workflows/_build.yml",
    ".github/workflows/_server-artifact.yml",
    "scripts/assemble-server-tarball.mjs",
    "scripts/sign-mac-execd.mjs",
  ]);
  assert.partialDeepStrictEqual(packaging, {
    nativeServerInstall: true,
    nativeShared: true,
    nativeAndroid: false,
    nativeIos: false,
  });
  for (const path of [
    "src/supervisor/pty/execdWindowsPty.test.ts",
    "native/execd/src/lib.rs",
    "package.json",
    "scripts/install-server-prefix.mjs",
    "packaging/systemd/poracode-server.service",
  ]) {
    assert.equal(pullRequestScope([path]).nativeServerInstall, true, path);
  }
  for (const path of [
    "android/app/build.gradle.kts",
    "scripts/ci-android-api37.sh",
    "src/host/remote/server/index.ts",
  ]) {
    assert.partialDeepStrictEqual(pullRequestScope([path]), {
      nativeAndroid: true,
      nativeIos: false,
    });
  }
  for (const path of [
    "protocol/remote/v3/fixtures/runtime-events.json",
    "ios/App/App.swift",
    "public/notification.mp3",
  ]) {
    assert.equal(pullRequestScope([path]).nativeIos, true, path);
  }
  for (const paths of [
    [],
    ["scripts/ci-pr-evidence.mjs"],
    ["unknown/file"],
    [".github/workflows/native-ci.yml"],
  ]) {
    assert.partialDeepStrictEqual(pullRequestScope(paths), {
      nativeAndroid: true,
      nativeIos: true,
      nativeServerInstall: true,
      nativeShared: true,
    });
  }
  assert.partialDeepStrictEqual(pullRequestScope(["src/renderer/App.tsx"]), {
    nativeAndroid: false,
    nativeIos: false,
    nativeServerInstall: false,
    nativeShared: false,
  });
});
