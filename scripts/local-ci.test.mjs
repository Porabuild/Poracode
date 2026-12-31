import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { checkReports, plan } from "./local-ci.mjs";
import { jobKey, runJobs, verifySnapshot } from "./local-ci-runner.mjs";
import { release, tryAcquire } from "./heavy-run-gate.mjs";

void test("PR plan carries workflow commands, all six shards, and platform conditions", () => {
  const hosted = [];
  const jobs = plan(["package.json", ".github/workflows/ci.yml"], hosted, "darwin");
  assert.deepEqual(hosted, ["blood_helpers", "server_cli", "server_install_qualification"]);
  const android = jobs.filter((job) => job.id.startsWith("android"));
  assert.deepEqual(
    android.map((job) => job.id),
    ["android-build", "android-lint"],
  );
  for (const job of android) {
    const step = job.steps.at(-1);
    assert.equal(step.env.ANDROID_RUNTIME, "false");
    assert.equal(step.env.ANDROID_CHECK, job.id.slice("android-".length));
  }
  assert.equal(jobs.filter((job) => job.id.startsWith("test_shard-")).length, 6);
  const shard = jobs.find((job) => job.id === "test_shard-6").steps.at(-1);
  assert.equal(shard.cmd, "bun run test --shard=6/6");
  assert.equal(shard.env.PORACODE_TEST_PROJECTS, "all");
  assert.equal(shard.env.PORACODE_TEST_LANE, "core");
  const windows = jobs.filter((job) => job.os === "Windows");
  assert.equal(windows.length, 4);
  const hostTests = windows
    .flatMap((job) => job.steps)
    .find((step) => step.name === "Test host services");
  assert.equal(hostTests.env.TEMP, "@RUNNER_TEMP@");
  assert.equal(hostTests.env.TMP, "@RUNNER_TEMP@");
  const commands = windows.flatMap((job) => job.steps.map((step) => step.cmd)).join("\n");
  assert.match(commands, /poracode-pty-job-owner/u);
  assert.doesNotMatch(commands, /xvfb|cargo deny|sudo/u);
  const foundation = jobs.find((job) => job.id === "native_e2e_foundation");
  assert.equal(foundation.steps[0].cmd, "bun run verify:foundation");
  assert.equal(foundation.steps[0].env.FULL_QUALIFICATION, "true");
  assert.match(foundation.steps[1].cmd, /gitBurstQualification.test.ts/u);
  assert.equal(jobs.filter((job) => job.id === "browser_layout").length, 1);
  assert.ok(!jobs.some((job) => job.id.startsWith("ios")));
  for (const paths of [["ios/App/App.swift"], ["protocol/remote/v3/schema.json"], []]) {
    const ios = plan(paths, [], "darwin").filter((job) => job.id.startsWith("ios"));
    assert.deepEqual(
      ios.map((job) => job.id),
      ["ios_swift_contracts", "ios_compile"],
    );
    const iosCommands = ios[0].steps.map((step) => step.cmd).join("\n");
    assert.match(iosCommands, /swiftc -frontend -parse/u);
    assert.match(iosCommands, /swift test/u);
    assert.doesNotMatch(iosCommands, /xcodebuild|simctl/u);
    const compile = ios[1].steps.at(-1);
    assert.equal(compile.cwd, "ios/App");
    assert.match(compile.cmd, /xcodebuild build -quiet/u);
    assert.match(compile.cmd, /generic\/platform=iOS Simulator/u);
    assert.match(compile.cmd, /-onlyUsePackageVersionsFromResolvedFile/u);
    assert.doesNotMatch(compile.cmd, /simctl/u);
  }
  assert.ok(!plan(["README.md"]).some((job) => job.id === "native_e2e_foundation"));
});

void test("local CI respects documentation, browser and dependency-audit workflow paths", () => {
  const ids = (path) => plan([path]).map((job) => job.id);
  assert.deepEqual(ids(".agents/skills/verify/SKILL.md"), ["fmt"]);
  assert.ok(ids("src/renderer/App.tsx").includes("browser_layout"));
  assert.ok(!ids("src/renderer/App.tsx").includes("audit"));
  assert.ok(ids("packages/agents-usage/package.json").includes("audit"));
  assert.ok(ids("bun.lock").includes("audit"));
  assert.ok(
    plan(["website/package.json"])
      .find((job) => job.id === "typecheck")
      .steps.some((step) => step.cmd.includes("typecheck:website")),
  );
});

