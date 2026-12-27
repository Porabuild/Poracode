import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parse } from "yaml";
import { workflowBash } from "./local-ci-runner.mjs";

const load = async (name) =>
  parse(await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"));

void test("both qualification workflows run on master and workflow_dispatch", async () => {
  for (const name of ["ci", "native-ci"]) {
    const workflow = await load(name);
    assert.deepEqual(workflow.on.push.branches, ["master"], `${name} push branches`);
    assert.deepEqual(workflow.on.pull_request.branches, ["master"], `${name} PR branches`);
    assert.ok(Object.hasOwn(workflow.on, "workflow_dispatch"));
  }
});

void test("core qualification has an unconditional gate covering every CI job", async () => {
  const { jobs } = await load("ci");
  assert.ok(jobs.ci_gate, "A workflow conclusion alone must not hide skipped required jobs");
  assert.equal(jobs.ci_gate.name, "Test");
  assert.equal(jobs.ci_gate.if, "${{ always() }}");
  assert.deepEqual(
    [...jobs.ci_gate.needs].sort(),
    Object.keys(jobs)
      .filter((name) => name !== "ci_gate")
      .sort(),
  );
  const step = jobs.ci_gate.steps[0];
  const script = /node - <<'NODE'\n([\s\S]*?)\nNODE/u.exec(step.run)?.[1];
  assert.ok(script, "Execute the actual aggregate gate against failure fixtures");
  const good = Object.fromEntries(jobs.ci_gate.needs.map((name) => [name, { result: "success" }]));
  const evaluate = (
    results,
    {
      core = true,
      browserLayout = core,
      tui = true,
      website = false,
      testPerf = true,
      bloodHelpers = true,
      rustHelper = true,
      mcpRelay = true,
      gitHelper = true,
      hostServices = true,
    } = {},
  ) =>
    spawnSync(process.execPath, ["-e", script], {
      env: {
        ...process.env,
        JOB_RESULTS: JSON.stringify(results),
        CORE_REQUIRED: String(core),
        BROWSER_LAYOUT_REQUIRED: String(browserLayout),
        TUI_REQUIRED: String(tui),
        WEBSITE_REQUIRED: String(website),
        TEST_PERF_REQUIRED: String(testPerf),
        BLOOD_HELPERS_REQUIRED: String(bloodHelpers),
        RUST_HELPER_REQUIRED: String(rustHelper),
        MCP_RELAY_REQUIRED: String(mcpRelay),
        GIT_HELPER_REQUIRED: String(gitHelper),
        HOST_SERVICES_REQUIRED: String(hostServices),
      },
    }).status;
  assert.equal(evaluate(good), 0);
  assert.equal(evaluate({ ...good, browser_layout: undefined }), 1);
  const skippedHelpers = {
    bloodHelpers: false,
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
  };
  const skipped = { result: "skipped" };
  const branchPush = {
    ...good,
    blood_helpers: skipped,
    rust_helper: skipped,
    mcp_relay: skipped,
    git_helper: skipped,
    host_services: skipped,
  };
  assert.equal(evaluate(branchPush, skippedHelpers), 0);
  for (const result of ["skipped", "failure"]) {
    assert.equal(evaluate({ ...branchPush, typecheck: { result } }, skippedHelpers), 1);
  }
  for (const name of jobs.ci_gate.needs) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(evaluate({ ...good, [name]: { result } }), 1, `${name}: ${result}`);
    }
  }
  const rendererOnlyCore = Object.fromEntries(
    jobs.ci_gate.needs.map((name) => [
      name,
      {
        result: [
          "test_perf",
          "blood_helpers",
          "rust_helper",
          "mcp_relay",
          "git_helper",
          "host_services",
        ].includes(name)
          ? "skipped"
          : "success",
      },
    ]),
  );
  assert.equal(
    evaluate(rendererOnlyCore, {
      core: true,
      tui: false,
      testPerf: false,
      bloodHelpers: false,
      rustHelper: false,
      mcpRelay: false,
      gitHelper: false,
      hostServices: false,
    }),
    0,
  );
  assert.equal(
    evaluate(
      { ...rendererOnlyCore, browser_layout: skipped },
      {
        core: true,
        browserLayout: false,
        tui: false,
        testPerf: false,
        ...skippedHelpers,
      },
    ),
    0,
  );
  const documentationOnly = Object.fromEntries(
    jobs.ci_gate.needs.map((name) => [
      name,
      { result: ["changes", "fmt"].includes(name) ? "success" : "skipped" },
    ]),
  );
  assert.equal(
    evaluate(documentationOnly, {
      core: false,
      tui: false,
      testPerf: false,
      bloodHelpers: false,
      rustHelper: false,
      mcpRelay: false,
      gitHelper: false,
      hostServices: false,
    }),
    0,
  );
  assert.equal(evaluate(documentationOnly, { core: null }), 1);
  const tuiOnly = { ...skippedHelpers, core: false, tui: true, testPerf: false };
  assert.equal(evaluate({ ...documentationOnly, typecheck: { result: "success" } }, tuiOnly), 0);
  assert.equal(evaluate(documentationOnly, tuiOnly), 1);
  const websiteOnly = { ...tuiOnly, tui: false, website: true };
  assert.equal(
    evaluate({ ...documentationOnly, typecheck: { result: "success" } }, websiteOnly),
    0,
  );
  assert.equal(evaluate(documentationOnly, websiteOnly), 1);
});

