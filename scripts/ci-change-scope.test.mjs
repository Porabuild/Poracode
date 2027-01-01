import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { parse as parseToml } from "smol-toml";

import lintStaged from "../lint-staged.config.js";
import {
  classifyChanges,
  fullScope,
  pullRequestScope,
  SHARED_RENDERER_ONLY_FILES,
} from "./ci-change-scope.mjs";
import { rendererFastTestFiles } from "./renderer-fast-test-files.mjs";

void test("documentation-only changes skip expensive CI lanes", () => {
  assert.deepEqual(
    classifyChanges([
      "README.md",
      "docs/STANDALONE_SERVER.md",
      ".github/PULL_REQUEST_TEMPLATE.md",
      ".agents/docs/architecture.md",
      ".agents/skills/verify/SKILL.md",
    ]),
    {
      core: false,
      tui: false,
      testPerf: false,
      testProjects: "all",
      rustHelper: false,
      mcpRelay: false,
      gitHelper: false,
      hostServices: false,
      nativeContract: false,
      nativeAndroid: false,
      nativeIos: false,
      nativeShared: false,
    },
  );
});

void test("markdown that ships or feeds tests runs the core lanes", () => {
  for (const path of [
    "resources/plugins/subagent-delegation/skills/subagent-delegation/SKILL.md",
    "resources/skills/skill-creator-poracode/SKILL.md",
    "src/supervisor/agents/codex/protocol/README.md",
    "packages/poracode-cli/README.md",
    "protocol/remote/v3/NATIVE_PROTOCOL_POLICY.md",
    "tui/opencode/UPSTREAM.md",
  ]) {
    assert.equal(classifyChanges([path]).core, true, path);
  }
});