void test("overlap advice includes pending work and excludes the caller and already merged content", (t) => {
  mkdirSync("tmp", { recursive: true });
  const root = mkdtempSync(resolve("tmp/ci-overlap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const here = resolve(root, "first");
  const peer = resolve(root, "parallel tree");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  git(root, "init", "--quiet", here);
  git(here, "config", "user.name", "CI fixture");
  git(here, "config", "user.email", "ci@example.com");
  git(here, "config", "core.hooksPath", resolve(root, "no-hooks"));
  const commit = (cwd, msg) => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--no-gpg-sign", "-m", msg);
  };
  writeFileSync(resolve(here, "staged"), "a");
  writeFileSync(resolve(here, "unstaged"), "a");
  commit(here, "base");
  git(here, "worktree", "add", "-q", "-b", "other", peer);
  for (const dir of [here, peer]) writeFileSync(resolve(dir, "landed"), "same");
  writeFileSync(resolve(peer, "in progress"), "b");
  commit(peer, "branch");
  commit(here, "squash");
  git(here, "update-ref", "refs/remotes/origin/master", "HEAD");
  writeFileSync(resolve(peer, "staged"), "b");
  git(peer, "add", "staged");
  writeFileSync(resolve(peer, "staged"), "a");
  writeFileSync(resolve(peer, "unstaged"), "c");
  writeFileSync(resolve(peer, "new"), "d");
  writeFileSync(resolve(here, "own"), "e");
  writeFileSync(resolve(here, "new"), "f");
  const scan = (...paths) =>
    JSON.parse(
      execFileSync(process.execPath, [resolve("scripts/local-ci.mjs"), "overlaps", ...paths], {
        cwd: here,
        encoding: "utf8",
      }),
    );
  assert.deepEqual(scan(), [{ worktree: "other", paths: ["new"] }]);
  const shared = ["in progress", "staged", "unstaged", "new"];
  assert.deepEqual(scan(...shared, "own", "landed"), [{ worktree: "other", paths: shared }]);
  assert.equal(readFileSync(resolve(peer, "staged"), "utf8"), "a");
  assert.equal(git(peer, "show", ":staged"), "b");
});

void test("local CI reuses only a verified identical commit tree with unchanged job definitions", (t) => {
  mkdirSync("tmp", { recursive: true });
  const root = mkdtempSync(resolve("tmp/ci-tree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "CI fixture");
  git("config", "user.email", "ci@example.com");
  git("config", "core.hooksPath", resolve(root, "no-hooks"));
  const commit = (msg) => {
    git("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const first = commit("initial");
  const same = commit("same files");
  writeFileSync(resolve(root, "source"), "changed");
  git("add", "source");
  const different = commit("different files");
  const job = { os: "Linux", id: "fmt", steps: [] };
  const reports = [
    { sha: first, os: job.os, results: [{ id: job.id, key: jobKey(job), failures: [] }] },
  ];
  const previous = process.cwd();
  try {
    process.chdir(root);
    checkReports([job], same, reports);
    assert.throws(() => checkReports([job], null, reports), /uncommitted run/u);
    assert.throws(
      () => checkReports([job], same, [{ ...reports[0], sha: null }]),
      /uncommitted run/u,
    );
    assert.throws(() => checkReports([job], different, reports), /different commit tree/u);
    assert.throws(
      () => checkReports([{ ...job, steps: ["new"] }], same, reports),
      /changed CI job/u,
    );
  } finally {
    process.chdir(previous);
  }
});

void test("local CI acquires a shared slot before emulating CI and releases it afterwards", async (t) => {
  mkdirSync("tmp", { recursive: true });
  const root = mkdtempSync(resolve("tmp/ci-slots-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const locks = resolve(root, "locks");
  const held = tryAcquire(locks, 2, { pid: process.pid });
  const os = { linux: "Linux", darwin: "macOS", win32: "Windows" }[process.platform];
  const previous = process.cwd();
  const env = process.env;
  const code = process.exitCode;
  try {
    process.chdir(root);
    process.env = { ...env, PORACODE_HEAVY_GATE_SLOTS: "2" };
    delete process.env.CI;
    delete process.env.PORACODE_HEAVY_GATE_DISABLE;
    delete process.env.PORACODE_HEAVY_GATE_HELD;
    delete process.env.PORACODE_HEAVY_GATE_PEERS;
    writeFileSync(
      "probe.mjs",
      `import fs from 'node:fs'; if(process.env.TEMP !== process.env.RUNNER_TEMP) process.exit(1); fs.writeFileSync("out", [process.env.CI,process.env.PORACODE_HEAVY_GATE_PEERS].join("/"))`,
    );
    const jobs = [
      {
        id: "probe",
        os,
        steps: [{ name: "probe", cmd: "node probe.mjs", cwd: ".", env: { TEMP: "@RUNNER_TEMP@" } }],
      },
    ];
    await runJobs(jobs, [], null, locks);
    assert.equal(readFileSync("out", "utf8"), "true/2");
    const available = tryAcquire(locks, 2, { pid: process.pid });
    assert.ok(available.dir);
    release(available);
    // A nested run must inherit its parent's budget without waiting for itself.
    process.env.PORACODE_HEAVY_GATE_HELD = String(process.pid);
    process.env.PORACODE_HEAVY_GATE_PEERS = "3";
    await runJobs(jobs, [], null, locks);
    assert.equal(readFileSync("out", "utf8"), "true/3");
  } finally {
    release(held);
    process.chdir(previous);
    process.exitCode = code;
    process.env = env;
  }
});

void test("test shards receive their prebuilt native helpers on a clean runner", () => {
  const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  assert.equal(jobs.test_native_helpers.env.CARGO_PROFILE_DEV_DEBUG, "0");
  const perfSteps = jobs.test_native_helpers.steps.filter((step) =>
    step.name.includes("optimized git-helper"),
  );
  assert.equal(perfSteps.length, 2);
  for (const step of perfSteps) assert.equal(step.if, jobs.test_perf.if);
  const upload = jobs.test_native_helpers.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  const download = jobs.test_shard.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.equal(download.with.name, upload.with.name);
  const paths = upload.with.path.split(/\s+/u);
  const shards = plan(["package.json"]).filter((job) => job.id.startsWith("test_shard-"));
  assert.equal(shards.length, 6);
  for (const [variable, binary] of Object.entries({
    PORACODE_CREDSTORE_BIN: "poracode-credstore",
    PORACODE_HOSTDB_WRITER_BIN: "poracode-hostdb-writer",
    PORACODE_HOSTD_BIN: "poracode-hostd",
  })) {
    assert.ok(paths.includes("native/target/debug/" + binary), "missing artifact for " + binary);
    for (const shard of shards) {
      assert.equal(
        shard.steps.at(-1).env[variable],
        "@WORKSPACE@/" + download.with.path + "/" + binary,
      );
    }
  }
});

void test("local CI includes Rust quality checks only for matching changes", () => {
  const qualitySteps = (path) =>
    plan([path])
      .find((job) => job.id === "test_native_helpers")
      .steps.filter((step) => step.cmd.includes("quality/Cargo.toml"));
  const [step] = qualitySteps("native/crates/poracode-framing/src/lib.rs");
  assert.equal(step.cwd, "native");
  assert.match(step.cmd, /quality\/fuzz\/Cargo\.toml/u);
  assert.deepEqual(qualitySteps("src/renderer/app.tsx"), []);
});

void test("local helper matrices match the PR runner selection", () => {
  const systems = (path) =>
    plan([path], [], "darwin")
      .filter((job) => job.id === "rust_helper")
      .map((job) => job.os);
  assert.deepEqual(systems("scripts/prepare-execd.mjs"), ["Linux"]);
  assert.deepEqual(systems("native/execd/src/main.rs"), ["Linux", "Windows", "macOS"]);
});

void test("the hosted Blood build is required only for its own inputs", () => {
  for (const [file, required] of [
    ["blood-helpers/execd/main.blood", true],
    ["scripts/prepare-blood-helpers.mjs", true],
    ["src/renderer/app.tsx", false],
  ]) {
    const hosted = [];
    const jobs = plan([file], hosted);
    assert.equal(hosted.includes("blood_helpers"), required);
    assert(!jobs.some((job) => job.id === "blood_helpers"));
  }
});

void test("Windows defers only macOS jobs to hosted CI", () => {
  const paths = ["ios/App/App.swift", "native/execd/src/main.rs"];
  const hosted = [];
  const windows = plan(paths, hosted, "win32");
  const linux = plan(paths, [], "linux");
  assert.deepEqual(
    windows,
    linux.filter((job) => job.os !== "macOS"),
  );
  assert.ok(windows.some((job) => job.os === "Windows"));
  assert.ok(windows.some((job) => job.os === "Linux"));
  assert.ok(hosted.includes("macOS/ios_swift_contracts"));
  assert.ok(hosted.includes("macOS/ios_compile"));
  assert.ok(hosted.includes("macOS/rust_helper"));
});

void test("only matching successful reports on every required OS qualify", () => {
  const jobs = ["Windows", "macOS"].map((os) => ({ id: "rust_helper", os, steps: [] }));
  const reports = jobs.map((job) => ({
    sha: "abc",
    os: job.os,
    results: [{ id: job.id, key: jobKey(job), failures: [] }],
  }));
  checkReports(jobs, "abc", reports);
  assert.throws(() => checkReports(jobs, "abc", reports.slice(1)), /Missing/u);
  assert.throws(() => checkReports(jobs, "other", reports), /different commit/u);
  assert.throws(
    () => checkReports([{ ...jobs[0], steps: ["changed"] }], "abc", reports),
    /changed CI job/u,
  );
  reports[0].results[0].failures.push("Test");
  assert.throws(() => checkReports(jobs, "abc", reports), /Failed CI job/u);
  assert.throws(
    () => verifySnapshot([["scripts/local-ci-runner.mjs", "100644", "stale"]]),
    /Wrong source/u,
  );
});
