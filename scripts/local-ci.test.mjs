import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReports, plan } from "./local-ci.mjs";
import { jobKey, verifySnapshot } from "./local-ci-runner.mjs";

void test("PR plan carries workflow commands, all six shards, and platform conditions", () => {
  const hosted = [];
  const jobs = plan(["package.json", ".github/workflows/ci.yml"], hosted);
  assert.deepEqual(hosted, ["server_install_qualification"]);
  const android = jobs.filter((job) => job.id.startsWith("android"));
  assert.deepEqual(
    android.map((job) => job.id),
    ["android"],
  );
  assert.match(android[0].steps.at(-1).cmd, /testDebugUnitTest assembleDebug lintDebug/u);
  assert.equal(android[0].steps.at(-1).env.ANDROID_RUNTIME, "false");
  assert.match(android[0].steps.at(-1).cmd, /assembleDebugAndroidTest/u);
  assert.equal(jobs.filter((job) => job.id.startsWith("test_shard-")).length, 6);
  const shard = jobs.find((job) => job.id === "test_shard-6").steps.at(-1);
  assert.equal(shard.cmd, "bun run test --shard=6/6");
  assert.equal(shard.env.PORACODE_TEST_PROJECTS, "all");
  assert.equal(shard.env.PORACODE_TEST_LANE, "core");
  const windows = jobs.filter((job) => job.os === "Windows");
  assert.equal(windows.length, 4);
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
    const ios = plan(paths).filter((job) => job.id.startsWith("ios"));
    assert.deepEqual(
      ios.map((job) => job.id),
      ["ios_swift_contracts"],
    );
    const iosCommands = ios[0].steps.map((step) => step.cmd).join("\n");
    assert.match(iosCommands, /swiftc -frontend -parse/u);
    assert.match(iosCommands, /swift test/u);
    assert.doesNotMatch(iosCommands, /xcodebuild|simctl/u);
  }
  assert.ok(!plan(["README.md"]).some((job) => job.id === "native_e2e_foundation"));
});

void test("local helper matrices match the PR runner selection", () => {
  const systems = (path) =>
    plan([path])
      .filter((job) => job.id === "rust_helper")
      .map((job) => job.os);
  assert.deepEqual(systems("scripts/prepare-execd.mjs"), ["Linux"]);
  assert.deepEqual(systems("native/execd/src/main.rs"), ["Linux", "Windows", "macOS"]);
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
