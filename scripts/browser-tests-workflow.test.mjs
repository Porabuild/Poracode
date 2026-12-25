import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

void test("the browser layout check runs real Chromium for core changes and every master push", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/browser-layout.yml", import.meta.url), "utf8"),
  );
  const ci = parse(await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  assert.equal(workflow.name, "Browser layout tests");
  assert.deepEqual(Object.keys(workflow.on).sort(), ["workflow_call", "workflow_dispatch"]);
  assert.equal(ci.jobs.browser_layout.uses, "./.github/workflows/browser-layout.yml");
  assert.equal(ci.jobs.browser_layout.needs, "changes");
  assert.equal(ci.jobs.changes.outputs.browser_layout, "${{ steps.scope.outputs.browser_layout }}");
  assert.equal(ci.jobs.browser_layout.if, "${{ needs.changes.outputs.browser_layout == 'true' }}");
  assert.ok(ci.jobs.ci_gate.needs.includes("browser_layout"));
  const gate = ci.jobs.ci_gate.steps.at(-1);
  assert.equal(gate.env.BROWSER_LAYOUT_REQUIRED, "${{ needs.changes.outputs.browser_layout }}");
  assert.match(gate.run, /BROWSER_LAYOUT_REQUIRED/u);
  for (const trigger of ["pull_request", "merge_group", "push"]) {
    assert.ok(ci.on[trigger], `${trigger} trigger must exist`);
    assert.equal(ci.on[trigger].paths, undefined);
    assert.equal(ci.on[trigger]["paths-ignore"], undefined);
    assert.ok(ci.on[trigger].branches.includes("master"));
  }

  // Master pushes share one group: the running check finishes and only the newest
  // waiting push is kept (it covers everything since the last green run). A manual
  // run has its own group; superseded pull request runs still cancel.
  assert.equal(
    ci.concurrency.group,
    "${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}",
  );
  assert.equal(ci.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");

  const job = workflow.jobs.browser_layout;
  assert.ok(job, "the browser_layout job must exist");
  assert.equal(job.name, "Browser layout tests");
  const runs = job.steps.map((step) => step.run).filter(Boolean);
  const install = runs.findIndex((run) => run.includes("playwright install --with-deps chromium"));
  const tests = runs.findIndex((run) => run === "bun run test:browser");
  assert.ok(install >= 0 && tests > install, "Chromium is installed before the tests run");

  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts["test:browser"], /--config vitest\.browser\.config\.ts/u);
});