void test("the nightly PWA deploys only from the nightly release, at the released commit", async () => {
  const workflow = await load("release-nightly");
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.concurrency.group, "release-nightly");
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  const job = workflow.jobs.deploy_pwa;
  assert.deepEqual(job.needs, ["prepare", "release"]);
  assert.equal(job.if, "${{ !inputs.dry_run && needs.prepare.outputs.skip != 'true' }}");
  assert.equal(job.environment, "mobile-web");
  assert.deepEqual(job.permissions, { contents: "read" });
  const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "${{ needs.prepare.outputs.source_ref }}");
  assert.equal(checkout.with["persist-credentials"], false);
  const publish = job.steps.find((step) => step.name === "Deploy and update nightly alias");
  const upload = publish.run.indexOf("vercel deploy --prebuilt");
  const alias = publish.run.indexOf("vercel alias set");
  assert.ok(upload >= 0 && upload < alias);
  // Vercel's preview environment is what selects the nightly channel.
  const pull = job.steps.find((step) => step.name === "Pull Vercel environment");
  assert.match(pull.run, /--environment=preview/u);
  assert.ok(job.steps.every((step) => !/--prod\b/u.test(step.run ?? "")));
  assert.equal(job.env.NIGHTLY_ALIAS, "app-nightly.poracode.com");
});

void test("rerunning an older nightly cannot move the PWA alias backwards", async () => {
  const { deploy_pwa: job } = (await load("release-nightly")).jobs;
  const guard = job.steps[0];
  assert.equal(guard.name, "Require the newest nightly");
  assert.equal(guard.shell, "bash", "pipefail must stop the job when the tag lookup fails");
  const run = (tag, mockGh) =>
    spawnSync(workflowBash(), ["-eo", "pipefail", "-c", `gh() { ${mockGh}; }\n${guard.run}`], {
      env: { ...process.env, ...job.env, GITHUB_REPOSITORY: "o/r", RELEASE_TAG: tag },
      encoding: "utf8",
    }).status;
  const published = "printf '%s\\n' 202612240147 202612221025";
  assert.equal(run("v1.2.0-nightly.202612240147", published), 0);
  assert.equal(run("v1.3.0-nightly.202612221025", published), 1);
  assert.notEqual(run("v1.2.0-nightly.202612240147", "return 1"), 0);
});

