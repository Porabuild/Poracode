import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { WATCHED_WORKFLOWS } from "./quality-kpis.mjs";

const root = new URL("../", import.meta.url);
const STANDARD_SELF_HOSTED_LABELS = new Set([
  "self-hosted",
  "linux",
  "macos",
  "windows",
  "x64",
  "arm64",
  "arm",
]);

async function workflowFiles() {
  const files = [];
  for (const name of (await readdir(new URL(".github/workflows/", root))).sort()) {
    if (name.endsWith(".yml") || name.endsWith(".yaml")) files.push(`.github/workflows/${name}`);
  }
  return files;
}

async function actionFiles() {
  const files = [];
  const entries = await readdir(new URL(".github/actions/", root), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const actionDir = `.github/actions/${entry.name}/`;
    const children = new Set(await readdir(new URL(actionDir, root)));
    if (children.has("action.yml")) files.push(`${actionDir}action.yml`);
    else if (children.has("action.yaml")) files.push(`${actionDir}action.yaml`);
  }
  return files;
}

function collectUses(file, doc) {
  if (!file.startsWith(".github/workflows/")) {
    return (doc.runs?.steps ?? []).map((step) => step?.uses);
  }
  const refs = [];
  for (const job of Object.values(doc.jobs ?? {})) {
    if (typeof job?.uses === "string") refs.push(job.uses);
    for (const step of job?.steps ?? []) {
      if (typeof step?.uses === "string") refs.push(step.uses);
    }
  }
  return refs;
}

function extractRunnerLabels(runsOn) {
  if (typeof runsOn === "string") return [runsOn];
  if (Array.isArray(runsOn)) return runsOn;
  if (runsOn && typeof runsOn === "object") {
    if (Array.isArray(runsOn.labels)) return runsOn.labels;
    if (typeof runsOn.labels === "string") return [runsOn.labels];
  }
  return [];
}

void test("every third-party GitHub Action or reusable workflow is pinned to a consistent 40-char commit SHA", async () => {
  const pins = new Map();
  for (const file of [...(await workflowFiles()), ...(await actionFiles())]) {
    const doc = parse(await readFile(new URL(file, root), "utf8"));
    for (const uses of collectUses(file, doc)) {
      if (typeof uses !== "string" || uses.startsWith("./")) continue;
      const parts = uses.split("@");
      assert.equal(parts.length, 2, `${file}: ${uses} must have exactly one @<sha> pin`);
      const [action, ref] = parts;
      assert.match(
        ref,
        /^[0-9a-f]{40}$/u,
        `${file}: ${uses} must be pinned to a full 40-char commit SHA`,
      );
      const existing = pins.get(action);
      if (existing) {
        assert.equal(
          ref,
          existing.ref,
          `${file} pins ${action}@${ref}, differing from ${existing.file} (${existing.ref})`,
        );
      } else {
        pins.set(action, { file, ref });
      }
    }
  }
  assert.ok(pins.size > 0, "expected at least one third-party action");
});

void test("every workflow declares top-level permissions, valid job timeouts, and declared runners", async () => {
  const actionlint = parse(await readFile(new URL(".github/actionlint.yaml", root), "utf8"));
  const declaredSelfHosted = new Set(actionlint?.["self-hosted-runner"]?.labels ?? []);

  for (const file of await workflowFiles()) {
    const doc = parse(await readFile(new URL(file, root), "utf8"));
    assert.ok(doc.permissions, `${file} must declare top-level permissions`);

    const on = doc.on ?? {};
    for (const trigger of ["push", "pull_request", "workflow_run"]) {
      const branches = on[trigger]?.branches ?? [];
      for (const stale of ["poracode/v2", "poracode/v4-integration"]) {
        assert.ok(
          !branches.includes(stale),
          `${file} on.${trigger}.branches must not reference deleted branch ${stale}`,
        );
      }
    }

    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (job.uses) {
        assert.equal(
          job["timeout-minutes"],
          undefined,
          `${file} reusable caller job "${jobId}" must not declare timeout-minutes`,
        );
        continue;
      }
      // A PR-specific budget must give both paths a positive, literal timeout.
      const timeout = job["timeout-minutes"];
      assert.ok(
        (typeof timeout === "number" && timeout > 0) ||
          (typeof timeout === "string" &&
            /^\$\{\{ github\.event_name == 'pull_request' && [1-9]\d* \|\| [1-9]\d* \}\}$/u.test(
              timeout,
            )),
        `${file} job "${jobId}" must declare a positive timeout-minutes`,
      );
      const labels = extractRunnerLabels(job["runs-on"]);
      const targetsSelfHosted = labels.some(
        (label) => typeof label === "string" && label.toLowerCase() === "self-hosted",
      );
      if (targetsSelfHosted) {
        const custom = labels.filter(
          (label) =>
            typeof label === "string" && !STANDARD_SELF_HOSTED_LABELS.has(label.toLowerCase()),
        );
        assert.ok(
          declaredSelfHosted.size > 0 &&
            custom.length > 0 &&
            custom.every((label) => declaredSelfHosted.has(label)),
          `${file} job "${jobId}" targets undeclared self-hosted runner labels: ${labels.join(", ")}`,
        );
      }
    }
  }
});

void test("quality reports track existing workflows", async () => {
  const names = new Set();
  for (const file of await workflowFiles()) {
    names.add(parse(await readFile(new URL(file, root), "utf8")).name);
  }
  for (const name of WATCHED_WORKFLOWS) assert.ok(names.has(name), "Missing KPI workflow " + name);
});

const PERMISSION_RANK = { none: 0, read: 1, write: 2 };

function jobEffectivePermissions(doc, job) {
  const top = doc.permissions && typeof doc.permissions === "object" ? doc.permissions : {};
  const local = job?.permissions && typeof job.permissions === "object" ? job.permissions : null;
  // In GitHub Actions, a job-level permissions mapping replaces top-level permissions.
  return local ?? top;
}

void test("reusable workflow callers grant at least every permission requested by their callee jobs", async () => {
  const docs = new Map();
  for (const file of await workflowFiles()) {
    docs.set(file, parse(await readFile(new URL(file, root), "utf8")));
  }
  for (const [callerFile, callerDoc] of docs) {
    for (const [callerJobId, callerJob] of Object.entries(callerDoc.jobs ?? {})) {
      if (typeof callerJob?.uses !== "string" || !callerJob.uses.startsWith("./.github/workflows/"))
        continue;
      const calleeFile = callerJob.uses.slice("./".length);
      const calleeDoc = docs.get(calleeFile);
      assert.ok(calleeDoc, `${callerFile}:${callerJobId} calls missing workflow ${calleeFile}`);
      const granted = jobEffectivePermissions(callerDoc, callerJob);
      for (const [calleeJobId, calleeJob] of Object.entries(calleeDoc.jobs ?? {})) {
        const required = jobEffectivePermissions(calleeDoc, calleeJob);
        for (const [scope, level] of Object.entries(required)) {
          const reqRank = PERMISSION_RANK[level] ?? 0;
          const gotRank = PERMISSION_RANK[granted[scope] ?? "none"] ?? 0;
          assert.ok(
            gotRank >= reqRank,
            `${callerFile} job "${callerJobId}" grants ${scope}:${granted[scope] ?? "none"} but callee ${calleeFile} job "${calleeJobId}" requires ${scope}:${level}`,
          );
        }
      }
    }
  }
});
