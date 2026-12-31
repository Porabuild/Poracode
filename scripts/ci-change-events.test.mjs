import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { workflowBash } from "./local-ci-runner.mjs";

const classifier = fileURLToPath(new URL("./ci-change-scope.mjs", import.meta.url));
const bash = workflowBash();

function loadWorkflow(file) {
  return parse(readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), "utf8"));
}

function scratchDirectory(t, prefix) {
  const tmp = fileURLToPath(new URL("../tmp/", import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readOutputs(file) {
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
}

void test("CI classifies the entire pushed range, and reserves iOS UI testing for explicit runs", (t) => {
  const root = scratchDirectory(t, "ci-changes-");
  const origin = join(root, "origin");
  const checkout = join(root, "checkout");
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(root, "init", "--quiet", origin);
  git(origin, "config", "user.name", "CI fixture");
  git(origin, "config", "user.email", "ci@example.com");
  git(origin, "config", "core.hooksPath", join(root, "no-hooks"));
  const commit = (path) => {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), path);
    git(origin, "add", "--", path);
    git(origin, "commit", "--quiet", "--no-gpg-sign", "-m", path);
    return git(origin, "rev-parse", "HEAD");
  };
  const base = commit("README.md");
  const renderer = commit("src/renderer/App.tsx");
  commit("ios/App/App.swift");
  const head = commit("docs/readme.md");
  const glue = commit("src/supervisor/mcp/mcpHttpRelay.ts");
  const crate = commit("native/mcp-relay/src/main.rs");
  const gitCrate = commit("native/git-helper/src/lib.rs");
  const shim = commit("ios/App/AppTests/Shared/EnvironmentAuthorityShims.swift");
  const workspace = commit("native/Cargo.toml");
  const foundation = commit("native/crates/poracode-terminal/src/lib.rs");
  const execdCrate = commit("native/execd/src/windows_runtime.rs");
  const execdPrepare = commit("scripts/prepare-execd.mjs");
  const hostWriterSource = commit("native/hostdb-writer/src/main.rs");
  const hostdSource = commit("native/hostd/src/main.rs");
  const hostWriterPrepare = commit("scripts/prepare-hostdb-writer.mjs");
  const selection = commit("scripts/ci-change-scope.mjs");
  const unfamiliar = commit("Dockerfile");
  const blood = commit("scripts/prepare-blood-helpers.mjs");
  git(root, "init", "--quiet", checkout);
  git(checkout, "remote", "add", "origin", origin);
  const output = join(root, "outputs");
  const classify = (
    event,
    ref,
    before = base,
    after = renderer,
    qualification = "",
    workflow = "",
    draft = false,
  ) => {
    writeFileSync(output, "");
    execFileSync(process.execPath, [workflow ? join(root, "classifier.mjs") : classifier], {
      cwd: checkout,
      stdio: "pipe",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: ref,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        GITHUB_SHA: after,
        GITHUB_TOKEN: workflow ? "fixture" : "",
        GITHUB_REPOSITORY: "owner/repo",
        CI_WORKFLOW: workflow,
        CI_PR_DRAFT: draft ? "true" : "false",
        CI_BASE_SHA: before,
        CI_HEAD_SHA: after,
        CI_QUALIFICATION: qualification,
      },
    });
    return readOutputs(output);
  };

  const master = "refs/heads/master";
  const queueRef = "refs/heads/gh-readonly-queue/master/pr-42-abc";
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, base, renderer), {
    core: "true",
    web_build: "true",
    tui: "true",
    test_perf: "true",
    test_projects: "all",
    native_full: "true",
    native_server_install: "false",
    native_shared: "false",
    rust_helper: "false",
  });
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, renderer, glue), {
    native_ios_compile: "true",
    native_ios_app_tests: "false",
    native_android_runtime: "false",
    native_server_install: "false",
    native_shared: "true",
    mcp_relay: "true",
  });
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, foundation, execdCrate), {
    native_server_install: "true",
    native_shared: "true",
    rust_helper: "true",
  });
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, crate, gitCrate), {
    native_android: "false",
    native_android_runtime: "false",
    native_server_install: "false",
    native_shared: "true",
    git_helper: "true",
  });
  assert.partialDeepStrictEqual(classify("push", master, crate, gitCrate), {
    native_android: "false",
    native_android_runtime: "true",
    native_server_install: "true",
    native_shared: "true",
    git_helper: "true",
  });
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, ""), {
    native_full: "true",
    native_server_install: "true",
    native_ios_compile: "true",
    native_android: "true",
  });
  assert.partialDeepStrictEqual(classify("pull_request", "refs/pull/42/merge"), {
    preflight: "true",
    web_build: "false",
    test_projects: "renderer",
    native_ios: "false",
    native_ios_ui: "false",
    native_full: "false",
  });
  assert.partialDeepStrictEqual(classify("push", master), {
    core: "true",
    tui: "true",
    test_perf: "true",
    test_projects: "all",
    rust_helper: "false",
    mcp_relay: "false",
    git_helper: "false",
    native_ios: "false",
    native_android: "false",
    native_shared: "false",
    native_full: "true",
    native_ios_ui: "false",
  });
  // PRs never wait for a macOS runner: iOS checks start on the master push.
  for (const [event, ref, full, ios, compile] of [
    ["pull_request", "refs/pull/42/merge", "false", "false", "false"],
    ["push", "refs/heads/poracode/v2", "false", "true", "true"],
    ["push", master, "true", "true", "false"],
  ]) {
    assert.partialDeepStrictEqual(classify(event, ref, renderer, head), {
      native_ios: ios,
      native_ios_app_tests: String(ref === master),
      native_ios_compile: compile,
      native_android: "false",
      native_full: full,
      native_ios_ui: "false",
    });
  }
  // An edit to the check selection stays fast on the PR and runs everything on master.
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", hostWriterPrepare, selection),
    {
      preflight: "true",
      core: "true",
      host_services: "false",
      native_ios: "false",
      native_full: "false",
      native_server_install: "false",
    },
  );
  const selectionPush = classify("push", master, hostWriterPrepare, selection);
  assert.partialDeepStrictEqual(selectionPush, {
    host_services: "true",
    native_android: "true",
    native_ios_app_tests: "true",
    native_shared: "true",
    native_server_install: "true",
  });
  assert.deepEqual(JSON.parse(selectionPush.host_services_runners), [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  const relayGlue = classify("pull_request", "refs/pull/42/merge", head, glue);
  assert.equal(relayGlue.mcp_relay, "true");
  assert.deepEqual(JSON.parse(relayGlue.mcp_relay_runners), ["ubuntu-latest"]);
  const relayRust = classify("push", master, glue, crate);
  assert.deepEqual(JSON.parse(relayRust.mcp_relay_runners), [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  assert.deepEqual(JSON.parse(relayRust.git_helper_runners), ["ubuntu-latest"]);
  const gitRust = classify("push", master, crate, gitCrate);
  assert.equal(gitRust.git_helper, "true");
  assert.deepEqual(JSON.parse(gitRust.git_helper_runners), [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  const hostWriterRust = classify("push", master, execdPrepare, hostWriterSource);
  assert.equal(hostWriterRust.host_services, "true");
  assert.deepEqual(JSON.parse(hostWriterRust.host_services_runners), [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  const hostdRust = classify("push", master, hostWriterSource, hostdSource);
  assert.equal(hostdRust.host_services, "true");
  assert.deepEqual(JSON.parse(hostdRust.host_services_runners), [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  const hostWriterPrepareOnly = classify("push", master, hostdSource, hostWriterPrepare);
  assert.equal(hostWriterPrepareOnly.host_services, "true");
  assert.deepEqual(JSON.parse(hostWriterPrepareOnly.host_services_runners), ["ubuntu-latest"]);
  for (const [before, after] of [
    [shim, workspace],
    [workspace, foundation],
  ]) {
    const shared = classify("push", master, before, after);
    assert.equal(shared.rust_helper, "true");
    assert.equal(shared.mcp_relay, "true");
    assert.equal(shared.git_helper, "true");
    assert.equal(shared.host_services, "true");
    for (const runners of [
      shared.rust_helper_runners,
      shared.mcp_relay_runners,
      shared.git_helper_runners,
      shared.host_services_runners,
    ])
      assert.deepEqual(JSON.parse(runners), ["ubuntu-latest", "windows-latest", "macos-latest"]);
  }
  for (const [before, after] of [
    [foundation, execdCrate],
    [execdCrate, execdPrepare],
  ]) {
    for (const [event, ref] of [
      ["pull_request", "refs/pull/42/merge"],
      ["push", master],
    ]) {
      assert.partialDeepStrictEqual(classify(event, ref, before, after), {
        rust_helper: "true",
        mcp_relay: "false",
        git_helper: "false",
        host_services: "false",
      });
    }
  }
  assert.deepEqual(
    JSON.parse(classify("push", master, foundation, execdCrate).rust_helper_runners),
    ["ubuntu-latest", "windows-latest", "macos-latest"],
  );
  assert.deepEqual(
    JSON.parse(classify("push", master, execdCrate, execdPrepare).rust_helper_runners),
    ["ubuntu-latest"],
  );
  assert.equal(classify("push", master, gitCrate, shim).native_ios, "true");
  assert.equal(classify("push", master, head, glue).native_server_install, "true");
  // Exercise the production CLI against a real checkout with just the GitHub
  // lookup replaced. A native proof must never skip the Linux publication run.
  git(checkout, "checkout", "--detach", hostWriterPrepare);
  const tree = git(checkout, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(root, "classifier.mjs"), readFileSync(classifier));
  writeFileSync(
    join(root, "ci-pr-evidence.mjs"),
    `
    export const lastGreenMaster = () => process.env.CI_BASE_SHA;
    export function previousPrRun(context) {
      return context.tree === "${tree}" && context.before === "${base}" &&
        context.after === "${hostWriterPrepare}" ? 42 : null;
    }
  `,
  );
  const qualified = (workflow, event = "push", before = base) =>
    classify(event, master, before, hostWriterPrepare, "", workflow);
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", base, renderer, "", "ci"),
    {
      preflight: "true",
      web_build: "false",
      browser_layout: "true",
      core: "true",
      test_projects: "renderer",
    },
  );
  // Draft PRs skip all heavy CI lanes, including 4-OS Blood packaging.
  // Keep preflight=true so draft runs can never qualify master.
  assert.equal(
    classify("pull_request", "refs/pull/42/merge", base, renderer, "", "ci", true).blood_helpers,
    "false",
  );
  const draftBlood = (from, to) =>
    classify("pull_request", "refs/pull/42/merge", from, to, "", "ci", true).blood_helpers;
  assert.equal(draftBlood(selection, unfamiliar), "false");
  assert.equal(draftBlood(selection, blood), "false");
  assert.equal(draftBlood("", blood), "false");
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", base, hostdSource, "", "ci", true),
    {
      tree,
      blood_helpers: "false",
      preflight: "true",
      core: "false",
      web_build: "false",
      browser_layout: "false",
      host_services: "false",
      rust_helper: "false",
    },
  );
  // Ready PR preflight defers 4-OS Blood packaging to master push and merge_group;
  // an unrecognized root file still fails safe to full coverage.
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", unfamiliar, blood, "", "ci"),
    {
      preflight: "true",
      blood_helpers: "false",
    },
  );
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", selection, blood, "", "ci"),
    {
      preflight: "false",
      blood_helpers: "true",
    },
  );
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, unfamiliar, blood, "", "ci"), {
    preflight: "false",
    blood_helpers: "true",
  });
  assert.partialDeepStrictEqual(classify("push", master, unfamiliar, blood, "", "ci"), {
    preflight: "false",
    blood_helpers: "true",
  });
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", base, hostdSource, "", "native-ci", true),
    {
      tree,
      preflight: "true",
      native_shared: "false",
      native_android: "false",
      native_ios: "false",
      native_server_install: "false",
    },
  );
  // Ready PRs run Rust matrices on Linux only and defer native_shared + non-UI
  // browser_layout to the master push; integration runs restore full 3-OS.
  const hostdPreflight = classify(
    "pull_request",
    "refs/pull/42/merge",
    hostWriterSource,
    hostdSource,
    "",
    "ci",
  );
  assert.equal(hostdPreflight.preflight, "true");
  assert.equal(hostdPreflight.host_services, "true");
  assert.equal(hostdPreflight.browser_layout, "false");
  assert.deepEqual(JSON.parse(hostdPreflight.host_services_runners), ["ubuntu-latest"]);
  const hostdQueue = classify("merge_group", queueRef, hostWriterSource, hostdSource, "", "ci");
  assert.equal(hostdQueue.preflight, "false");
  assert.equal(hostdQueue.browser_layout, "true");
  assert.deepEqual(JSON.parse(hostdQueue.host_services_runners), [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", renderer, head, "", "native-ci"),
    { preflight: "true", core: "false", native_ios: "false", native_ios_compile: "false" },
  );
  assert.partialDeepStrictEqual(
    classify("pull_request", "refs/pull/42/merge", head, glue, "", "native-ci"),
    {
      preflight: "true",
      native_full: "false",
      native_server_install: "false",
      native_shared: "false",
    },
  );
  assert.partialDeepStrictEqual(classify("merge_group", queueRef, head, glue, "", "native-ci"), {
    preflight: "false",
    native_full: "true",
    native_server_install: "false",
    native_shared: "true",
  });
  assert.partialDeepStrictEqual(
    classify("merge_group", queueRef, hostdSource, hostWriterPrepare, "", "native-ci"),
    {
      preflight: "false",
      native_full: "true",
      native_server_install: "true",
      native_shared: "true",
    },
  );
  assert.partialDeepStrictEqual(qualified("native-ci"), {
    tree,
    native_android_runtime: "true",
    native_ios: "false",
    native_ios_app_tests: "true",
    native_android: "false",
    native_contract: "false",
    native_shared: "false",
    // Pre-merge server qualification runs fast mode only, so master pushes
    // always retain full 5-target server qualification and cache refreshes.
    native_server_install: "true",
  });
  // When a routine host/supervisor PR skipped server_install pre-merge, a
  // matching merge-group proof still preserves asynchronous post-merge server
  // qualification on master.
  git(checkout, "checkout", "--detach", glue);
  const glueTree = git(checkout, "rev-parse", "HEAD^{tree}");
  writeFileSync(
    join(root, "ci-pr-evidence.mjs"),
    `
    export const lastGreenMaster = () => process.env.CI_BASE_SHA;
    export function previousPrRun(context) {
      if (context.tree === "${tree}" && context.before === "${base}" && context.after === "${hostWriterPrepare}") return 42;
      if (context.tree === "${glueTree}" && context.before === "${head}" && context.after === "${glue}") return 43;
      return null;
    }
  `,
  );
  assert.partialDeepStrictEqual(classify("push", master, head, glue, "", "native-ci"), {
    tree: glueTree,
    native_shared: "false",
    native_server_install: "true",
  });
  // A master run replaced while waiting never checked its own push, so the next run
  // starts from the last green commit instead of the previous push.
  const stub = readFileSync(join(root, "ci-pr-evidence.mjs"), "utf8");
  const withLastGreen = (value) =>
    writeFileSync(
      join(root, "ci-pr-evidence.mjs"),
      `export const lastGreenMaster = () => ${JSON.stringify(value)};
       export const previousPrRun = () => null;`,
    );
  const batched = () => classify("push", master, head, glue, "", "native-ci");
  withLastGreen(head);
  assert.partialDeepStrictEqual(batched(), { native_ios: "false", native_shared: "true" });
  withLastGreen(renderer);
  assert.partialDeepStrictEqual(batched(), { native_ios: "true", native_shared: "true" });
  withLastGreen(null);
  assert.partialDeepStrictEqual(batched(), { native_ios: "true", native_android: "true" });
  writeFileSync(join(root, "ci-pr-evidence.mjs"), stub);
  git(checkout, "checkout", "--detach", hostWriterPrepare);
  assert.equal(qualified("native-ci", "push", renderer).native_ios, "true");
  assert.partialDeepStrictEqual(qualified("native-ci", "pull_request"), {
    native_android: "false",
    native_android_runtime: "false",
    native_ios: "false",
    native_ios_app_tests: "false",
    native_ios_ui: "false",
  });
  const coreProof = qualified("ci");
  assert.equal(coreProof.core, "true");
  assert.equal(coreProof.web_build, "true");
  assert.equal(coreProof.test_projects, "all");
  assert.equal(coreProof.rust_helper, "true");
  assert.deepEqual(JSON.parse(coreProof.rust_helper_runners), ["ubuntu-latest"]);
  // Shared host code exercises the real host and server archive without
  // rebuilding unchanged mobile sources. Only pushes need simulator coverage
  // (and post-merge server qualification for non-packaging host changes).
  for (const [before, after, pushOnlyServerInstall, pushOnlyAndroidRuntime] of [
    [head, glue, true, false],
    [base, renderer, false, false],
    [renderer, head, false, false],
    [base, hostWriterPrepare, false, true],
  ]) {
    const push = classify("push", master, before, after);
    assert.equal(push.native_ios_app_tests, push.native_ios);
    assert.equal(
      push.native_android_runtime,
      pushOnlyAndroidRuntime ? "true" : push.native_android,
    );
    assert.deepEqual(classify("merge_group", queueRef, before, after), {
      ...push,
      native_android_runtime: "false",
      native_ios_compile: push.native_ios,
      native_ios_app_tests: "false",
      ...(pushOnlyServerInstall ? { native_server_install: "false" } : {}),
    });
  }
  assert.partialDeepStrictEqual(relayGlue, {
    native_android: "false",
    native_ios: "false",
    native_shared: "false",
    native_server_install: "false",
    native_full: "false",
  });
  for (const target of ["android", "ios", "mobile"]) {
    assert.partialDeepStrictEqual(classify("workflow_dispatch", master, base, renderer, target), {
      native_android: String(target !== "ios"),
      native_android_runtime: String(target !== "ios"),
      native_ios: String(target !== "android"),
      native_ios_app_tests: String(target !== "android"),
      native_ios_ui: String(target !== "android"),
      native_shared: "true",
      native_server_install: "false",
    });
  }
  assert.equal(classify("workflow_dispatch", master).native_server_install, "true");
  assert.throws(() => classify("workflow_dispatch", master, base, renderer, "invalid"));
  for (const missing of ["", "0".repeat(40), "f".repeat(40)]) {
    assert.partialDeepStrictEqual(classify("pull_request", "refs/pull/42/merge", missing), {
      native_ios: "true",
      native_ios_app_tests: "false",
      native_ios_ui: "false",
    });
    assert.partialDeepStrictEqual(classify("push", master, missing), {
      native_ios: "true",
      native_ios_app_tests: "true",
      native_android: "true",
      native_android_runtime: "true",
      native_shared: "true",
      rust_helper: "true",
      host_services: "true",
      native_ios_ui: "false",
    });
  }
  for (const scope of [
    classify("workflow_dispatch", master),
    classify("workflow_call", master),
    classify("push", "refs/tags/mobile-v1.2.3", base, renderer, "mobile"),
    classify("push", master, base, renderer, "full"),
  ]) {
    assert.partialDeepStrictEqual(scope, {
      native_ios: "true",
      native_ios_app_tests: "true",
      native_android: "true",
      native_android_runtime: "true",
      native_shared: "true",
      native_contract: "true",
      native_full: "true",
      native_ios_ui: "true",
    });
  }
});

void test("both classifiers receive PR, queue and push bounds, and mobile release calls request full coverage", () => {
  const native = loadWorkflow("native-ci");
  const core = loadWorkflow("ci");
  for (const workflow of [core, native]) {
    assert.deepEqual(workflow.on.pull_request.types, [
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
    assert.deepEqual(workflow.on.merge_group, {
      types: ["checks_requested"],
      branches: ["master"],
    });
    assert.equal(workflow.jobs.changes.outputs.preflight, "${{ steps.scope.outputs.preflight }}");
    const step = workflow.jobs.changes.steps.find((entry) => entry.id === "scope");
    assert.equal(step.run, "node scripts/ci-change-scope.mjs");
    assert.equal(
      step.env.CI_PR_DRAFT,
      "${{ github.event.pull_request.draft && 'true' || 'false' }}",
    );
    assert.equal(
      step.env.CI_BASE_SHA,
      "${{ github.event.merge_group.base_sha || github.event.pull_request.base.sha || github.event.before }}",
    );
    assert.equal(step.env.CI_HEAD_SHA, "${{ github.sha }}");
    // Pushes to master share a group, so the newest waiting run replaces older ones.
    assert.doesNotMatch(workflow.concurrency.group, /github\.run_id/u);
    assert.match(workflow.concurrency.group, /github\.event_name/u);
    assert.equal(
      step.env.GITHUB_TOKEN,
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/master' && github.token || '' }}",
    );
  }
  for (const name of [
    "core",
    "browser_layout",
    "website",
    "tui",
    "test_perf",
    "test_projects",
    "rust_helper",
    "mcp_relay",
    "git_helper",
    "host_services",
    "rust_helper_runners",
    "mcp_relay_runners",
    "git_helper_runners",
    "host_services_runners",
  ]) {
    assert.equal(core.jobs.changes.outputs[name], `\${{ steps.scope.outputs.${name} }}`);
  }
  for (const name of [
    "android",
    "android_runtime",
    "ios",
    "ios_compile",
    "ios_app_tests",
    "contract",
    "shared",
    "full",
    "ios_ui",
    "server_install",
  ]) {
    assert.equal(native.jobs.changes.outputs[name], `\${{ steps.scope.outputs.native_${name} }}`);
  }
  const release = loadWorkflow("release-mobile").jobs.native_preflight;
  assert.equal(release.uses, "./.github/workflows/native-ci.yml");
  assert.equal(release.needs, "setup");
  assert.equal(release.with.qualification, "${{ needs.setup.outputs.target }}");
  assert.equal(native.on.workflow_call.inputs.qualification.default, "full");
  assert.equal(
    native.jobs.changes.steps.find((step) => step.id === "scope").env.CI_QUALIFICATION,
    "${{ inputs.qualification }}",
  );
  for (const job of ["rust_helper", "mcp_relay", "git_helper", "host_services"]) {
    assert.equal(
      core.jobs[job].strategy.matrix.os,
      `\${{ fromJSON(needs.changes.outputs.${job}_runners) }}`,
    );
  }
});

void test("release preflight uses exactly the validated mobile targets and supplies the signed build's AppTests", (t) => {
  const release = loadWorkflow("release-mobile").jobs;
  const native = loadWorkflow("native-ci").jobs;
  const dir = scratchDirectory(t, "ci-release-target-");
  const output = join(dir, "outputs");
  const setup = release.setup.steps.find((step) => step.id === "release");
  const resolveTarget = (event, android, ios) => {
    const script = setup.run
      .replaceAll("${{ github.event_name }}", event)
      .replaceAll("${{ inputs.android }}", String(android))
      .replaceAll("${{ inputs.ios }}", String(ios));
    writeFileSync(output, "");
    execFileSync(bash, ["-e", "-c", script], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      stdio: "pipe",
      env: {
        ...process.env,
        GITHUB_REF_NAME: "mobile-v2.0.0",
        GITHUB_OUTPUT: output,
        GITHUB_RUN_NUMBER: "2",
        GITHUB_RUN_ATTEMPT: "1",
      },
    });
    return readOutputs(output).target;
  };
  assert.equal(resolveTarget("workflow_dispatch", true, false), "android");
  assert.equal(resolveTarget("workflow_dispatch", false, true), "ios");
  assert.equal(resolveTarget("workflow_dispatch", true, true), "mobile");
  assert.equal(resolveTarget("push", false, false), "mobile");
  assert.throws(() => resolveTarget("workflow_dispatch", false, false));
  assert.equal(release.setup.outputs.target, "${{ steps.release.outputs.target }}");
  assert.ok(release.ios.needs.includes("native_preflight"));
  assert.ok(release.android.needs.includes("native_preflight"));
  assert.ok(!release.ios.steps.some((step) => step.run?.includes("-only-testing:AppTests")));
  const evidence = native.ios.steps.find((step) => step.name === "Upload iOS test evidence");
  assert.match(evidence.with.name, /poracode-ios-tests/);
  assert.match(String(evidence.with["retention-days"]), /14/);
});

void test("SwiftPM restores only the pinned source cache and Rust caches use the action's supported prefix input", () => {
  const ios = loadWorkflow("native-ci").jobs.ios;
  const cache = ios.steps.find((step) => step.name === "Cache pinned Swift package sources");
  assert.equal(cache.with.path, "${{ runner.temp }}/poracode-swiftpm");
  assert.equal(cache.with["restore-keys"], undefined);
  const lock = "ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved";
  assert.ok(cache.with.key.includes(`hashFiles('${lock}')`));
  assert.ok(cache.with.key.includes("xcode-26.6"));
  const pins = JSON.parse(readFileSync(new URL(`../${lock}`, import.meta.url), "utf8")).pins;
  assert.ok(pins.some((pin) => pin.identity === "argmax-oss-swift"));
  for (const name of ["Build iOS tests for Simulator", "Run AppTests"]) {
    const step = ios.steps.find((entry) => entry.name === name);
    assert.ok(step.run.includes('-clonedSourcePackagesDirPath "$RUNNER_TEMP/poracode-swiftpm"'));
    assert.ok(step.run.includes("-onlyUsePackageVersionsFromResolvedFile"));
  }
  for (const file of ["ci", "_build", "_server-artifact"]) {
    const jobs = Object.values(loadWorkflow(file).jobs);
    const rustCaches = jobs.flatMap((job) =>
      (job.steps ?? []).filter((step) => step.uses?.startsWith("Swatinem/rust-cache@")),
    );
    assert.ok(rustCaches.length > 0);
    for (const step of rustCaches) assert.equal(step.with?.prefix, undefined);
    for (const job of jobs) {
      const rust = (job.steps ?? []).filter((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      );
      if (rust.length > 1) {
        const prefixes = rust.map((step) => step.with?.["prefix-key"]).filter(Boolean);
        assert.equal(prefixes.length, rust.length);
        assert.equal(new Set(prefixes).size, prefixes.length);
      }
    }
  }
});

void test("only UI qualification builds and hands the simulator test products to its shards", (t) => {
  const { ios, ios_compile: compile, ios_ui: shards } = loadWorkflow("native-ci").jobs;
  const build = ios.steps.find((step) => step.name === "Build iOS tests for Simulator");
  const archive = ios.steps.find((step) => step.name === "Archive the simulator test products");
  const upload = ios.steps.find((step) => step.name === "Upload the simulator test products");
  const download = shards.steps.find(
    (step) => step.name === "Download the simulator test products",
  );
  const extract = shards.steps.find((step) => step.name === "Extract the simulator test products");
  assert.equal(build.env.BUILD_UI_TESTS, "${{ needs.changes.outputs.ios_ui }}");
  assert.equal(archive.if, shards.if);
  assert.equal(upload.if, shards.if);
  assert.ok(shards.needs.includes("ios"));
  // Both full reruns and shard-only retries address the artifact within the same run.
  assert.equal(upload.with.name, "ios-ui-test-products");
  assert.equal(upload.with.overwrite, true);
  assert.equal(download.with.name, upload.with.name);
  assert.ok(shards.steps.indexOf(download) < shards.steps.indexOf(extract));
  assert.ok(
    shards.steps.indexOf(extract) <
      shards.steps.findIndex((step) => step.name?.includes("mock peer")),
  );

  const root = scratchDirectory(t, "ios test products ");
  const output = join(root, "workflow-env");
  // GNU tar interprets the colon in an absolute drive path as a remote host.
  const temp = relative(process.cwd(), root).replaceAll("\\", "/");
  const run = (script, env = {}) =>
    execFileSync(bash, ["-eo", "pipefail", "-c", script], {
      env: { ...process.env, RUNNER_TEMP: temp, GITHUB_ENV: output, ...env },
      encoding: "utf8",
      stdio: "pipe",
    });
  assert.deepEqual(compile.steps.slice(0, -1), ios.steps.slice(0, 4));
  const buildApp = compile.steps.at(-1);
  const buildArgs = run('xcodebuild() { printf "%s\\n" "$@"; }\n' + buildApp.run)
    .trim()
    .split("\n");
  assert.equal(buildArgs[0], "build");
  assert.ok(buildArgs.includes("generic/platform=iOS Simulator"));
  assert.ok(buildArgs.includes(`${temp}/poracode-swiftpm`));
  assert.ok(buildArgs.includes("CODE_SIGNING_ALLOWED=NO"));
  assert.throws(() => run("xcodebuild() { return 65; }\n" + buildApp.run), { status: 65 });
  for (const qualify of [false, true]) {
    const args = run('xcodebuild() { printf "%s\\n" "$@"; }\n' + build.run, {
      BUILD_UI_TESTS: String(qualify),
      IOS_DESTINATION: "platform=iOS Simulator,name=iPhone 17,OS=latest",
    })
      .trim()
      .split("\n");
    assert.deepEqual(
      args.filter((arg) => arg.startsWith("-only-testing:")),
      qualify
        ? ["-only-testing:AppTests", "-only-testing:NativeE2ETests"]
        : ["-only-testing:AppTests"],
    );
  }

  const products = join(root, "PoracodeDerivedData", "Build", "Products");
  const app = join("Debug-iphonesimulator", "App.app", "App");
  mkdirSync(dirname(join(products, app)), { recursive: true });
  writeFileSync(join(products, app), "simulator binary", { mode: 0o755 });
  writeFileSync(join(products, "App.xctestrun"), "original test plan");
  run(archive.run);
  run(extract.run);
  const restored = resolve(readOutputs(output).NATIVE_E2E_IOS_XCTESTRUN);
  assert.notEqual(dirname(restored), products);
  assert.equal(readFileSync(restored, "utf8"), "original test plan");
  assert.equal(readFileSync(join(dirname(restored), app), "utf8"), "simulator binary");
  assert.equal(statSync(join(dirname(restored), app)).mode, statSync(join(products, app)).mode);

  writeFileSync(join(products, "stale.xctestrun"), "another plan");
  run(archive.run);
  assert.throws(
    () => run(extract.run),
    (error) => error.stdout.includes("Expected one generated simulator .xctestrun"),
  );
});