void test("native qualification preserves every existing contract, build, and foundation prerequisite", async () => {
  const { jobs } = await load("native-ci");
  assert.equal(jobs.native_gate.name, "Native required gate");
  assert.equal(jobs.native_gate.if, "${{ always() }}");
  assert.deepEqual([...jobs.native_gate.needs].sort(), [
    "android",
    "android_api34_runtime",
    "android_api37_runtime",
    "changes",
    "ios",
    "ios_compile",
    "ios_swift_contracts",
    "ios_ui",
    "native_e2e_foundation",
    "remote_v3_contract",
    "server_install_qualification",
  ]);
  const script = /node - <<'NODE'\n([\s\S]*?)\nNODE/u.exec(jobs.native_gate.steps[0].run)?.[1];
  assert.ok(script, "Execute the native aggregate gate against scope fixtures");
  const evaluate = (scope, overrides = {}) => {
    const {
      android,
      ios,
      iosAppTests = ios,
      iosCompile = ios && !iosAppTests,
      shared,
      full,
      androidRuntime = android && full,
      iosUi = false,
      serverInstall = shared && full,
    } = scope;
    const contract = "contract" in scope ? scope.contract : shared;
    const required = {
      changes: true,
      remote_v3_contract: contract,
      android,
      android_api34_runtime: androidRuntime,
      android_api37_runtime: androidRuntime,
      ios: iosAppTests,
      ios_compile: iosCompile,
      ios_swift_contracts: ios,
      ios_ui: iosUi,
      native_e2e_foundation: shared,
      server_install_qualification: serverInstall,
    };
    const results = Object.fromEntries(
      Object.entries(required).map(([name, needed]) => [
        name,
        { result: needed ? "success" : "skipped" },
      ]),
    );
    for (const [name, result] of Object.entries(overrides)) results[name] = { result };
    return spawnSync(process.execPath, ["-e", script], {
      env: {
        ...process.env,
        JOB_RESULTS: JSON.stringify(results),
        ANDROID_REQUIRED: String(android),
        ANDROID_RUNTIME_REQUIRED: String(androidRuntime),
        IOS_REQUIRED: String(ios),
        IOS_COMPILE_REQUIRED: String(iosCompile),
        IOS_APP_TESTS_REQUIRED: String(iosAppTests),
        IOS_UI_REQUIRED: String(iosUi),
        SERVER_INSTALL_REQUIRED: String(serverInstall),
        CONTRACT_REQUIRED: String(contract),
        SHARED_REQUIRED: String(shared),
        FULL_REQUIRED: String(full),
      },
    }).status;
  };
  for (const scope of [
    { android: false, ios: false, contract: false, shared: false, full: false },
    { android: true, ios: false, contract: false, shared: false, full: false },
    { android: false, ios: true, contract: false, shared: false, full: false },
    { android: false, ios: false, contract: false, shared: true, full: false },
    { android: false, ios: false, contract: true, shared: true, full: false },
    { android: true, ios: true, contract: true, shared: true, full: false },
    { android: true, ios: true, contract: true, shared: true, full: true },
    { android: true, ios: true, contract: true, shared: true, full: true, iosUi: true },
  ]) {
    assert.equal(evaluate(scope), 0, JSON.stringify(scope));
  }
  assert.equal(
    evaluate(
      { android: true, ios: false, shared: false, full: true },
      { android_api37_runtime: "skipped" },
    ),
    1,
  );
  assert.equal(evaluate({ android: undefined, ios: false, shared: false, full: false }), 1);
  assert.equal(
    evaluate({ android: false, ios: false, contract: undefined, shared: false, full: false }),
    1,
  );
  assert.equal(evaluate({ android: false, ios: false, shared: false, full: undefined }), 1);
  const androidPr = { android: true, androidRuntime: false, ios: false, shared: false, full: true };
  const androidMerge = { ...androidPr, android: false, androidRuntime: true };
  assert.equal(evaluate(androidPr), 0);
  assert.equal(evaluate(androidPr, { android: "skipped" }), 1);
  assert.equal(evaluate({ ...androidPr, androidRuntime: "" }), 1);
  assert.equal(evaluate(androidMerge), 0);
  for (const name of ["android_api34_runtime", "android_api37_runtime"]) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(evaluate(androidMerge, { [name]: result }), 1);
    }
  }
  const iosScope = { android: false, ios: true, shared: false, full: false };
  const iosPr = { ...iosScope, full: true, iosAppTests: false };
  const iosMerge = { ...iosScope, full: true, ios: false, iosAppTests: true };
  assert.equal(evaluate(iosPr), 0);
  assert.equal(evaluate(iosMerge), 0);
  assert.equal(evaluate({ ...iosPr, iosAppTests: "" }), 1);
  for (const result of ["failure", "cancelled", "skipped"]) {
    assert.equal(evaluate(iosPr, { ios_swift_contracts: result }), 1);
    assert.equal(evaluate(iosPr, { ios_compile: result }), 1);
    assert.equal(evaluate(iosMerge, { ios: result }), 1);
    assert.equal(evaluate(iosScope, { ios_swift_contracts: result }), 1);
    assert.equal(evaluate(iosScope, { ios: result }), 1);
    assert.equal(evaluate({ ...iosScope, full: true, iosUi: true }, { ios_ui: result }), 1);
  }
  assert.equal(evaluate({ ...iosScope, iosUi: "" }), 1);
  assert.equal(evaluate({ ...iosScope, serverInstall: "" }), 1);
  const mobile = {
    android: true,
    ios: true,
    shared: true,
    full: true,
    iosUi: true,
    serverInstall: false,
  };
  assert.equal(evaluate(mobile), 0);
  assert.equal(evaluate(mobile, { server_install_qualification: "success" }), 1);
  assert.equal(
    evaluate({ ...mobile, serverInstall: true }, { server_install_qualification: "skipped" }),
    1,
  );
  assert.equal(evaluate({ ...iosScope, full: true }, { ios_ui: "success" }), 1);
});

