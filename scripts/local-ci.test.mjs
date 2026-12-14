import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { checkReports, plan } from "./local-ci.mjs";
import { jobKey, verifySnapshot } from "./local-ci-runner.mjs";

void test("PR plan carries workflow commands, all six shards, and platform conditions", () => {
  const hosted = [];
  const jobs = plan(["package.json", ".github/workflows/ci.yml"], hosted, "darwin");
  assert.deepEqual(hosted, ["server_install_qualification"]);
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
      ["ios_swift_contracts"],
    );
    const iosCommands = ios[0].steps.map((step) => step.cmd).join("\n");
    assert.match(iosCommands, /swiftc -frontend -parse/u);
    assert.match(iosCommands, /swift test/u);
    assert.doesNotMatch(iosCommands, /xcodebuild|simctl/u);
  }
  assert.ok(!plan(["README.md"]).some((job) => job.id === "native_e2e_foundation"));
});

void test("test shards receive their prebuilt native helpers on a clean runner", () => {
  const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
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
    PORACODE_HOSTDB_WRITER_PROBE_BIN: "poracode-hostdb-writer-probe",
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

void test("local helper matrices match the PR runner selection", () => {
  const systems = (path) =>
    plan([path], [], "darwin")
      .filter((job) => job.id === "rust_helper")
      .map((job) => job.os);
  assert.deepEqual(systems("scripts/prepare-execd.mjs"), ["Linux"]);
  assert.deepEqual(systems("native/execd/src/main.rs"), ["Linux", "Windows", "macOS"]);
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