void test("platform-only changes run only the affected native clients", () => {
  assert.deepEqual(classifyChanges(["android/app/build.gradle.kts", "docs/MOBILE_DEV.md"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: true,
    nativeIos: false,
    nativeShared: false,
  });
  assert.deepEqual(classifyChanges(["ios/App/App/App.swift"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: true,
    nativeShared: false,
  });
  assert.deepEqual(classifyChanges(["android/app/build.gradle.kts", "ios/App/App/App.swift"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: true,
    nativeIos: true,
    nativeShared: false,
  });
});

void test("uncertain and classifier changes run every qualification lane", () => {
  for (const path of ["scripts/ci-change-scope.mjs", "unrecognized-root/file.txt"]) {
    assert.deepEqual(classifyChanges([path]), fullScope(), path);
  }
  assert.deepEqual(classifyChanges([]), fullScope());
});

void test("classifier edits keep the fast tier on PRs and leave the full matrix to master", () => {
  for (const path of ["scripts/ci-change-scope.mjs", "scripts/ci-pr-evidence.mjs"]) {
    assert.partialDeepStrictEqual(pullRequestScope([path], true), {
      preflight: true,
      core: true,
      testProjects: "node",
      hostServices: false,
      nativeAndroid: false,
      nativeIos: false,
      nativeShared: false,
      nativeServerInstall: false,
    });
    // Other files in the same PR still select their own lanes.
    assert.partialDeepStrictEqual(pullRequestScope([path, "native/hostd/src/http.rs"], true), {
      hostServices: true,
      hostServicesRunners: ["ubuntu-latest"],
      gitHelper: false,
    });
  }
  assert.equal(
    pullRequestScope(["scripts/ci-change-scope.mjs", "unrecognized-root/file.txt"], true).preflight,
    false,
  );
});

void test("renderer-fast manifest and shared toolchain changes use the Vitest configuration's CI scope", () => {
  const configScope = classifyChanges(["vitest.config.ts"]);
  assert.equal(configScope.testProjects, "all");
  for (const path of [
    "scripts/renderer-fast-test-files.mjs",
    "scripts/renderer-fast-test-files.d.mts",
    ".github/actions/windows-defender-exclusions/action.yml",
  ]) {
    assert.deepEqual(classifyChanges([path]), configScope, path);
  }
});

void test("native jobs include the assets, build drivers and harnesses they consume outside their platform trees", () => {
  for (const [path, lane] of [
    ["public/notification.mp3", "nativeIos"],
    ["scripts/native-e2e.mjs", "nativeAndroid"],
    ["tests/native-e2e/harness/cli.ts", "nativeAndroid"],
    ["src/renderer/state/remote/runtimeRequests.ts", "nativeShared"],
    ["scripts/lib/native-helper-prepare.mjs", "gitHelper"],
    ["src/shared/contracts/mcpApps.ts", "mcpRelay"],
    ["native/hostd/src/native_supervisor/wsl.rs", "gitHelper"],
    ["native/hostd/src/native_supervisor/wsl.rs", "mcpRelay"],
  ]) {
    assert.equal(classifyChanges([path])[lane], true, path);
  }
});

void test("protocol and native workflow changes run native contract, foundation, and mobile clients", () => {
  assert.deepEqual(classifyChanges(["protocol/remote/v3/generated/schema.json"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: true,
    nativeAndroid: true,
    nativeIos: true,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges([".github/workflows/native-ci.yml"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: true,
    nativeAndroid: true,
    nativeIos: true,
    nativeShared: true,
  });
});

void test("server, provider, shared, and lockfile changes scope native, perf, TUI, and test projects", () => {
  assert.deepEqual(classifyChanges(["src/server/server.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["src/supervisor/agents/devin/adapter.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["src/main/window.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: false,
  });
  assert.deepEqual(classifyChanges(["src/shared/remote/protocol.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: true,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["bun.lock"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: true,
    gitHelper: true,
    hostServices: true,
    nativeContract: true,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["package.json"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: true,
    gitHelper: true,
    hostServices: true,
    nativeContract: true,
    nativeAndroid: true,
    nativeIos: false,
    nativeShared: true,
  });
  assert.equal(
    classifyChanges(["src/renderer/App.tsx", "src/server/server.ts"]).testProjects,
    "all",
  );
});

void test("workspace inputs trigger every Rust helper lane", () => {
  for (const path of [
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "native/rustfmt.toml",
    "native/.cargo/config.toml",
    "native/execd/Cargo.toml",
    "native/execd/.cargo/config.toml",
    "native/git-helper/Cargo.toml",
    "native/mcp-relay/.cargo/config.toml",
    "native/crates/poracode-terminal/Cargo.toml",
    "native/crates/poracode-terminal/src/lib.rs",
    "scripts/lib/native-artifact-cache.mjs",
    "scripts/lib/native-helper-prepare.mjs",
  ]) {
    const scope = classifyChanges([path]);
    assert.equal(scope.rustHelper, true, path);
    assert.equal(scope.mcpRelay, true, path);
    assert.equal(scope.gitHelper, true, path);
    assert.equal(scope.hostServices, true, path);
  }
});

void test("Rust helper jobs run for their own helper or parity surfaces", () => {
  for (const path of [
    "native/pty-job-owner/main.rs",
    "native/server-service-launcher/main.rs",
    "native/execd/src/windows_runtime.rs",
    "native/wslfs/src/main.rs",
    "native/wslexec/src/main.rs",
    "scripts/prepare-execd.mjs",
    "scripts/prepare-execd.test.mjs",
    "src/build/nativeLauncherIdentity.ts",
    "src/shared/contracts/execd.ts",
    "src/shared/contracts/execdArtifact.ts",
    "src/shared/execdArtifact.ts",
  ]) {
    const scope = classifyChanges([path]);
    assert.equal(scope.rustHelper, true, path);
    assert.equal(scope.mcpRelay, false, path);
    assert.equal(scope.gitHelper, false, path);
    assert.equal(scope.hostServices, false, path);
  }
  assert.deepEqual(classifyChanges(["native/computer-use-helper/src/lib.rs"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: true,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["native/mcp-relay/src/main.rs"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: true,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  // The host links the relay library, so a library change runs the host tests.
  assert.equal(classifyChanges(["native/mcp-relay/src/framing.rs"]).hostServices, true);
  assert.deepEqual(classifyChanges(["src/supervisor/mcp/mcpHttpRelay.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: true,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["native/git-helper/src/lib.rs"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: true,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.deepEqual(classifyChanges(["src/supervisor/git/gitNativeHelperClient.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: true,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  for (const path of [
    "src/supervisor/projectWatcher.ts",
    "src/supervisor/projectWatcherClient.ts",
    "src/supervisor/projectWatcherWorker.test.ts",
  ]) {
    const scope = classifyChanges([path]);
    assert.equal(scope.gitHelper, true, path);
    assert.equal(scope.hostServices, false, path);
  }
});

void test("isolated Rust quality dependencies do not rebuild shipping helpers", () => {
  const scope = classifyChanges(["native/quality/Cargo.toml"]);
  for (const key of ["hostServices", "rustHelper", "mcpRelay", "gitHelper"]) {
    assert.equal(scope[key], false, key);
  }
});

void test("quality checks cover the models, their production code and the compiler", () => {
  for (const path of [
    "native/quality/Cargo.lock",
    "native/quality/fuzz/fuzz_targets/decode.rs",
    "native/crates/poracode-framing/src/lib.rs",
    "native/hostd/src/native_supervisor/execd_client.rs",
    "native/hostd/src/native_supervisor/execd_client/transport.rs",
    "native/rust-toolchain.toml",
  ]) {
    assert.equal(pullRequestScope([path], true).rustQuality, true, path);
    assert.equal(pullRequestScope([path]).rustQuality, true, path);
  }
  assert.equal(pullRequestScope(["src/renderer/app.tsx"]).rustQuality, false);
});

void test("PR preflight keeps checks fast and Linux-only while integration runs keep full coverage", () => {
  // Rust crate edits run Linux-only on preflight PRs and full 3-OS on integration runs.
  const execdPreflight = pullRequestScope(["native/execd/src/windows_runtime.rs"], true);
  assert.equal(execdPreflight.preflight, true);
  assert.equal(execdPreflight.rustHelper, true);
  assert.deepEqual(execdPreflight.rustHelperRunners, ["ubuntu-latest"]);
  assert.equal(execdPreflight.browserLayout, false);
  assert.equal(execdPreflight.nativeShared, false);
  assert.equal(execdPreflight.testProjects, "node");
  assert.equal(execdPreflight.tui, false);

  const execdFull = pullRequestScope(["native/execd/src/windows_runtime.rs"], false);
  assert.deepEqual(execdFull.rustHelperRunners, [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ]);
  assert.equal(execdFull.browserLayout, true);
  assert.equal(execdFull.nativeShared, true);
  assert.equal(execdFull.testProjects, "all");

  // hostd changes still run all unit-test projects so renderer loopback tests run,
  // while keeping Rust matrix Linux-only and deferring browser layout + foundation to master.
  const hostdPreflight = pullRequestScope(["native/hostd/src/http.rs"], true);
  assert.equal(hostdPreflight.hostServices, true);
  assert.deepEqual(hostdPreflight.hostServicesRunners, ["ubuntu-latest"]);
  assert.equal(hostdPreflight.testProjects, "all");
  assert.equal(hostdPreflight.browserLayout, false);
  assert.equal(hostdPreflight.nativeShared, false);

  // Renderer edits keep browser layout and renderer unit tests, skipping host/native lanes.
  const rendererPreflight = pullRequestScope(["src/renderer/App.tsx"], true);
  assert.equal(rendererPreflight.browserLayout, true);
  assert.equal(rendererPreflight.testProjects, "renderer");
  assert.equal(rendererPreflight.tui, false);

  // Direct native-e2e / protocol edits still run nativeShared on preflight PRs.
  assert.equal(
    pullRequestScope(["tests/native-e2e/realHost.smoke.test.ts"], true).nativeShared,
    true,
  );
  assert.equal(pullRequestScope(["protocol/remote/v3/schema.json"], true).nativeShared, true);
  assert.equal(pullRequestScope(["protocol/remote/v3/schema.json"], true).nativeAndroid, true);
  assert.equal(pullRequestScope(["protocol/remote/v3/schema.json"], true).nativeIos, false);

  // package.json-only edits defer Android Compose and nativeShared to master on preflight PRs,
  // while android/ edits still run Android Compose immediately on PRs.
  const pkgPreflight = pullRequestScope(["package.json"], true);
  assert.equal(pkgPreflight.nativeAndroid, false);
  assert.equal(pkgPreflight.nativeShared, false);
  assert.equal(pkgPreflight.browserLayout, true);
  assert.equal(pullRequestScope(["android/app/build.gradle.kts"], true).nativeAndroid, true);

  // Non-vite scripts and workflow edits scope Vitest to node-only on preflight PRs.
  const scriptPreflight = pullRequestScope(["scripts/check-changed.mjs"], true);
  assert.equal(scriptPreflight.testProjects, "node");
  assert.equal(scriptPreflight.tui, false);
  assert.equal(scriptPreflight.browserLayout, false);
  assert.equal(scriptPreflight.nativeShared, false);
});

void test("CI test shards cache Vitest module transforms on master and restore read-only on PRs", async () => {
  const core = parse(
    await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const steps = core.jobs.test_shard.steps;
  const installIdx = steps.findIndex((step) => step.name === "Install dependencies");
  const saveIdx = steps.findIndex(
    (step) => step.name === "Cache Vitest module transforms (master)",
  );
  const restoreIdx = steps.findIndex((step) => step.name === "Restore Vitest module transforms");
  const shardIdx = steps.findIndex((step) => step.name === "Test shard");
  assert.ok(
    installIdx >= 0 && saveIdx > installIdx && restoreIdx > saveIdx && shardIdx > restoreIdx,
  );
  assert.equal(steps[saveIdx].if, "github.ref == 'refs/heads/master'");
  assert.match(steps[saveIdx].uses, /^actions\/cache@/u);
  assert.equal(steps[saveIdx].with.path, "node_modules/.vitest-cache");
  assert.equal(steps[restoreIdx].if, "github.ref != 'refs/heads/master'");
  assert.match(steps[restoreIdx].uses, /^actions\/cache\/restore@/u);
  assert.deepEqual(steps[restoreIdx].with, steps[saveIdx].with);
});

void test("Rust development guidance and stable CI track the native toolchain", async () => {
  const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const pin = parseToml(await read("native/rust-toolchain.toml")).toolchain.channel;
  const baseline = parseToml(await read("native/Cargo.toml")).workspace.package;
  const skill = await read(".agents/skills/rust-development/SKILL.md");
  assert.ok(skill.includes(`Rust ${pin}, Edition ${baseline.edition}`));
  assert.ok(skill.includes(`Rust ${baseline["rust-version"]} minimum`));
  for (const file of ["ci.yml", "native-ci.yml", "rust-quality.yml"]) {
    const workflow = parse(await read(`.github/workflows/${file}`));
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("dtolnay/rust-toolchain@")) continue;
        const channel = step.with.toolchain;
        if (!channel.startsWith("nightly-")) assert.equal(channel, pin, file);
      }
    }
  }
});

void test("host service source and preparation changes run only the host services lane", () => {
  for (const path of [
    "scripts/rust-idle-qualify.mjs",
    "native/quality/src/bin/macos-counters.rs",
    "native/hostdb-writer/src/main.rs",
    "native/hostdb-writer/src/writer/cluster2.rs",
    "native/hostd/src/http.rs",
    "native/usage-scanner/src/lib.rs",
    "scripts/prepare-usage-scanner.mjs",
    "src/shared/host/db/rustWriter.ts",
    "packages/agents-usage/src/openRouterPricing.ts",
    "scripts/prepare-hostdb-writer.mjs",
    "scripts/prepare-hostdb-writer.test.mjs",
    "scripts/prepare-hostd.mjs",
    "scripts/generate-hostdb-usage-pricing.mjs",
    "src/shared/sshRemoteShell.ts",
    "src/shared/sshRemoteScripts.ts",
    "src/shared/remote/protocol/core.ts",
    "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json",
    "protocol/remote/v3/generated/ir.json",
  ]) {
    const scope = classifyChanges([path]);
    assert.equal(scope.hostServices, true, path);
    assert.equal(scope.rustHelper, false, path);
    assert.equal(scope.mcpRelay, false, path);
    assert.equal(scope.gitHelper, false, path);
  }
  assert.deepEqual(classifyChanges(["native/hostd/src/main.rs"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: true,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: true,
  });
  assert.equal(classifyChanges(["native/hostdb-writer/Cargo.toml"]).hostServices, true);
});

void test("renderer-only shared layout helpers do not trigger server install or native contract qualification", async () => {
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const { globSync } = await import("node:fs");
  const { relative, sep } = await import("node:path");
  const { scanSourceReferences } = await import("./architecture-imports/scanner.mjs");
  const { createResolver } = await import("./architecture-imports/resolver.mjs");
  const resolver = createResolver({ rootDir: repository });
  const nonRendererSources = globSync(
    [
      "src/**/*.{ts,tsx,mts,cts,mjs,cjs,js}",
      "packages/**/*.{ts,tsx,mts,cts,mjs,cjs,js}",
      "protocol/**/*.{ts,tsx,mts,cts,mjs,cjs,js}",
      "scripts/**/*.{ts,tsx,mts,cts,mjs,cjs,js}",
    ],
    {
      cwd: repository,
      exclude: [
        "src/renderer/**",
        "**/*.test.*",
        "**/*.spec.*",
        "**/node_modules/**",
        "**/dist/**",
      ],
    },
  );
  const excludedSet = new Set(SHARED_RENDERER_ONLY_FILES);
  for (const path of SHARED_RENDERER_ONLY_FILES) {
    const scope = pullRequestScope([path]);
    assert.equal(scope.nativeServerInstall, false, `${path} must not trigger server install`);
    assert.equal(scope.nativeContract, false, `${path} must not trigger remote-v3 contract`);
    assert.equal(scope.nativeShared, false, `${path} must not trigger native foundation`);
    // Keep testProjects="all" during preflight so node-project tests (e.g. src/shared/*.test.ts) still run.
    assert.equal(
      pullRequestScope([path], true).testProjects,
      "all",
      `${path} preflight must keep node-project unit tests`,
    );
  }
  for (const source of nonRendererSources) {
    if (excludedSet.has(source)) continue;
    const absoluteSource = join(repository, source);
    const text = await readFile(absoluteSource, "utf8");
    for (const ref of scanSourceReferences(text, source)) {
      if (ref.typeOnly || !ref.specifier) continue;
      const target = resolver.resolve(ref.specifier, absoluteSource);
      if (target?.kind === "file") {
        const repoRel = relative(repository, target.path).split(sep).join("/");
        if (excludedSet.has(repoRel)) {
          assert.fail(
            `${repoRel} is listed in SHARED_RENDERER_ONLY_FILES but has a non-type runtime ${ref.kind} import in ${source}:${ref.line}`,
          );
        }
      }
    }
  }
});

void test("renderer and separately shipped surfaces do not start native clients or Rust helpers", () => {
  for (const path of [
    "src/renderer/App.tsx",
    "chrome-extension/manifest.json",
    "branding/assets/icon.svg",
  ]) {
    assert.deepEqual(
      classifyChanges([path]),
      {
        core: true,
        tui: true,
        testPerf: true,
        testProjects: "all",
        rustHelper: false,
        mcpRelay: false,
        gitHelper: false,
        hostServices: false,
        nativeContract: false,
        nativeAndroid: false,
        nativeIos: false,
        nativeShared: false,
      },
      path,
    );
  }
  assert.deepEqual(classifyChanges(["website/package.json"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: false,
  });
  assert.deepEqual(classifyChanges(["tui/src/index.ts"]), {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    nativeContract: false,
    nativeAndroid: false,
    nativeIos: false,
    nativeShared: false,
  });
});

void test("required gates remain present and validate intentionally skipped jobs", async () => {
  const [core, native] = await Promise.all(
    ["ci.yml", "native-ci.yml"].map(async (name) =>
      parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8")),
    ),
  );

  for (const [name, output] of [
    ["typecheck", "core"],
    ["lint", "core"],
    ["test_native_helpers", "core"],
    ["test_shard", "core"],
    ["test_perf", "test_perf"],
    ["rust_helper", "rust_helper"],
    ["mcp_relay", "mcp_relay"],
    ["git_helper", "git_helper"],
    ["host_services", "host_services"],
  ]) {
    const needs = Array.isArray(core.jobs[name].needs)
      ? core.jobs[name].needs
      : [core.jobs[name].needs];
    assert.ok(needs.includes("changes"), name);
    assert.match(core.jobs[name].if, new RegExp(`needs\\.changes\\.outputs\\.${output}`), name);
  }
  assert.ok(core.jobs.ci_gate.needs.includes("changes"));
  assert.match(core.jobs.ci_gate.steps.at(-1).run, /expected = required\.has/u);

  for (const [name, output] of [
    ["android", "android"],
    ["ios", "ios_app_tests"],
    ["ios_compile", "ios_compile"],
    ["ios_swift_contracts", "ios"],
    ["remote_v3_contract", "contract"],
    ["native_e2e_foundation", "shared"],
  ]) {
    assert.equal(native.jobs[name].needs, "changes", name);
    assert.match(native.jobs[name].if, new RegExp(`outputs\\.${output}`), name);
  }
  assert.ok(native.jobs.native_gate.needs.includes("changes"));
  assert.match(native.jobs.native_gate.steps.at(-1).run, /const wanted = required/u);
});

void test("CI prepares pinned Bun before typechecking, linting and formatting", async () => {
  const core = parse(
    await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  for (const [job, command] of [
    ["typecheck", "bun run typecheck"],
    ["lint", "bun run lint"],
    ["typecheck", "bun run build:web"],
    ["typecheck", "node scripts/build-desktop-artifact.mjs --skip-build --check-runtime-deps"],
    ["test_shard", "bun run test --shard=${{ matrix.shard }}/6"],
    ["test_perf", "bun run test:perf:cli-hook"],
  ]) {
    const steps = core.jobs[job].steps;
    const setup = steps.findIndex((step) => step.uses === "./.github/actions/setup-bun");
    const install = steps.findIndex(
      (step) =>
        step.run ===
        "bun install --frozen-lockfile --ignore-scripts && node node_modules/bun/install.js",
    );
    const check = steps.findIndex((step) => step.run === command);
    assert.ok(setup >= 0, job);
    assert.equal(steps[setup].with?.["registry-cache"], "none", job);
    assert.ok(install > setup, job);
    assert.ok(check > install, job);
  }

  const validation = core.jobs.typecheck;
  assert.equal(validation.name, "Typecheck");
  assert.equal(
    validation.if,
    "${{ needs.changes.outputs.core == 'true' || needs.changes.outputs.tui == 'true' || needs.changes.outputs.website == 'true' }}",
  );
  for (const [scope, commands] of Object.entries({
    core: ["Generate Codex protocol types", "Typecheck"],
    web_build: [
      "Install Linux helper build tools",
      "Setup Rust",
      "Cache Rust build",
      "Build canonical web client",
      "Verify finalized web outputs",
      "Validate packaged runtime dependencies",
    ],
    tui: ["Install TUI dependencies", "Typecheck TUI", "Test TUI"],
    website: ["Check website"],
  })) {
    assert.deepEqual(
      validation.steps
        .filter((step) => step.if === `\${{ needs.changes.outputs.${scope} == 'true' }}`)
        .map((step) => step.name),
      commands,
    );
  }

  // Format uses Bun's built-in formatter directly without restoring packages or installing node_modules.
  const fmtSteps = core.jobs.fmt.steps;
  const fmtSetup = fmtSteps.findIndex((step) => step.uses === "./.github/actions/setup-bun");
  const fmtCheck = fmtSteps.findIndex((step) => step.run === "bun fmt --check");
  assert.ok(fmtSetup >= 0);
  assert.equal(fmtSteps[fmtSetup].with?.["registry-cache"], "none");
  assert.ok(fmtCheck > fmtSetup);
  assert.equal(
    fmtSteps.some((step) => step.run?.includes("bun install")),
    false,
  );
});

void test("pinned Bun installation preserves platform binaries across rebuilds", async (t) => {
  const require = createRequire(import.meta.url);
  const bunManifestPath = require.resolve("bun/package.json");
  const bunRoot = dirname(bunManifestPath);
  const bunRequire = createRequire(bunManifestPath);
  const manifest = JSON.parse(await readFile(bunManifestPath, "utf8"));
  const scratchRoot = fileURLToPath(new URL("../tmp", import.meta.url));
  await mkdir(scratchRoot, { recursive: true });
  const fixture = await mkdtemp(join(scratchRoot, "bun-installer-rebuild-"));
  t.after(async () => {
    assert.equal(dirname(fixture), scratchRoot);
    await rm(fixture, { recursive: true, force: true });
  });
  await copyFile(bunManifestPath, join(fixture, "package.json"));
  await copyFile(join(bunRoot, "install.js"), join(fixture, "install.js"));
  for (const binary of Object.values(manifest.bin)) {
    await mkdir(dirname(join(fixture, binary)), { recursive: true });
    await writeFile(join(fixture, binary), "installer placeholder");
  }
  const platformBinaries = [];
  for (const name of Object.keys(manifest.optionalDependencies)) {
    let platformManifest;
    try {
      platformManifest = bunRequire.resolve(`${name}/package.json`);
    } catch (error) {
      if (error.code === "MODULE_NOT_FOUND") continue;
      throw error;
    }
    const destination = join(fixture, "node_modules", name);
    await cp(dirname(platformManifest), destination, { recursive: true });
    platformBinaries.push(
      join(destination, "bin", process.platform === "win32" ? "bun.exe" : "bun"),
    );
  }
  assert.ok(platformBinaries.length > 0, "the installed Bun platform package must be available");
  for (const binary of platformBinaries) assert.ok((await stat(binary)).isFile());
  const execute = promisify(execFile);
  const { stdout: platformRevision } = await execute(platformBinaries[0], ["--revision"]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await execute(process.execPath, [join(fixture, "install.js")], {
      cwd: fixture,
      timeout: 30_000,
    });
    for (const binary of platformBinaries) assert.ok((await stat(binary)).isFile());
    const { stdout } = await execute(join(fixture, manifest.bin.bun), ["--revision"]);
    assert.equal(stdout.trim(), platformRevision.trim());
  }
});

void test("Bun preserves the workspace install policy and bootstraps the pinned binary", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const config = parseToml(await readFile(new URL("../bunfig.toml", import.meta.url), "utf8"));
  assert.equal(manifest.packageManager, `bun@${manifest.devDependencies.bun}`);
  assert.equal(config.install.linker, "isolated");
  assert.equal(config.install.globalStore, true);
  assert.equal(config.install.minimumReleaseAge, 7 * 24 * 60 * 60);
  assert.ok(
    config.install.minimumReleaseAgeExcludes.includes(`bun@${manifest.devDependencies.bun}`),
  );
  assert.deepEqual([...manifest.trustedDependencies].sort(), [
    "bun",
    "electron",
    "electron-winstaller",
    "esbuild",
    "sharp",
  ]);
  const require = createRequire(import.meta.url);
  const bunManifestPath = require.resolve("bun/package.json");
  const bunManifest = JSON.parse(await readFile(bunManifestPath, "utf8"));
  const binary = join(dirname(bunManifestPath), bunManifest.bin.bun);
  const execute = promisify(execFile);
  const expected = await execute(binary, ["--revision"]);
  const actual = await execute(process.execPath, [
    fileURLToPath(new URL("./setup-bun.mjs", import.meta.url)),
    "--run",
    "--revision",
  ]);
  assert.equal(actual.stdout.trim(), expected.stdout.trim());
});

void test("protocol generation resolves the pinned package without package-manager shims", async (t) => {
  const scratchRoot = fileURLToPath(new URL("../tmp", import.meta.url));
  await mkdir(scratchRoot, { recursive: true });
  const fixture = await mkdtemp(join(scratchRoot, "bun-protocol-generate-"));
  t.after(async () => {
    assert.equal(dirname(fixture), scratchRoot);
    await rm(fixture, { recursive: true, force: true });
  });
  await mkdir(join(fixture, "scripts"));
  await mkdir(join(fixture, "generated"));
  await writeFile(join(fixture, "generated", "old.ts"), "old");
  await writeFile(join(fixture, "package.json"), '{"type":"module"}');
  await copyFile(
    new URL("../packages/codex-protocol/scripts/generate.mjs", import.meta.url),
    join(fixture, "scripts", "generate.mjs"),
  );
  const codexRoot = join(fixture, "node_modules", "@openai", "codex");
  await mkdir(join(codexRoot, "bin"), { recursive: true });
  await writeFile(join(codexRoot, "package.json"), '{"name":"@openai/codex","type":"module"}');
  await writeFile(
    join(codexRoot, "bin", "codex.js"),
    `
import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
assert.equal(process.versions.bun, undefined);
assert.deepEqual(process.argv.slice(2), ['app-server', 'generate-ts', '--experimental', '--out', './generated.tmp']);
mkdirSync('generated.tmp');
writeFileSync('generated.tmp/index.ts', 'generated');
`,
  );
  await promisify(execFile)(process.execPath, [join(fixture, "scripts", "generate.mjs")], {
    cwd: fixture,
    env: { ...process.env, npm_execpath: "missing-pnpm-entry.cjs" },
  });
  assert.equal(await readFile(join(fixture, "generated", "index.ts"), "utf8"), "generated");
  await assert.rejects(stat(join(fixture, "generated", "old.ts")), { code: "ENOENT" });
});

void test("pinned Bun enforces semantic lint rules, boundaries and formatting", async (t) => {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve("bun/package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const executable = join(dirname(manifestPath), manifest.bin.bun);
  const execute = promisify(execFile);
  const scratchRoot = fileURLToPath(new URL("../tmp", import.meta.url));
  await mkdir(scratchRoot, { recursive: true });
  const fixture = await mkdtemp(join(scratchRoot, "bun-check-rules-"));
  t.after(async () => {
    assert.equal(dirname(fixture), scratchRoot);
    await rm(fixture, { recursive: true, force: true });
  });
  await mkdir(join(fixture, ".git"));
  await writeFile(join(fixture, "package.json"), '{"private":true,"type":"module"}');
  for (const config of [".oxlintrc.json", ".oxlintrc.type-aware.json", ".oxfmtrc.json"]) {
    await copyFile(new URL(`../${config}`, import.meta.url), join(fixture, config));
  }
  await writeFile(
    join(fixture, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, target: "ESNext", types: [] },
      include: ["src"],
    }),
  );
  for (const directory of ["renderer", "main", "supervisor", "host"]) {
    await mkdir(join(fixture, "src", directory), { recursive: true });
  }
  const typedFile = join(fixture, "src", "typed.ts");
  await writeFile(
    typedFile,
    `export async function invalid() {
  await 1;
  const values = [1];
  delete values[0];
  Promise.resolve(1);
  const callback: () => void = async () => true;
  const spread = { ...Promise.resolve(1) };
  throw "failure";
}
`,
  );
  await assert.rejects(
    execute(
      executable,
      ["lint", "--type-aware", "-c", ".oxlintrc.type-aware.json", "--format", "json", typedFile],
      { cwd: fixture },
    ),
    (error) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.deepEqual(
        [...new Set(report.diagnostics.map((diagnostic) => diagnostic.code))].sort(),
        [
          "typescript(await-thenable)",
          "typescript(no-array-delete)",
          "typescript(no-floating-promises)",
          "typescript(no-misused-promises)",
          "typescript(no-misused-spread)",
          "typescript(only-throw-error)",
        ].sort(),
      );
      return true;
    },
  );
  for (const [directory, source] of [
    ["renderer", 'import fs from "node:fs"; export const bridge = window.poracode; void fs;'],
    ["main", 'import value from "@/supervisor/fixture"; export default value;'],
    ["supervisor", 'import value from "@/main/fixture"; export default value;'],
    ["host", 'import value from "@/main/fixture"; export default value;'],
  ]) {
    const file = join(fixture, "src", directory, "fixture.ts");
    await writeFile(file, source);
    await assert.rejects(
      execute(executable, ["lint", "--format", "json", file], { cwd: fixture }),
      (error) => {
        assert.equal(error.code, 1);
        const diagnostics = JSON.parse(error.stdout).diagnostics;
        assert.ok(
          diagnostics.some((diagnostic) => diagnostic.code === "eslint(no-restricted-imports)"),
          directory,
        );
        if (directory === "renderer") {
          assert.ok(
            diagnostics.some(
              (diagnostic) => diagnostic.code === "eslint(no-restricted-properties)",
            ),
          );
        }
        return true;
      },
    );
  }
  const formatFile = join(fixture, "format.ts");
  const generated = join(fixture, "protocol", "remote", "v3", "generated", "fixture.ts");
  await mkdir(dirname(generated), { recursive: true });
  await writeFile(formatFile, "const value={a:1}\r\n");
  await writeFile(generated, "const broken=;");
  await assert.rejects(execute(executable, ["fmt", "--check", formatFile], { cwd: fixture }), {
    code: 1,
  });
  await execute(executable, ["fmt", formatFile, generated], { cwd: fixture });
  assert.equal(await readFile(formatFile, "utf8"), "const value = { a: 1 };\n");
  assert.equal(await readFile(generated, "utf8"), "const broken=;");
  await execute(executable, ["fmt", "--check", formatFile, generated], { cwd: fixture });

  // Package scripts must not shadow the native commands or expand their file scope.
  await writeFile(
    join(fixture, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      scripts: { lint: "exit 44", fmt: "exit 45" },
    }),
  );
  const selected = join(fixture, "src", "selected file.ts");
  await writeFile(selected, "export const selected={value:1}\n");
  const unselected = join(fixture, "src", "renderer", "fixture.ts");
  const untouched = await readFile(unselected, "utf8");
  const binDirectory = fileURLToPath(new URL("../node_modules/.bin", import.meta.url));
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const env = {
    ...process.env,
    [pathKey]: `${binDirectory}${process.platform === "win32" ? ";" : ":"}${process.env[pathKey] ?? ""}`,
    npm_lifecycle_event: "pre-commit",
  };
  for (const command of lintStaged["*.{js,jsx,ts,tsx,mjs,cjs}"]([selected])) {
    await execute(executable, ["exec", command], { cwd: fixture, env });
  }
  assert.equal(await readFile(selected, "utf8"), "export const selected = { value: 1 };\n");
  assert.equal(await readFile(unselected, "utf8"), untouched);
});

void test("the native gate consumes the same qualification decisions as its jobs", async () => {
  const native = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );

  assert.equal(native.jobs.changes.outputs.full, "${{ steps.scope.outputs.native_full }}");
  assert.equal(native.jobs.changes.outputs.ios_ui, "${{ steps.scope.outputs.native_ios_ui }}");
  assert.equal(native.jobs.ios_ui.if, "${{ needs.changes.outputs.ios_ui == 'true' }}");

  for (const name of ["android_api34_runtime", "android_api37_runtime"]) {
    const condition = native.jobs[name].if;
    assert.match(
      condition,
      /!cancelled\(\) && needs\.changes\.outputs\.android_runtime == 'true'/u,
      name,
    );
    assert.match(
      condition,
      /needs\.android\.result == 'success' \|\| \(needs\.changes\.outputs\.android == 'false' && needs\.android\.result == 'skipped'\)/u,
      name,
    );
  }

  assert.equal(
    native.jobs.server_install_qualification.if,
    "${{ needs.changes.outputs.server_install == 'true' }}",
  );
  assert.equal(native.jobs.ios_swift_contracts.if, "${{ needs.changes.outputs.ios == 'true' }}");
  assert.equal(native.jobs.ios.if, "${{ needs.changes.outputs.ios_app_tests == 'true' }}");
  const loadStep = native.jobs.native_e2e_foundation.steps.find(
    (step) => step.name === "Run isolated native load qualifications",
  );
  assert.match(loadStep.if, /needs\.changes\.outputs\.full == 'true'/u);
  const gate = native.jobs.native_gate.steps.at(-1);
  assert.equal(gate.env.ANDROID_RUNTIME_REQUIRED, "${{ needs.changes.outputs.android_runtime }}");
  assert.equal(gate.env.IOS_REQUIRED, "${{ needs.changes.outputs.ios }}");
  assert.equal(gate.env.IOS_APP_TESTS_REQUIRED, "${{ needs.changes.outputs.ios_app_tests }}");
  assert.equal(gate.env.SERVER_INSTALL_REQUIRED, "${{ needs.changes.outputs.server_install }}");
  assert.equal(gate.env.IOS_UI_REQUIRED, "${{ needs.changes.outputs.ios_ui }}");
  assert.equal(gate.env.FULL_REQUIRED, "${{ needs.changes.outputs.full }}");
  assert.match(gate.run, /FULL_REQUIRED/u);
});

void test("core gate consumes test shards directly without a no-op runner hop", async () => {
  const core = parse(
    await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );

  assert.equal(core.jobs.test, undefined);
  assert.ok(core.jobs.ci_gate.needs.includes("test_shard"));
  assert.ok(!core.jobs.ci_gate.needs.includes("test"));
});

void test("native compiler fixtures run only in the scoped contract lane", async () => {
  const [core, native] = await Promise.all(
    ["ci.yml", "native-ci.yml"].map(async (name) =>
      parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8")),
    ),
  );
  const coreTest = core.jobs.test_shard.steps.find((step) => step.name === "Test shard");
  assert.equal(coreTest.env.PORACODE_TEST_LANE, "core");

  const nativeCompile = native.jobs.remote_v3_contract.steps.find(
    (step) => step.name === "Compile generated Swift and Kotlin runtime fixtures",
  );
  assert.match(nativeCompile.run, /native\/runtime\.test\.ts/u);
  assert.match(native.jobs.remote_v3_contract.if, /outputs\.contract == 'true'/u);

  const compilerFile = "src/shared/remote/contract/native/runtime.test.ts";
  const collect = promisify(execFile);
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  const defaultEnv = { ...process.env };
  delete defaultEnv.PORACODE_TEST_LANE;
  const nativeEnv = {
    ...defaultEnv,
    ...native.env,
    ...native.jobs.remote_v3_contract.env,
    ...nativeCompile.env,
  };
  const runs = [
    {
      name: "core",
      env: { ...defaultEnv, ...coreTest.env },
      filter: "src/shared/remote/contract/native/",
      includesCompiler: false,
    },
    {
      name: "default",
      env: defaultEnv,
      filter: "src/shared/remote/contract/native/",
      includesCompiler: true,
    },
    { name: "native", env: nativeEnv, filter: compilerFile, includesCompiler: true },
  ];
  for (const { name, env, filter, includesCompiler } of runs) {
    const { stdout } = await collect(
      process.execPath,
      [vitest, "list", "--configLoader", "runner", "--filesOnly", filter],
      {
        cwd: repository,
        env,
        timeout: 30_000,
      },
    );
    assert.equal(stdout.includes(compilerFile), includesCompiler, `${name} compiler collection`);
    if (name !== "native") {
      assert.ok(
        stdout.includes("native/reducerEmitters.test.ts"),
        `${name} still collects ordinary node tests`,
      );
    }
  }
});

void test("Vitest collects each renderer-fast file exactly once and respects node and renderer scope", async () => {
  const collect = promisify(execFile);
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  const baseEnv = { ...process.env };
  delete baseEnv.PORACODE_TEST_PROJECTS;
  const rendererSample = "src/renderer/state/remoteServersStore.test.ts";
  const nodeSample = "src/build/durationShardSequencer.test.ts";

  // One inventory per scope covers both regular and fast renderer files.
  // Avoid starting Vitest a second time with hundreds of individual filters.
  assert.ok(rendererFastTestFiles.length > 0, "renderer-fast file list must not be empty");
  const runs = [
    { scope: "renderer", expectRenderer: true, expectNode: false },
    { scope: "node", expectRenderer: false, expectNode: true },
    { scope: "all", expectRenderer: true, expectNode: true },
  ];
  for (const { scope, expectRenderer, expectNode } of runs) {
    const { stdout } = await collect(
      process.execPath,
      [vitest, "list", "--configLoader", "runner", "--filesOnly"],
      {
        cwd: repository,
        env: { ...baseEnv, PORACODE_TEST_PROJECTS: scope },
        timeout: 30_000,
      },
    );
    assert.equal(stdout.includes(rendererSample), expectRenderer, `${scope}: renderer`);
    assert.equal(stdout.includes(nodeSample), expectNode, `${scope}: node`);
    const labels = new Map();
    for (const line of stdout.split("\n")) {
      const match = /^\[([^\]]+)\] (.+)$/.exec(line.trim());
      if (!match || !rendererFastTestFiles.includes(match[2])) continue;
      labels.set(match[2], [...(labels.get(match[2]) ?? []), match[1]]);
    }
    if (!expectRenderer) {
      assert.equal(labels.size, 0, `${scope}: renderer-fast leaked into node scope`);
      continue;
    }
    assert.equal(labels.size, rendererFastTestFiles.length, `${scope}: pilot path count`);
    for (const path of rendererFastTestFiles) {
      assert.deepEqual(labels.get(path), ["renderer-fast"], `${scope}: ${path}`);
    }
  }
});

void test("Blood clients select only their relevant contract and packaging checks", () => {
  for (const path of ["blood/packages/ui_app/brand.blood", "blood/scripts/desktop.py"]) {
    assert.partialDeepStrictEqual(classifyChanges([path]), {
      nativeContract: false,
      nativeShared: false,
      hostServices: false,
    });
    assert.equal(pullRequestScope([path], true).bloodHelpers, false);
    assert.equal(pullRequestScope([path], false).bloodHelpers, path === "blood/scripts/desktop.py");
  }
  for (const path of ["blood/packages/protocol/remote.blood", "blood/contracts/v3.schema"]) {
    assert.partialDeepStrictEqual(classifyChanges([path]), {
      nativeContract: true,
      nativeShared: true,
    });
    assert.equal(pullRequestScope([path], true).bloodHelpers, false);
    assert.equal(pullRequestScope([path], false).bloodHelpers, false);
  }
  // PR preflight defers the 4-OS Blood packaging matrix to master/merge_group
  // so PR checks stay fast; doc-only files under blood-helpers/ never trigger it.
  assert.equal(pullRequestScope(["blood-helpers/execd/main.blood"], true).bloodHelpers, false);
  assert.equal(pullRequestScope(["blood-helpers/execd/main.blood"], false).bloodHelpers, true);
  assert.equal(pullRequestScope(["blood-helpers/HANDOVER.md"], false).bloodHelpers, false);
  assert.equal(pullRequestScope(["unrecognized-root/file.txt"], true).bloodHelpers, true);
});
