import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

const WORKFLOW_PATH = new URL(
  "../.github/workflows/windows-wsl-qualification.yml",
  import.meta.url,
);

const HOSTED_JOB = "hosted_nat";
const PROVISION_STEP = "Provision the WSL lab (NAT + sshd)";
async function readWorkflow() {
  return parse(await readFile(WORKFLOW_PATH, "utf8"));
}

function stepByName(job, name) {
  return job.steps.find((step) => step.name === name);
}

void test("the workflow never runs on push or pull_request", async () => {
  const workflow = await readWorkflow();
  assert.deepEqual(Object.keys(workflow.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(workflow.on.push, undefined);
  assert.equal(workflow.on.pull_request, undefined);
  assert.deepEqual(workflow.permissions, { contents: "read" });
});

void test("the schedule is weekly, off-minute, and is the only scheduled trigger", async () => {
  const workflow = await readWorkflow();
  assert.equal(workflow.on.schedule.length, 1);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = workflow.on.schedule[0].cron.split(" ");
  assert.notEqual(minute, "0", "the cron must stay off the hour mark");
  assert.notEqual(minute, "30", "the cron must stay off the half-hour mark");
  assert.equal(dayOfMonth, "*");
  assert.equal(month, "*");
  assert.ok(Number(dayOfWeek) >= 0 && Number(dayOfWeek) <= 6);
  assert.ok(Number(hour) >= 0 && Number(hour) <= 23);
});

void test("the hosted NAT leg stays on windows-latest, time-bounded, NAT-only", async () => {
  const workflow = await readWorkflow();
  assert.deepEqual(Object.keys(workflow.jobs), [HOSTED_JOB]);
  const job = workflow.jobs[HOSTED_JOB];
  assert.equal(job["runs-on"], "windows-latest");
  assert.equal(typeof job["timeout-minutes"], "number");
  assert.ok(job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 360, "hosted cap is 360m");

  const provision = stepByName(job, PROVISION_STEP);
  assert.ok(provision, "the hosted leg must provision the lab");
  assert.match(provision.run, /--mode nat\b/u);
  assert.match(provision.run, /--with-sshd/u);
  assert.match(provision.run, /--rootfs-sha256 "\$WSL_ROOTFS_SHA256"/u);
  assert.equal(job.env.WSL_ROOTFS_SHA256, "${{ vars.WSL_ROOTFS_SHA256 }}");
  assert.equal(provision.env.WSL_LAB_EVIDENCE_DIR, "${{ runner.temp }}/windows-wsl-lab-evidence");
  assert.equal(provision.env.WSL_LAB_STATE_DIR, "${{ runner.temp }}/windows-wsl-lab-state");
  assert.match(provision.run, /--out "\$WSL_LAB_EVIDENCE_DIR"/u);
  assert.match(provision.run, /--state "\$WSL_LAB_STATE_DIR"/u);
  assert.match(provision.run, /set -euo pipefail/u);
  assert.doesNotMatch(
    provision.run,
    /--mode mirrored/u,
    "hosted Windows Server must never claim mirrored mode",
  );
});

void test("the hosted leg drives the fail-closed suite with the lab manifest wired in", async () => {
  const workflow = await readWorkflow();
  const job = workflow.jobs[HOSTED_JOB];
  const suite = job.steps.find((step) => step.run?.includes("tests/real-wsl/vitest.config.ts"));
  assert.ok(suite, `${HOSTED_JOB} must run the real-WSL suite`);
  assert.match(suite.run, /vitest run --configLoader runner/u);
  assert.match(suite.run, /tee "\$WSL_LAB_EVIDENCE_DIR\/real-wsl-suite\.log"/u);
  assert.equal(suite.env.PORACODE_WSL_LAB, "1");
  assert.equal(
    suite.env.PORACODE_WSL_LAB_JSON,
    "${{ runner.temp }}/windows-wsl-lab-evidence/lab.json",
  );
  assert.equal(suite.env.WSL_LAB_EVIDENCE_DIR, "${{ runner.temp }}/windows-wsl-lab-evidence");
});

void test("the hosted leg runs the self-tests before spending lab time", async () => {
  const workflow = await readWorkflow();
  const job = workflow.jobs[HOSTED_JOB];
  const selfTests = job.steps.find((step) => step.name === "Lab and workflow self-tests");
  assert.ok(selfTests, `${HOSTED_JOB} must run the regression tests first`);
  assert.match(selfTests.run, /ci-windows-wsl-lab\.test\.mjs/u);
  assert.match(selfTests.run, /windows-wsl-qualification-workflow\.test\.mjs/u);
});

void test("evidence uploads on success and failure but never on cancellation", async () => {
  const workflow = await readWorkflow();
  const job = workflow.jobs[HOSTED_JOB];
  const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact"));
  assert.ok(upload, `${HOSTED_JOB} must upload its evidence`);
  assert.match(upload.if, /!\s*cancelled\(\)/u, `${HOSTED_JOB} evidence uploads on failure`);
  assert.doesNotMatch(upload.if, /always\(\)/u, "evidence must not upload on cancellation");
  assert.equal(upload.with["if-no-files-found"], "warn");
  assert.match(upload.with.path, /windows-wsl-lab-evidence/u);
  assert.ok(upload.with["retention-days"] > 0);
});

void test("the hosted leg cleans up only lab-owned state", async () => {
  const workflow = await readWorkflow();
  const job = workflow.jobs[HOSTED_JOB];
  const cleanup = job.steps.find((step) => step.run?.includes("ci-windows-wsl-lab.mjs cleanup"));
  assert.ok(cleanup, `${HOSTED_JOB} must clean up its lab`);
  assert.match(cleanup.if, /always\(\)/u, "cleanup runs after success, failure, and cancellation");
  assert.match(cleanup.run, /--state "\$WSL_LAB_STATE_DIR"/u);
  assert.equal(cleanup.env.WSL_LAB_STATE_DIR, "${{ runner.temp }}/windows-wsl-lab-state");
});

void test("every third-party action stays pinned to a 40-char commit SHA", async () => {
  const workflow = await readWorkflow();
  for (const step of workflow.jobs[HOSTED_JOB].steps) {
    if (step.uses === undefined || step.uses.startsWith("./")) continue;
    const parts = step.uses.split("@");
    assert.equal(parts.length, 2, `${HOSTED_JOB} step "${step.name ?? step.uses}" must pin a SHA`);
    assert.match(
      parts[1],
      /^[0-9a-f]{40}$/u,
      `${HOSTED_JOB} step "${step.name ?? parts[0]}" must be pinned to a full 40-char commit SHA`,
    );
  }
});

void test("runs serialize through a non-cancelling concurrency group", async () => {
  const workflow = await readWorkflow();
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.match(workflow.concurrency.group, /windows-wsl-qualification/u);
});

void test("the workflow pins a bash shell so the POSIX run steps are honest", async () => {
  const workflow = await readWorkflow();
  assert.equal(workflow.defaults?.run?.shell, "bash");
});