void test("each portable Swift contract suite is required, isolated, and fails closed", async () => {
  const { jobs } = await load("native-ci");
  const contracts = jobs.ios_swift_contracts;
  assert.equal(contracts.needs, "changes");
  assert.equal(jobs.ios.needs, "changes");
  assert.equal(contracts["timeout-minutes"], 20);
  const step = contracts.steps.find((item) => item.name === "Run portable Swift contract suites");
  assert.ok(step);
  assert.equal(step.shell, "bash");
  assert.equal(step["continue-on-error"], undefined);
  assert.match(step.run, /--jobs 1/);
  assert.match(step.run, /--scratch-path "\$RUNNER_TEMP\/poracode-swift-contracts\/\$suite"/);
  const suites = ["PortForwarding", "BrowserMirror", "GitHubOperations", "AdvancedOperations"];
  assert.ok(step.run.includes(`suites=(${suites.join(" ")})`));
  assert.match(step.run, /if ! wait/);
  await mkdir(new URL("../tmp/", import.meta.url), { recursive: true });
  const temporary = await mkdtemp(
    resolve(fileURLToPath(new URL("../tmp/", import.meta.url)), "swift-gate-"),
  );
  try {
    const mockSwift = `swift() { echo "running:$*"; case "$*" in *"$FAIL_SUITE"*) return 7;; esac; };\n`;
    const bash = workflowBash();
    for (const failing of ["not-a-suite", ...suites]) {
      const result = spawnSync(bash, ["-c", mockSwift + step.run], {
        env: { ...process.env, RUNNER_TEMP: temporary, FAIL_SUITE: failing },
        encoding: "utf8",
      });
      assert.equal(result.status, failing === "not-a-suite" ? 0 : 1, result.stderr);
    }
    const evidence = contracts.steps.find((item) => item.name === "Upload Swift contract evidence");
    assert.ok(evidence.with.path.includes("poracode-swift-contracts/*.log"));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
