import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesGlob } from "node:path/posix";
import { test } from "node:test";
import { parse as parseToml } from "smol-toml";
import { parse } from "yaml";
import { supersededRustCaches } from "./prune-rust-caches.mjs";
import {
  assertOutOfCheckoutCapabilities,
  terminalTurnInput,
} from "./server-install-qualification.mjs";

const workflowUrl = (name) => new URL(`../.github/workflows/${name}`, import.meta.url);

void test("native qualification pins all release manifests only for a supplied version", async (t) => {
  const workflow = await readWorkflow("_server-artifact.yml");
  const steps = workflow.jobs.native_qualification.steps;
  const versionIndex = steps.findIndex((step) => step.name === "Set the release version");
  const qualifyIndex = steps.findIndex(
    (step) => step.name === "Install and qualify the native target from the qualified tarball",
  );
  assert.ok(versionIndex > steps.findIndex((step) => step.name === "Setup Node.js"));
  assert.ok(versionIndex < qualifyIndex);
  const versionStep = steps[versionIndex];
  assert.deepEqual(
    versionStep,
    workflow.jobs.build.steps.find((step) => step.name === "Set the release version"),
  );
  assert.equal(versionStep.if, "${{ inputs.version != '' }}");
  assert.equal(versionStep.env.RELEASE_VERSION, "${{ inputs.version }}");
  assert.equal(versionStep.run, 'node scripts/set-release-version.mjs "$RELEASE_VERSION"');
  assert.equal(steps[qualifyIndex].env.RELEASE_VERSION, "${{ inputs.version }}");
  const manifests = [
    "package.json",
    "packages/poracode-cli/package.json",
    "packages/poracode-cli/runtime-manifest.json",
  ];
  for (const version of ["2.0.0-nightly.202610120050", ""]) {
    const root = await mkdtemp(join(tmpdir(), "native-release-version-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "packages/poracode-cli"), { recursive: true });
    await cp(
      new URL("./set-release-version.mjs", import.meta.url),
      join(root, "scripts/set-release-version.mjs"),
    );
    const original = `${JSON.stringify({ version: "2.0.0", targets: { previous: {} } })}\n`;
    for (const path of manifests) await writeFile(join(root, path), original);
    // The checked workflow condition controls whether the real release helper runs.
    if (version !== "") {
      execFileSync(process.execPath, ["scripts/set-release-version.mjs", version], { cwd: root });
    }
    for (const path of manifests) {
      const contents = await readFile(join(root, path), "utf8");
      if (version === "") assert.equal(contents, original);
      else assert.equal(JSON.parse(contents).version, version);
    }
    if (version !== "") {
      assert.deepEqual(JSON.parse(await readFile(join(root, manifests[2]), "utf8")).targets, {});
    }
  }
});

void test("stable publication requires exact-candidate published N-1 proof before creating a tag", async () => {
  const workflow = await readWorkflow("release.yml");
  const steps = workflow.jobs.release.steps;
  const index = (name) => steps.findIndex((step) => step.name === name);
  const gateIndex = index("Require the published N-1 persisted upgrade");
  assert.ok(gateIndex > index("Verify every qualified server artifact"));
  assert.ok(gateIndex < index("Create release commit and staging tag"));
  const gate = steps[gateIndex];
  assert.equal(gate["continue-on-error"], undefined);
  assert.equal(gate.if, undefined);
  assert.match(gate.run, /set -euo pipefail/u);
  assert.match(gate.run, /standalone-linux-x64\.json/u);
  assert.match(gate.run, /server-n1-qualification\.mjs/u);
  for (const flag of [
    "--candidate-tarball",
    "--candidate-version",
    "--repo",
    "--target linux-x64",
    "--out-dir",
  ]) {
    assert.ok(gate.run.includes(flag));
  }
  assert.doesNotMatch(gate.run, /\|\| true|assemble-server|build:server/u);
  assert.equal(gate.env.RELEASE_VERSION, "${{ needs.prepare.outputs.version }}");
  assert.equal(gate.env.ASSETS, "${{ runner.temp }}/release-assets");
  const evidence = steps[index("Upload stable N-1 qualification evidence")];
  assert.equal(evidence.if, "${{ !cancelled() }}");
  assert.equal(evidence.with.path, gate.env.N1_EVIDENCE_DIR);
  assert.ok(workflow.jobs.publish_npm.needs.includes("release"));
});

async function readWorkflow(name) {
  return parse(await readFile(workflowUrl(name), "utf8"));
}

void test("both release channels verify their own draft before promoting it", async () => {
  for (const [name, prerelease] of [
    ["release.yml", false],
    ["release-nightly.yml", true],
  ]) {
    const workflow = await readWorkflow(name);
    const steps = workflow.jobs.release.steps;
    const draft = steps.find((step) => step.id === "draft");
    assert.match(draft.uses, /^softprops\/action-gh-release@/u);
    assert.equal(draft.with.draft, true);
    const promote = steps.find((step) => step.name === "Publish release atomically");
    assert.ok(steps.indexOf(draft) < steps.indexOf(promote));
    assert.equal(promote.env.RELEASE_ID, "${{ steps.draft.outputs.id }}");
    assert.equal(promote.env.DRAFT_TAG, draft.with.tag_name);
    assert.equal(promote.env.ASSETS, "${{ runner.temp }}/release-assets");
    const verify = promote.run.indexOf(
      'node scripts/release-checksums.mjs "$ASSETS" --verify-draft "$RELEASE_ID"',
    );
    const publish = promote.run.indexOf(
      'gh api --method PATCH "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID"',
    );
    assert.ok(verify >= 0 && publish > verify);
    assert.ok(promote.run.includes(`-F prerelease=${prerelease}`));
    assert.ok(promote.run.includes(`-f make_latest=${!prerelease}`));
  }
});

void test("only stable preparation requires the local changelog check", async () => {
  const resolver = async (name) =>
    (await readWorkflow(name)).jobs.prepare.steps.find((step) => step.id === "resolve");
  const stable = await resolver("release.yml");
  assert.equal(stable.env.INPUT_VERSION, "${{ inputs.version }}");
  assert.ok(
    stable.run.includes('node scripts/resolve-release-version.mjs --check-stable "$INPUT_VERSION"'),
  );
  const nightly = await resolver("release-nightly.yml");
  assert.ok(nightly.run.includes("BASE=$(node scripts/resolve-release-version.mjs)"));
});

void test("cleanup for a failed publication only removes the run's staging release and tag", async () => {
  for (const name of ["release.yml", "release-nightly.yml"]) {
    const workflow = await readWorkflow(name);
    const [cleanup] = workflow.jobs["cleanup-failed-release"].steps;
    assert.equal(cleanup.env.DRAFT_TAG, "release-draft-${{ github.run_id }}");
    assert.match(cleanup.run, /gh release delete "\$DRAFT_TAG"/u);
    assert.match(cleanup.run, /gh api --method DELETE "[^"]+\/tags\/\$DRAFT_TAG"/u);
    assert.doesNotMatch(JSON.stringify(cleanup), /RELEASE_TAG|needs\.prepare\.outputs\.tag/u);
  }
});

void test("release preparation does not install an unused Bun toolchain", async () => {
  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const workflow = await readWorkflow(releaseName);
    assert.equal(
      workflow.jobs.prepare.steps.some((step) => step.uses === "./.github/actions/setup-bun"),
      false,
      `${releaseName} resolves versions with Node and must not restore Bun`,
    );
  }
});

void test("Windows setup excludes the actual npm cache and canonical temp before cache restores", async () => {
  const action = parse(
    await readFile(new URL("../.github/actions/setup-bun/action.yml", import.meta.url), "utf8"),
  );
  const steps = action.runs.steps;
  const defenderIndex = steps.findIndex(
    (step) => step.uses === "./.github/actions/windows-defender-exclusions",
  );
  const setupNodeIndex = steps.findIndex((step) => step.uses?.startsWith("actions/setup-node@"));
  const cacheIndexes = steps.flatMap((step, index) =>
    step.uses?.startsWith("actions/cache@") || step.uses?.startsWith("actions/cache/restore@")
      ? [index]
      : [],
  );
  assert.equal(cacheIndexes.length, 4, "expected save and restore steps for the binary and npm");
  assert.ok(defenderIndex > setupNodeIndex, "npm must be available before locating its cache");
  for (const cacheIndex of cacheIndexes)
    assert.ok(defenderIndex < cacheIndex, "exclusions must precede every cache restore");
  assert.equal(steps[defenderIndex].with["node-caches"], "true");
  const shared = parse(
    await readFile(
      new URL("../.github/actions/windows-defender-exclusions/action.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(shared.inputs["node-caches"].default, "false");
  const [defender] = shared.runs.steps;
  assert.equal(defender.if, "runner.os == 'Windows'");
  assert.equal(defender.env.NODE_CACHES, "${{ inputs.node-caches }}");
  assert.match(defender.run, /if \(\$env:NODE_CACHES -eq 'true'\) \{\s+\$npmCache/u);
  assert.match(defender.run, /Add-MpPreference -ExclusionPath \$paths/u);
  assert.match(defender.run, /\$npmCache = \(& npm config get cache\)\.Trim\(\)/u);
  assert.match(defender.run, /Join-Path \$env:LOCALAPPDATA 'Temp'/u);
  assert.match(defender.run, /\$npmCache,/u);
});

void test("setup caches the pinned Bun binary and only the requested npm downloads", async () => {
  const action = parse(
    await readFile(new URL("../.github/actions/setup-bun/action.yml", import.meta.url), "utf8"),
  );
  assert.equal(action.inputs["registry-cache"].default, "npm");
  const caches = action.runs.steps.filter((step) => step.uses?.startsWith("actions/cache"));
  assert.equal(caches.length, 4);
  for (const [prefix, path, key] of [
    ["bun", "${{ runner.temp }}/poracode-bun", "${{ steps.bun-version.outputs.version }}"],
    [
      "registry-npm",
      "${{ steps.registry-cache.outputs.npm }}",
      "${{ hashFiles('scripts/device-hub-runtime/package-lock.json') }}",
    ],
  ]) {
    const pair = caches.filter((step) => step.with.key.startsWith(`${prefix}-`));
    const save = pair.find((step) => step.uses.startsWith("actions/cache@"));
    const restore = pair.find((step) => step.uses.startsWith("actions/cache/restore@"));
    const npm = prefix === "registry-npm";
    assert.equal(
      save.if,
      npm
        ? "inputs.registry-cache == 'npm' && github.ref == 'refs/heads/master' && steps.registry-cache.outputs.arch == runner.arch"
        : "github.ref == 'refs/heads/master'",
    );
    assert.equal(
      restore.if,
      npm
        ? "inputs.registry-cache == 'npm' && (github.ref != 'refs/heads/master' || steps.registry-cache.outputs.arch != runner.arch)"
        : "github.ref != 'refs/heads/master'",
    );
    assert.deepEqual(restore.with, save.with);
    const arch = npm ? "${{ steps.registry-cache.outputs.arch }}" : "${{ runner.arch }}";
    assert.deepEqual(save.with, {
      path,
      key: `${prefix}-\${{ runner.os }}-${arch}-${key}`,
    });
  }
  const locate = action.runs.steps.find((step) => step.id === "registry-cache");
  assert.equal(locate.if, "inputs.registry-cache == 'npm'");
  for (const [os, arch, expected] of [
    ["macOS", "X64", "ARM64"],
    ["macOS", "ARM64", "ARM64"],
    ["Linux", "X64", "X64"],
    ["Linux", "ARM64", "ARM64"],
    ["Windows", "X64", "X64"],
  ]) {
    const output = execFileSync(
      "bash",
      [
        "-ec",
        `npm() { echo downloads; }
        GITHUB_OUTPUT=$(mktemp)
        trap 'rm -f "$GITHUB_OUTPUT"' EXIT
        ${locate.run}
        cat "$GITHUB_OUTPUT"`,
      ],
      { encoding: "utf8", env: { ...process.env, RUNNER_OS: os, RUNNER_ARCH: arch } },
    );
    assert.equal(output.trim(), `npm=downloads\narch=${expected}`);
  }
  for (const [workflowName, mode] of [
    ["_build.yml", "${{ runner.os == 'Linux' && runner.arch == 'X64' && 'npm' || 'none' }}"],
    ["_server-artifact.yml", "${{ runner.os == 'Windows' && 'none' || 'npm' }}"],
  ]) {
    const workflow = await readWorkflow(workflowName);
    const setup = workflow.jobs.build.steps.find((step) => step.name === "Setup Bun");
    assert.equal(setup.with["registry-cache"], mode);
  }
});

void test("the TUI manifest every build waits for comes from one Linux job", async () => {
  // Every desktop and server build blocks on the tui-manifest artifact. Built
  // per OS, it waited for a macOS runner and stalled the whole release.
  const tui = await readWorkflow("_tui-binaries.yml");
  assert.deepEqual(Object.keys(tui.jobs), ["binaries"]);
  const job = tui.jobs.binaries;
  assert.equal(job["runs-on"], "ubuntu-latest");
  const steps = job.steps;
  const setup = steps.find((step) => step.name === "Setup Bun");
  assert.equal(setup.with["registry-cache"], "none");
  const build = steps.find((step) => step.name === "Build TUI binaries and the manifest");
  assert.match(
    build.run,
    /build-tui\.mjs --require --manifest-out resources\/tui\/manifest\.json/u,
  );
  assert.doesNotMatch(build.run, /--targets/u, "all six targets build in this one job");

  const uploads = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.deepEqual(
    uploads.map((step) => step.with.name),
    ["poracode-tui-binaries", "tui-manifest"],
    "the manifest uploads only after the binaries it hashes are stored",
  );
  const [binaries, manifest] = uploads;
  assert.equal(binaries.with.path, "dist/tui/*/poracode-tui-*");
  assert.equal(manifest.with.path, "resources/tui/manifest.json");
  for (const upload of uploads) assert.equal(upload.with["if-no-files-found"], "error");
  // upload-artifact v4 rejects a name already stored on the run. A rerun after a
  // failed manifest upload must replace the binaries, while a manifest that
  // exists is never replaced under builds that may have embedded it.
  assert.equal(binaries.with.overwrite, true);
  assert.equal(manifest.with.overwrite, undefined);

  // Consumers wait for that artifact from jobs named after the caller's job id.
  for (const [workflowName, jobNames] of [
    ["_build.yml", ["build", "mac_prepare"]],
    ["_server-artifact.yml", ["build"]],
  ]) {
    const workflow = await readWorkflow(workflowName);
    for (const jobName of jobNames) {
      const waits = workflow.jobs[jobName].steps.filter((step) =>
        /wait-for-run-artifact\.mjs tui-manifest/u.test(step.run ?? ""),
      );
      assert.equal(waits.length, 1, `${workflowName}/${jobName} stages the TUI manifest once`);
      assert.match(
        waits[0].run,
        /wait-for-run-artifact\.mjs tui-manifest resources\/tui "tui_binaries \/"/u,
      );
    }
  }
  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    assert.equal(release.jobs.tui_binaries.uses, "./.github/workflows/_tui-binaries.yml");
    assert.ok(release.jobs.release.needs.includes("tui_binaries"));
    const download = release.jobs.release.steps.find(
      (step) => step.name === "Download the TUI binaries",
    );
    // The release assets take the binaries artifact and never the manifest.
    const pattern = new RegExp(`^${download.with.pattern.replace("*", ".*")}$`, "u");
    assert.match(binaries.with.name, pattern);
    assert.doesNotMatch(manifest.with.name, pattern);
  }
});

void test("Windows desktop build stages the Linux x64 MCP relay for WSL without leaking release assets", async () => {
  const workflow = await readWorkflow("_build.yml");
  assert.equal(workflow.jobs.build.name, "build (${{ matrix.artifact }})");
  const steps = workflow.jobs.build.steps;
  const prepareIndex = steps.findIndex((step) => step.name === "Prepare MCP relay");
  const uploadIndex = steps.findIndex(
    (step) => step.name === "Upload Linux MCP relay for Windows WSL",
  );
  const stageIndex = steps.findIndex((step) => step.name === "Stage Linux MCP relay for WSL");
  const packageAssetsIndex = steps.findIndex((step) => step.name === "Prepare package assets");
  const packageWinIndex = steps.findIndex((step) => step.name === "Package Windows/Linux");

  assert.ok(prepareIndex >= 0 && uploadIndex > prepareIndex);
  assert.ok(stageIndex > prepareIndex && stageIndex < packageAssetsIndex);
  assert.ok(packageAssetsIndex < packageWinIndex);

  const upload = steps[uploadIndex];
  assert.equal(upload.if, "matrix.platform == 'linux' && matrix.arch == 'x64'");
  assert.equal(upload.with.name, "mcp-relay-linux-x64");
  assert.equal(upload.with.path, "resources/wsl-helpers/mcp-relay/linux-x64/poracode-mcp-relay");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.overwrite, true);

  const stage = steps[stageIndex];
  assert.equal(stage.if, "matrix.platform == 'win'");
  assert.match(stage.run, /rm -rf resources\/wsl-helpers\/mcp-relay\/linux-x64/u);
  assert.match(
    stage.run,
    /wait-for-run-artifact\.mjs mcp-relay-linux-x64 resources\/wsl-helpers\/mcp-relay\/linux-x64 "build \/ build \(dist-linux\)"/u,
  );
  assert.match(stage.run, /prepare-mcp-relay\.mjs --platform win --require/u);

  const hookPrepare = steps.findIndex((step) => step.name === "Prepare Linux hook for Windows WSL");
  const hookUpload = steps.findIndex((step) => step.name === "Upload Linux hook for Windows WSL");
  assert.ok(hookPrepare >= 0 && hookPrepare < hookUpload && hookUpload < stageIndex);
  assert.equal(steps[hookUpload].if, "matrix.platform == 'linux'");
  assert.equal(steps[hookUpload].with.name, "hook-linux-${{ matrix.arch }}");
  assert.equal(
    steps[hookUpload].with.path,
    "resources/wsl-helpers/hook/linux-${{ matrix.arch }}/poracode-hook",
  );
  for (const arch of ["x64", "arm64"]) {
    assert.ok(
      stage.run.includes(
        "wait-for-run-artifact.mjs hook-linux-" +
          arch +
          " resources/wsl-helpers/hook/linux-" +
          arch,
      ),
    );
  }
  assert.ok(stage.run.includes("prepare-hook.mjs --platform win --require"));

  const forgePrepareIndex = steps.findIndex(
    (step) => step.name === "Build Linux forge HTTP helper for WSL",
  );
  const forgeUpload = steps.find(
    (step) => step.name === "Upload Linux x64 forge HTTP helper for Windows WSL",
  );
  const forgeArmUpload = steps.find(
    (step) => step.name === "Upload Linux arm64 forge HTTP helper for Windows WSL",
  );
  assert.ok(forgePrepareIndex >= 0 && forgeUpload && forgeArmUpload);
  assert.equal(steps[forgePrepareIndex].if, "matrix.platform == 'linux'");
  assert.equal(forgeUpload.if, "matrix.platform == 'linux' && matrix.arch == 'x64'");
  assert.equal(forgeUpload.with.name, "forge-http-linux-x64");
  assert.equal(
    forgeUpload.with.path,
    "resources/wsl-helpers/forge-http/linux-x64/poracode-forge-http",
  );
  assert.equal(forgeArmUpload.if, "matrix.platform == 'linux' && matrix.arch == 'arm64'");
  assert.equal(forgeArmUpload.with.name, "forge-http-linux-arm64");
  assert.ok(
    stage.run.includes(
      "wait-for-run-artifact.mjs forge-http-linux-x64 resources/wsl-helpers/forge-http/linux-x64",
    ),
  );
  assert.ok(
    stage.run.includes(
      "wait-for-run-artifact.mjs forge-http-linux-arm64 resources/wsl-helpers/forge-http/linux-arm64",
    ),
  );
  assert.ok(stage.run.includes("prepare-forge-http.mjs --platform win --windows-only --require"));

  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    assert.equal(release.jobs.build.name, undefined);
    for (const step of release.jobs.release.steps.filter((candidate) =>
      candidate.uses?.startsWith("actions/download-artifact@"),
    )) {
      const matcher = step.with.name ?? step.with.pattern;
      const pattern = new RegExp(`^${matcher.replace("*", ".*")}$`, "u");
      assert.doesNotMatch("mcp-relay-linux-x64", pattern);
      assert.doesNotMatch("hook-linux-x64", pattern);
      assert.doesNotMatch("hook-linux-arm64", pattern);
    }
  }
});

void test("desktop packaging caches exact verified computer-use helper artifacts", async () => {
  const workflow = await readWorkflow("_build.yml");
  const steps = workflow.jobs.build.steps;
  const cacheIndex = steps.findIndex((step) => step.name === "Cache computer-use helper artifact");
  const prepareIndex = steps.findIndex((step) => step.name === "Prepare computer-use helper");
  assert.ok(cacheIndex >= 0 && cacheIndex < prepareIndex);
  const cache = steps[cacheIndex];
  const directoryIndex = steps.findIndex((step) => step.name === "Prepare helper cache directory");
  assert.ok(directoryIndex >= 0 && directoryIndex < cacheIndex);
  assert.match(steps[directoryIndex].run, /mkdirSync\('resources\/computer-use-helper'/u);
  assert.equal(cache.id, "helper-artifact");
  assert.equal(cache.with.path, "resources/computer-use-helper");
  assert.match(cache.with.key, /matrix\.rust-version/u);
  assert.match(cache.with.key, /matrix\.helper-targets/u);
  for (const input of [
    "native/**",
    "!native/target/**",
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "native/rustfmt.toml",
    "native/.cargo/**",
    "native/**/.cargo/config.toml",
    "scripts/prepare-computer-use-helper.mjs",
    "scripts/lib/native-helper-prepare.mjs",
    "src/shared/contracts/computerUse.ts",
  ]) {
    assert.ok(cache.with.key.includes(input), `helper cache key must include ${input}`);
  }
  assert.equal(cache.with["restore-keys"], undefined);
  const setupRust = steps.find((step) => step.name === "Setup Rust");
  assert.equal(setupRust.with.toolchain, "${{ matrix.rust-version }}");
  const toolchain = await readFile(
    new URL("../native/rust-toolchain.toml", import.meta.url),
    "utf8",
  );
  const channel = /^channel = "(\d+\.\d+\.\d+)"$/mu.exec(toolchain)?.[1];
  assert.ok(channel);
  for (const entry of workflow.jobs.build.strategy.matrix.include) {
    assert.equal(entry["rust-version"], channel);
    assert.ok(entry["helper-targets"]);
  }
});

void test("native artifact caches and CI jobs cover the workspace", async () => {
  const build = await readWorkflow("_build.yml");
  const artifactCaches = build.jobs.build.steps.filter((step) =>
    ["helper-artifact", "mcp-relay-artifact", "git-helper-artifact"].includes(step.id),
  );
  assert.equal(artifactCaches.length, 3);
  for (const cache of artifactCaches) {
    for (const input of [
      "native/**",
      "!native/target/**",
      "native/Cargo.toml",
      "native/Cargo.lock",
      "native/rust-toolchain.toml",
      "native/rustfmt.toml",
      "native/**/.cargo/config.toml",
      "scripts/lib/native-helper-prepare.mjs",
    ])
      assert.ok(cache.with.key.includes(input), `${cache.id} must include ${input}`);
    assert.ok(!cache.with.key.includes("!native/**/target/**"));
    assert.equal(cache.with["restore-keys"], undefined);
  }
  const server = await readWorkflow("_server-artifact.yml");
  for (const workflow of [build, server]) {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        // Cargo validates workspace inputs. Only the dependency archive can span source edits.
        if (step.uses?.startsWith("Swatinem/rust-cache@")) {
          assert.equal(step.with.workspaces, "native");
          assert.equal(step.with["cache-workspace-crates"] ?? false, false);
          assert.doesNotMatch(step.with.key ?? "", /hashFiles/u);
        }
        const key = step.with?.key;
        if (typeof key !== "string" || !key.startsWith("prebuilt-")) {
          continue;
        }
        for (const input of [
          "native/**",
          "!native/target/**",
          "native/**/.cargo/config.toml",
          "scripts/lib/native-helper-prepare.mjs",
          "src/shared/sshRemoteShell.ts",
          "src/shared/sshRemoteScripts.ts",
          "src/shared/remote/protocol/core.ts",
          "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json",
          "protocol/remote/v3/generated/ir.json",
        ]) {
          assert.ok(key.includes(input), `${step.id} must include ${input}`);
        }
      }
    }
  }

  const macArtifactCaches = build.jobs.mac_prepare.steps.filter((step) =>
    ["helper-artifact", "mcp-relay-artifact", "git-helper-artifact"].includes(step.id),
  );
  assert.equal(macArtifactCaches.length, 3);
  for (const job of [build.jobs.build, build.jobs.mac_prepare, server.jobs.linux_arm64_helpers]) {
    const caches = job.steps.filter((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
    assert.equal(caches.length, 1);
    assert.equal(caches[0].with["shared-key"], "release-host");
  }

  const ci = await readWorkflow("ci.yml");
  assert.match(
    ci.jobs.lint.steps.find((step) => step.name === "Execd preparation regression tests").run,
    /node --test scripts\/prepare-execd\.test\.mjs/u,
  );
  for (const [name, directory, packageName] of [
    ["rust_helper", "computer-use-helper", "poracode-computer-use"],
    ["mcp_relay", "mcp-relay", "poracode-mcp-relay"],
    ["git_helper", "git-helper", "poracode-git-helper"],
  ]) {
    const job = ci.jobs[name];
    assert.equal(job.defaults.run["working-directory"], "native");
    assert.equal(job.env.CARGO_PROFILE_DEV_DEBUG, "0", name);
    const cache = job.steps.find((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
    assert.equal(cache.with.workspaces, "native");
    for (const stepName of ["Lint", "Test", "Check documentation"]) {
      const step = job.steps.find((candidate) => candidate.name === stepName);
      assert.ok(step.run.includes(`--config ${directory}/.cargo/config.toml`));
      assert.ok(step.run.includes(`-p ${packageName}`));
    }
    const deny = job.steps.find((step) => step.name === "Check dependencies");
    assert.equal(deny["working-directory"], `native/${directory}`);
  }
  const foundations = ci.jobs.rust_helper.steps.find(
    (step) => step.name === "Test foundational workspace crates",
  );
  for (const crate of ["framing", "hello", "custody", "paths", "terminal", "winres"])
    assert.ok(foundations.run.includes(`-p poracode-${crate}`));
  const foundationLint = ci.jobs.rust_helper.steps.find(
    (step) => step.name === "Lint foundational crates and service launcher",
  );
  for (const stepName of ["Test execd", "Lint execd", "Check execd documentation"]) {
    const step = ci.jobs.rust_helper.steps.find((candidate) => candidate.name === stepName);
    assert.match(step.run, /--config execd\/\.cargo\/config\.toml/u);
    assert.match(step.run, /-p poracode-execd\b/u);
    assert.equal(step.if, undefined);
  }
  const execdLint = ci.jobs.rust_helper.steps.find((step) => step.name === "Lint execd");
  assert.match(execdLint.run, /--all-targets --all-features/u);
  assert.match(execdLint.run, /-- -D warnings/u);
  const execdDeny = ci.jobs.rust_helper.steps.find(
    (step) => step.name === "Check execd dependencies",
  );
  assert.equal(execdDeny.if, "runner.os == 'Linux'");
  assert.equal(execdDeny["working-directory"], "native/execd");
  assert.equal(execdDeny.run, "cargo deny check");
  assert.equal(foundations.if, undefined);
  assert.equal(foundationLint.if, undefined);
  assert.equal(
    ci.jobs.rust_helper.strategy.matrix.os,
    "${{ fromJSON(needs.changes.outputs.rust_helper_runners) }}",
  );
  assert.equal(
    ci.jobs.rust_helper.steps.find((step) => step.name === "Check formatting").run,
    "cargo fmt --all -- --check",
  );
  const helperCache = ci.jobs.rust_helper.steps.find((step) => step.name === "Cache Rust build");
  assert.equal(helperCache.with["prefix-key"], "rust-helper-ci");
  assert.equal(helperCache.with.key, undefined);
  assert.equal(helperCache.with["cache-workspace-crates"] ?? false, false);
  const linuxTest = ci.jobs.rust_helper.steps.find(
    (step) => step.name === "Test (Linux X11 and D-Bus)",
  );
  assert.ok(linuxTest.run.includes("--config computer-use-helper/.cargo/config.toml"));
  assert.ok(linuxTest.run.includes("-p poracode-computer-use"));
  for (const [name, stepName, variable, binary] of [
    [
      "mcp_relay",
      "MCP relay transport tests (native)",
      "PORACODE_MCP_RELAY_BIN",
      "poracode-mcp-relay",
    ],
    [
      "git_helper",
      "Git helper parity tests (native)",
      "PORACODE_GIT_HELPER_BIN",
      "poracode-git-helper",
    ],
  ]) {
    const step = ci.jobs[name].steps.find((candidate) => candidate.name === stepName);
    assert.ok(step.env[variable].endsWith(`/native/target/debug/${binary}`));
  }
});

void test("Windows fast builds join installation, launchers and the server batch before the web build", async () => {
  const { steps } = (await readWorkflow("_server-artifact.yml")).jobs.build_windows;
  const install = steps.find((step) => step.run?.includes("ci-install-build-deps.sh server"));
  const assemble = steps.find((step) => step.name === "Build and assemble the server artifact");
  assert.ok(steps.indexOf(install) < steps.indexOf(assemble));
  for (const key of ["PORACODE_NATIVE_CARGO_PROFILE", "PORACODE_EXECD_HOST_ONLY"])
    assert.equal(install.env[key], assemble.env[key]);
  assert.match(
    install.run,
    /\) &\s+install_pid=\$![\s\S]*prebuild-native-workspace[\s\S]*wait "\$install_pid"/u,
  );
  const throughWebBuild = assemble.run.slice(0, assemble.run.indexOf("REQUIRE_ARGS=()"));
  const build = (
    batchStatus,
    execdStatus,
    profile = "ci-release",
    installStatus = 0,
    ownerStatus = 0,
  ) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
    RUNNER_OS=Windows
    PORACODE_NATIVE_CARGO_PROFILE=$1
    batch_status_stub=$2
    execd_status_stub=$3
    install_status_stub=$4
    owner_status_stub=$5
    set -e
    bash() { echo "$*"; return "$install_status_stub"; }
    bun() { echo "$*"; }
    node() {
      if [[ "$1" == scripts/prepare-pty-job-owner.mjs ]]; then
        echo "$*"
        return "$owner_status_stub"
      fi
      if [[ "$1" == scripts/prepare-execd.mjs ]]; then
        echo "execd"
        return "$execd_status_stub"
      fi
      [[ "$*" == "scripts/prebuild-native-workspace.mjs --set server-host --target x86_64-pc-windows-msvc" ]] || return 1
      [[ "$CARGO_TERM_VERBOSE" == true && "$CARGO_TERM_COLOR" == never ]] || return 1
      echo '       Fresh unchanged'
      echo '       Dirty native-dep: the env variable CC changed' >&2
      echo '     Running \`rustc --crate-name native_dep\`' >&2
      if [[ "$batch_status_stub" != 0 ]]; then echo 'error: build failed' >&2; fi
      return "$batch_status_stub"
    }
    (
      ${install.run}
    )
    ${throughWebBuild}
  `,
        "server-build",
        profile,
        String(batchStatus),
        String(execdStatus),
        String(installStatus),
        String(ownerStatus),
      ],
      { encoding: "utf8" },
    );
  const success = build(0, 0);
  assert.equal(success.status, 0, success.stderr);
  assert.match(
    success.stdout,
    /ci-install-build-deps\.sh server[\s\S]*prepare-pty-job-owner\.mjs --if-supported --host-only[\s\S]*execd[\s\S]*run build:web/u,
  );
  assert.equal(success.stdout.match(/Dirty native-dep/gu)?.length, 1);
  const installFailure = build(0, 0, "ci-release", 44);
  assert.equal(installFailure.status, 44, installFailure.stderr);
  assert.doesNotMatch(installFailure.stdout, /prepare-pty|execd|run build:web/u);
  const ownerFailure = build(0, 0, "ci-release", 0, 45);
  assert.equal(ownerFailure.status, 45, ownerFailure.stderr);
  assert.doesNotMatch(ownerFailure.stdout, /execd|run build:web/u);
  const launcher = build(0, 43);
  assert.equal(launcher.status, 43, launcher.stderr);
  assert.doesNotMatch(launcher.stdout, /run build:web/u);
  const release = build(42, 43, "release");
  assert.equal(release.status, 0, release.stderr);
  assert.match(release.stdout, /ci-install-build-deps\.sh server[\s\S]*run build:web/u);
  assert.doesNotMatch(release.stdout, /prepare-pty|execd|Dirty/u);
  const result = build(42, 0);
  assert.equal(result.status, 42, result.stderr);
  assert.doesNotMatch(result.stdout, /run build:web/u);
  assert.match(result.stdout, /Dirty native-dep: the env variable CC changed/u);
  assert.match(result.stdout, /error: build failed/u);
  assert.doesNotMatch(result.stdout, /Fresh|Running/u);
});

void test("qualification and release share one server-artifact workflow (plan D3)", async () => {
  const nativeCi = await readWorkflow("native-ci.yml");
  const qualification = nativeCi.jobs.server_install_qualification;
  assert.equal(
    qualification.uses,
    "./.github/workflows/_server-artifact.yml",
    "native-ci must call the one reusable server artifact workflow",
  );
  assert.ok(nativeCi.jobs.native_gate.needs.includes("server_install_qualification"));

  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    const serverArtifact = release.jobs.server_artifact;
    assert.equal(
      serverArtifact.uses,
      "./.github/workflows/_server-artifact.yml",
      `${releaseName} must qualify the server artifact with the shared workflow`,
    );
    assert.ok(release.jobs.release.needs.includes("server_artifact"));
  }
});

void test("the reusable workflow builds once, qualifies the exact artifact, and covers the platform matrix", async () => {
  const workflow = await readWorkflow("_server-artifact.yml");
  const build = workflow.jobs.build;
  const steps = build.steps;
  const names = steps.map((step) => step.name);
  for (const required of [
    "Build and assemble the server artifact",
    "Require every advertised prebuild and the web client in the tarball",
    "Build the standalone container",
    "Install outside the checkout without a toolchain",
    "Qualify doctor, start, pair, thread turn, SIGTERM",
    "Qualify the publishable launcher against the real tarball",
    "Upload the qualified server artifact",
  ]) {
    assert.ok(names.includes(required), `${required} is required in _server-artifact.yml`);
  }
  const rustCache = steps.find((step) => step.name === "Cache native workspace build");
  assert.ok(rustCache.uses.startsWith("Swatinem/rust-cache@"));
  assert.equal(rustCache.with.workspaces, "native");

  // The matrix must build and qualify macOS arm64+x64 and native Linux arm64,
  // not silently drop to one Linux tarball.
  const matrixEntries = [build, workflow.jobs.build_darwin, workflow.jobs.build_windows].flatMap(
    (job) => job.strategy.matrix.include,
  );
  const linuxLeg = matrixEntries.find((entry) => entry.name === "linux");
  const darwinLeg = matrixEntries.find((entry) => entry.name === "darwin");
  assert.ok(linuxLeg && linuxLeg.os === "ubuntu-latest");
  assert.match(String(linuxLeg.require_targets), /inputs\.require_targets/u);
  const trigger = workflow.on ?? workflow[true];
  const defaultLinuxTargets = String(trigger.workflow_call.inputs.require_targets.default);
  assert.match(defaultLinuxTargets, /linux-x64/u);
  assert.match(defaultLinuxTargets, /linux-arm64/u);
  assert.ok(darwinLeg && darwinLeg.os === "macos-26");
  assert.match(String(darwinLeg.require_targets), /darwin-arm64/u);
  assert.match(String(darwinLeg.require_targets), /darwin-x64/u);

  // Windows x64 is built and qualified natively (no cross build, no rebuild),
  // with bash as the one run shell and the same pinned Bun as the other legs.
  const windowsLeg = matrixEntries.find((entry) => entry.name === "windows");
  assert.ok(windowsLeg && windowsLeg.os === "windows-latest");
  assert.equal(windowsLeg.require_targets, "win32-x64");
  assert.equal(build.defaults.run.shell, "bash");
  const setupBun = steps.find((step) => step.name === "Setup Bun");
  assert.equal(setupBun.uses, "./.github/actions/setup-bun");
  assert.equal(setupBun.if, undefined);

  const nativeEntries = [
    workflow.jobs.native_qualification,
    workflow.jobs.darwin_qualification,
  ].flatMap((job) => job.strategy.matrix.include);
  assert.ok(
    nativeEntries.some(
      (entry) =>
        entry.target === "linux-arm64" &&
        entry.os === "ubuntu-24.04-arm" &&
        entry.computer_use === false,
    ),
    "the native Linux arm64 qualification leg is required",
  );
  assert.ok(
    nativeEntries.some(
      (entry) =>
        entry.target === "darwin-x64" &&
        entry.os === "macos-15-intel" &&
        entry.computer_use === true,
    ),
    "the native macOS x64 qualification leg is required",
  );
  const nativeInstall = workflow.jobs.native_qualification.steps.find(
    (step) => step.name === "Install and qualify the native target from the qualified tarball",
  );
  assert.match(String(nativeInstall.env.PORACODE_EXPECT_COMPUTER_USE), /matrix\.computer_use/u);

  const assemble = steps.find((step) => step.name === "Build and assemble the server artifact");
  // One web build feeds the bundled client (plan D2); the same recipe runs for
  // qualification and release.
  assert.match(assemble.run, /bun run build:web/u);
  assert.match(assemble.run, /--require-target/u);
  assert.match(assemble.run, /--target/u);
  assert.match(assemble.run, /assemble-server-tarball/u);
  assert.match(assemble.run, /prepare-server-native/u);
  assert.doesNotMatch(assemble.run, /prepare-cli/u);
  assert.match(assemble.run, /prepare-relay\.mjs --host-only --require/u);
  assert.doesNotMatch(assemble.run, /bun run prepare:execd/u);
  assert.match(
    assemble.run,
    /if \[ "\$\{RUNNER_OS\}" = "Windows" \]; then\s+bun run prepare:service-launcher/u,
  );
  assert.doesNotMatch(assemble.run, /prepare-wsl(?:fs|exec)\.mjs/u);
  assert.match(assemble.run, /node --test scripts\/prepare-service-launcher\.test\.mjs/u);
  assert.ok(
    assemble.run.indexOf("prepare:service-launcher") <
      assemble.run.indexOf("assemble-server-tarball.mjs"),
  );
  const execdIntegrationIndex = steps.findIndex(
    (step) => step.name === "Exercise the staged Windows execd",
  );
  assert.ok(execdIntegrationIndex > steps.indexOf(assemble));
  const execdIntegration = steps[execdIntegrationIndex];
  assert.equal(execdIntegration.if, "${{ runner.os == 'Windows' }}");
  assert.equal(
    execdIntegration.env.PORACODE_EXECD_TEST_EXECUTABLE,
    "${{ github.workspace }}/resources/execd/win32-x64/execd-v1.exe",
  );
  assert.match(
    execdIntegration.run,
    /cargo test --manifest-path native\/Cargo\.toml --locked -p poracode-execd --test windows/u,
  );
  assert.match(execdIntegration.run, /pty_bridge_reports_exit_when_the_shell_exits/u);
  const execdIntegrationTest = await readFile(
    new URL("../native/execd/tests/windows.rs", import.meta.url),
    "utf8",
  );
  assert.match(execdIntegrationTest, /PORACODE_EXECD_TEST_EXECUTABLE/u);
  assert.match(execdIntegrationTest, /fn pty_bridge_reports_exit_when_the_shell_exits\s*\(/u);

  // One node script installs without a toolchain on every OS; the POSIX-only
  // bash symlink recipe is gone.
  const install = steps.find(
    (step) => step.name === "Install outside the checkout without a toolchain",
  );
  assert.match(install.run, /scripts\/ci-install-no-toolchain\.mjs/u);
  assert.doesNotMatch(install.run, /ln -s|command -v/u);
  const noToolchain = await readFile(
    new URL("./ci-install-no-toolchain.mjs", import.meta.url),
    "utf8",
  );
  assert.match(noToolchain, /leaked into install PATH/u);
  assert.match(noToolchain, /install-server-prefix/u);

  const qualify = steps.find(
    (step) => step.name === "Qualify doctor, start, pair, thread turn, SIGTERM",
  );
  assert.match(qualify.run, /server-install-qualification\.mjs/u);
  assert.match(qualify.run, /--artifact/u);

  const launcher = steps.find(
    (step) => step.name === "Qualify the publishable launcher against the real tarball",
  );
  assert.match(launcher.run, /poracode-cli-qualification\.mjs/u);
  assert.match(launcher.run, /--runtime-tarball/u);

  const standalone = steps.find(
    (step) => step.name === "Qualify the zero-Node standalone archive without host Node on PATH",
  );
  for (const script of [
    "server-install-qualification",
    "service-qualification",
    "cli-host-qualification",
    "installer-qualification",
  ])
    assert.match(standalone.run, new RegExp(`node scripts/${script}\\.mjs`, "u"));

  // The tarball-content gate follows the overlay manifests for BOTH modules
  // (the host sqlite binding intentionally has a different path from cross
  // bindings), and no step may pick an arbitrary tarball out of a list.
  const prebuilds = steps.find(
    (step) => step.name === "Require every advertised prebuild and the web client in the tarball",
  );
  assert.match(prebuilds.run, /verify-server-tarball-contents\.mjs/u);
  assert.match(prebuilds.run, /--overlay-root dist\/server-native/u);
  assert.match(prebuilds.run, /VERIFY_ARGS\+=\(--target "\$target"\)/u);
  for (const step of steps) {
    assert.doesNotMatch(step.run ?? "", /\|\s*head\s+-n\s*1/u, "no arbitrary tarball selection");
  }

  const upload = steps.find((step) => step.name === "Upload the qualified server artifact");
  assert.ok(upload.with.path.includes("dist/server-artifact.json"));
  assert.equal(
    upload.with["if-no-files-found"],
    "error",
    "a missing qualified file must fail the leg, never warn",
  );

  // The aggregate job merges every leg's metadata into one manifest and
  // verifies it before upload; a duplicate/dropped target fails closed.
  const aggregateSteps = workflow.jobs.aggregate.steps;
  const merge = aggregateSteps.find(
    (step) => step.name === "Merge, verify, and emit the aggregate artifact",
  );
  assert.match(merge.run, /generate-runtime-manifest\.mjs/u);
  assert.match(merge.run, /--verify/u);
  assert.match(merge.run, /ARGS\+=\(--artifact/u);
  // Per-leg metadata handling reads env vars in a node script; nothing is
  // interpolated into node -p source, and win32-x64 is copied by the same
  // platform-arch naming as every other leg.
  assert.match(merge.run, /ci-server-artifact-meta\.mjs aggregate-leg/u);
  for (const step of [...steps, ...aggregateSteps, ...workflow.jobs.native_qualification.steps]) {
    assert.doesNotMatch(step.run ?? "", /node -p "require\('\$/u);
  }
  const aggregateUpload = aggregateSteps.find(
    (step) => step.name === "Upload the aggregate qualified artifact",
  );
  assert.equal(aggregateUpload.with["if-no-files-found"], "error");
  assert.equal(aggregateUpload.with.overwrite, true);
  assert.equal(aggregateUpload.with.name, "${{ inputs.artifact_name }}-qualified");
  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    const downloads = release.jobs.release.steps.filter((step) =>
      step.uses?.startsWith("actions/download-artifact"),
    );
    assert.ok(
      downloads.some((step) => step.with.name === "poracode-server-artifact-qualified"),
      `${releaseName} must download the verified aggregate, not the per-leg builds`,
    );
  }
});

void test("out-of-checkout qualification requires each target's truthful optional capabilities", () => {
  const doctor = (computerUse) => ({
    hostServices: { ssh: { enabled: true }, computerUse: { enabled: computerUse } },
  });
  const capabilities = (computerUse) => ({ ssh: true, computerUse });

  assert.doesNotThrow(() =>
    assertOutOfCheckoutCapabilities(doctor(true), capabilities(true), true),
  );
  assert.doesNotThrow(() =>
    assertOutOfCheckoutCapabilities(doctor(false), capabilities(false), false),
  );
  assert.throws(
    () => assertOutOfCheckoutCapabilities(doctor(false), capabilities(false), true),
    /computerUse:true/u,
  );
  assert.throws(
    () => assertOutOfCheckoutCapabilities(doctor(true), capabilities(true), false),
    /computerUse:false/u,
  );
});

void test("the server artifact workflow carries no node-pty rebuild or cross-build step", async () => {
  const workflow = await readWorkflow("_server-artifact.yml");
  const steps = workflow.jobs.build.steps;
  assert.equal(
    steps.find((step) => step.name === "Build native dependencies for the tarball"),
    undefined,
  );
  assert.equal(
    steps.find((step) => step.name === "Cross-build the linux-arm64 node-pty binding"),
    undefined,
  );
  for (const step of steps) {
    assert.doesNotMatch(String(step.run ?? ""), /node-pty|ci-rebuild-node-pty/u);
  }
});

void test("macOS launch failures block both the signed DMG app and extracted updater", async (t) => {
  const mac = (await readWorkflow("_build.yml")).jobs.package_mac;
  const { run } = mac.steps.find(
    (step) => step.name === "Verify macOS app bundles and updater ZIPs",
  );
  for (const entry of mac.strategy.matrix.include) {
    const root = await mkdtemp(join(tmpdir(), "mac-launch-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const app = `${entry.app_pattern} Nightly.app`;
    await mkdir(join(root, "release/mac", app), { recursive: true });
    if (entry.target === "zip") await writeFile(join(root, "release/Poracode-test.zip"), "");
    const script = run
      .slice(run.indexOf("apps=("))
      .replace(/\$\{\{ matrix\.(\w+) \}\}/gu, (_, key) => entry[key]);
    const result = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
        shopt -s nullglob
        RUNNER_TEMP=.
        PORACODE_CHANNEL=nightly
        RELEASE_VERSION=2
        verify_app() { test -d "$1"; }
        ditto() { mkdir "$4/Lightcode Nightly.app"; }
        node() { echo "$2"; return 42; }
        ${script}`,
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 42, result.stderr);
    if (entry.target === "zip") {
      assert.match(
        result.stdout.trim(),
        /^\.\/poracode-update-verify\.\w+\/Lightcode Nightly\.app$/u,
      );
    } else {
      assert.equal(result.stdout.trim(), `release/mac/${app}`);
    }
  }
});

void test("macOS updater and DMG packaging run as independent single-arch legs and merge updater manifests", async () => {
  const build = await readWorkflow("_build.yml");
  assert.equal(build.jobs.mac_prepare["runs-on"], "macos-15");
  assert.equal(build.jobs.package_mac.needs, "mac_prepare");
  assert.equal(build.jobs.package_mac["runs-on"], "${{ matrix.os }}");
  assert.equal(build.jobs.mac_updater_manifest.needs, "package_mac");

  const macLegs = build.jobs.package_mac.strategy.matrix.include;
  assert.deepEqual(macLegs.map((entry) => entry.artifact).sort(), [
    "dist-mac-dmg-arm64",
    "dist-mac-dmg-x64",
    "dist-mac-updater-arm64",
    "dist-mac-updater-x64",
  ]);
  for (const entry of macLegs) {
    assert.ok(["zip", "dmg"].includes(entry.target));
    assert.ok(["arm64", "x64"].includes(entry.arch));
    assert.equal(entry.os, entry.arch === "x64" ? "macos-15-intel" : "macos-15");
    assert.equal(entry.expected_lipo_arch, entry.arch === "x64" ? "x86_64" : "arm64");
    assert.ok(entry.app_pattern);
    assert.equal(entry.expected_zips, entry.target === "zip" ? 1 : 0);
  }
  const steps = build.jobs.package_mac.steps;
  const packageStep = steps.find((step) => step.name === "Package macOS");
  assert.match(
    packageStep.run,
    /--target "\$\{\{ matrix\.target \}\}" --arch "\$\{\{ matrix\.arch \}\}"/u,
  );
  const verifyStep = steps.find(
    (step) => step.name === "Verify macOS app bundles and updater ZIPs",
  );
  assert.match(verifyStep.run, /matrix\.app_pattern/u);
  assert.match(verifyStep.run, /matrix\.expected_zips/u);
  assert.match(verifyStep.run, /matrix\.expected_lipo_arch/u);
  const upload = steps.find((step) => step.name === "Upload built artifacts");
  assert.equal(upload.if, "matrix.target == 'zip'");
  assert.doesNotMatch(upload.with.path, /latest\*\.yml|nightly\*\.yml|\*-mac\.yml/u);
  const manifestFragmentUpload = steps.find(
    (step) => step.name === "Upload macOS updater manifest fragment",
  );
  assert.equal(manifestFragmentUpload.if, "matrix.target == 'zip'");
  assert.equal(manifestFragmentUpload.with.name, "mac-updater-manifest-${{ matrix.arch }}");
  const dmgUpload = steps.find((step) => step.name === "Upload macOS DMG artifacts");
  assert.equal(dmgUpload.if, "matrix.target == 'dmg'");
  assert.match(dmgUpload.with.path, /Poracode-\*\.dmg/u);
  assert.doesNotMatch(dmgUpload.with.path, /latest\*\.yml|nightly\*\.yml/u);

  const mergeUpload = build.jobs.mac_updater_manifest.steps.find(
    (step) => step.name === "Upload merged macOS updater manifest",
  );
  assert.equal(mergeUpload.with.name, "dist-mac-updater-manifest");

  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    const downloads = release.jobs.release.steps.filter((candidate) =>
      candidate.uses?.startsWith("actions/download-artifact@"),
    );
    const distDownload = downloads.find(
      (step) => step.with.name === undefined && step.with.pattern === "dist-*",
    );
    assert.ok(distDownload);
    const distPattern = new RegExp(`^${distDownload.with.pattern.replace("*", ".*")}$`, "u");
    for (const expected of [
      "dist-mac-updater-arm64",
      "dist-mac-updater-x64",
      "dist-mac-dmg-arm64",
      "dist-mac-dmg-x64",
      "dist-mac-updater-manifest",
    ]) {
      assert.match(expected, distPattern);
    }
    for (const step of downloads) {
      const matcher = step.with.name ?? step.with.pattern;
      const pattern = new RegExp(`^${matcher.replace("*", ".*")}$`, "u");
      for (const internalArtifact of [
        "mac-desktop-prepared",
        "mac-updater-manifest-x64",
        "mac-updater-manifest-arm64",
        "win32-arm64-helpers",
      ]) {
        assert.doesNotMatch(internalArtifact, pattern);
      }
    }
  }
});

void test("Linux desktop releases build x64 and arm64 natively without colliding caches or uploads", async () => {
  const build = await readWorkflow("_build.yml");
  const linuxLegs = build.jobs.build.strategy.matrix.include.filter(
    (entry) => entry.platform === "linux",
  );
  assert.deepEqual(
    linuxLegs.map((entry) => ({
      os: entry.os,
      artifact: entry.artifact,
      arch: entry.arch,
      helperTargets: entry["helper-targets"],
      rustTargets: entry["rust-targets"],
    })),
    [
      {
        os: "ubuntu-latest",
        artifact: "dist-linux",
        arch: "x64",
        helperTargets: "linux-x64",
        rustTargets: "x86_64-unknown-linux-musl",
      },
      {
        os: "ubuntu-24.04-arm",
        artifact: "dist-linux-arm64",
        arch: "arm64",
        helperTargets: "linux-arm64",
        rustTargets: "aarch64-unknown-linux-musl",
      },
    ],
  );
  const steps = build.jobs.build.steps;
  const muslStep = steps.find((step) => step.name === "Install Linux helper build tools");
  assert.equal(muslStep.if, "matrix.platform == 'linux'");
  assert.match(muslStep.run, /\blibarchive-tools\b/u);
  assert.match(muslStep.run, /\bzstd\b/u);
  const uploadArtifacts = steps.find((step) => step.name === "Upload built artifacts");
  assert.match(uploadArtifacts.with.path, /release\/Poracode-\*\.pacman/u);
  const electronCache = steps.find((step) => step.name === "Cache Electron binary");
  assert.match(electronCache.with.key, /runner\.arch/u);
  assert.match(electronCache.with["restore-keys"], /runner\.arch/u);
  const buildStep = steps.find((step) => step.name === "Build app");
  assert.equal(
    buildStep.env.PORACODE_SOURCEMAPS,
    "${{ matrix.platform == 'linux' && matrix.arch == 'x64' && '1' || '0' }}",
  );
  const sentryStep = steps.find((step) => step.name === "Upload Sentry source maps");
  assert.equal(sentryStep.if, "matrix.platform == 'linux' && matrix.arch == 'x64'");
  for (const stepName of [
    "Prepare computer-use helper",
    "Prepare MCP relay",
    "Prepare Git helper",
    "Package Windows/Linux",
  ]) {
    const step = steps.find((candidate) => candidate.name === stepName);
    assert.equal(step.env.MATRIX_ARCH, "${{ matrix.arch }}", `${stepName} must pass MATRIX_ARCH`);
    assert.match(step.run, /--arch "\$MATRIX_ARCH"/u, `${stepName} must forward --arch`);
  }
  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    const download = release.jobs.release.steps.find(
      (step) => step.name === "Download all build artifacts",
    );
    const pattern = new RegExp(`^${download.with.pattern.replace("*", ".*")}$`, "u");
    assert.match("dist-linux-arm64", pattern);
  }
});

void test("server and desktop stage WSL after Rust restore and before the build", async () => {
  const caches = [];
  for (const [file, mode, build] of [
    ["_server-artifact.yml", "server", "Build and assemble the server artifact"],
    ["_build.yml", "desktop", "Build app"],
  ]) {
    const { steps } = (await readWorkflow(file)).jobs.build;
    const cache = steps.findIndex((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
    const install = steps.findIndex((step) =>
      step.run?.includes(`bash scripts/ci-install-build-deps.sh ${mode}`),
    );
    assert.ok(
      cache >= 0 && cache < install && install < steps.findIndex((step) => step.name === build),
    );
    assert.equal(steps[install].if, undefined);
    const save = steps.find((step) => step.id === "wsl-master");
    const restore = steps.find((step) => step.id === "wsl-restore");
    assert.ok(steps.indexOf(save) < install && steps.indexOf(restore) < install);
    assert.equal(save.if, "runner.os == 'Windows' && github.ref == 'refs/heads/master'");
    assert.equal(restore.if, "runner.os == 'Windows' && github.ref != 'refs/heads/master'");
    assert.ok(save.uses.startsWith("actions/cache@"));
    assert.ok(restore.uses.startsWith("actions/cache/restore@"));
    assert.deepEqual(restore.with, save.with);
    assert.equal(save.with["restore-keys"], undefined);
    assert.equal(
      steps[install].env.WSL_CACHE_HIT,
      "${{ steps.wsl-master.outputs.cache-hit || steps.wsl-restore.outputs.cache-hit }}",
    );
    caches.push(save.with);
  }
  assert.deepEqual(caches[0], caches[1]);
  assert.ok(caches[0].key.startsWith("wsl-services-v2-"));
  const patterns = [...caches[0].key.matchAll(/'([^']+)'/gu)].map((match) => match[1]);
  const covered = (file) => patterns.some((pattern) => matchesGlob(file, pattern));
  assert.equal(covered("native/hostd/src/main.rs"), false);
  assert.equal(covered("native/target/release/example"), false);
  const lock = parseToml(await readFile(new URL("../native/Cargo.lock", import.meta.url), "utf8"));
  const local = new Map(lock.package.filter((pkg) => !pkg.source).map((pkg) => [pkg.name, pkg]));
  const services = new Set(["poracode-wslexec", "poracode-wslfs"]);
  for (const name of services) {
    for (const dependency of local.get(name).dependencies ?? []) {
      const [crate] = dependency.split(" ");
      if (local.has(crate)) services.add(crate);
    }
  }
  assert.deepEqual(
    services,
    new Set([
      "poracode-wslexec",
      "poracode-wslfs",
      "poracode-paths",
      "poracode-watch",
      "poracode-hook-contract",
    ]),
  );
  assert.ok(caches[0].key.includes("PORACODE_RELEASE_CHANNEL"));
  for (const input of [
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "native/.cargo/config.toml",
    "native/wslexec/src/main.rs",
    "native/wslfs/src/main.rs",
    "native/crates/poracode-paths/src/lib.rs",
    "native/crates/poracode-watch/src/lib.rs",
    "native/crates/poracode-hook-contract/src/lib.rs",
    "scripts/prepare-wslfs.mjs",
    "scripts/prepare-wslexec.mjs",
    "scripts/lib/wslexec-prepare.mjs",
    "scripts/lib/native-helper-prepare.mjs",
    "scripts/ci-install-build-deps.sh",
  ])
    assert.ok(covered(input), input);
});

void test("Windows joins both required WSL builds and retries only dependency installation", async (t) => {
  const script = await readFile(new URL("./ci-install-build-deps.sh", import.meta.url), "utf8");
  const root = await mkdtemp(join(tmpdir(), "wsl-staging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["wslfs", "wslexec"]) {
    const dir = join(root, "resources/wsl-helpers", name);
    for (const target of ["linux-x64", "linux-arm64"]) {
      await mkdir(join(dir, target), { recursive: true });
      await writeFile(join(dir, target, `poracode-${name}`), target);
    }
    await writeFile(join(dir, "manifest.json"), name);
  }
  const run = (os, mode, fail = "", hit = false) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
      RUNNER_OS=$1
      fail=$2
      shift 2
      bun() { echo "bun $*"; [[ "$fail" != bun ]]; }
      node() { echo "node $*"; [[ "$fail" != "$1" && "$fail" != "\${2:-none}" ]]; }
      sleep() { :; }
      ${script}
    `,
        "ci-install",
        os,
        fail,
        mode,
      ],
      { cwd: root, encoding: "utf8", env: { ...process.env, WSL_CACHE_HIT: String(hit) } },
    );
  const server = run("Windows", "server");
  assert.equal(server.status, 0, server.stderr);
  assert.match(server.stdout, /bun install --frozen-lockfile --ignore-scripts/u);
  assert.match(server.stdout, /node node_modules\/bun\/install\.js/u);
  const cached = run("Windows", "server", "", true);
  assert.equal(cached.status, 0, cached.stderr);
  assert.match(cached.stdout, /prepare-wslexec\.mjs --check/u);
  assert.doesNotMatch(cached.stdout, /--require/u);
  const stale = run("Windows", "desktop", "--check", true);
  assert.equal(stale.status, 0, stale.stderr);
  assert.equal(stale.stdout.match(/--require/gu)?.length, 2);
  await writeFile(join(root, "resources/wsl-helpers/wslfs/linux-arm64/poracode-wslfs"), "bad");
  const corrupt = run("Windows", "server", "", true);
  assert.equal(corrupt.status, 0, corrupt.stderr);
  assert.equal(corrupt.stdout.match(/--require/gu)?.length, 2);
  for (const helper of ["scripts/prepare-wslfs.mjs", "scripts/prepare-wslexec.mjs"]) {
    assert.ok(server.stdout.includes(`node ${helper} --require`));
    const failed = run("Windows", "desktop", helper);
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(failed.stdout.split(helper).length - 1, 1);
  }
  for (const fail of ["bun", "node_modules/bun/install.js"]) {
    const failed = run("Windows", "server", fail);
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(failed.stdout.match(/bun install --frozen-lockfile/gu)?.length, 3);
    assert.equal(failed.stdout.match(/prepare-wsl/gu)?.length, 2);
  }
  const linux = run("Linux", "desktop");
  assert.equal(linux.status, 0, linux.stderr);
  assert.equal(linux.stdout.trim(), "bun install --frozen-lockfile");
});

void test("desktop packaging prepares its assets once and carries no SSH machine runtime", async () => {
  const build = await readWorkflow("_build.yml");
  const assetsStep = build.jobs.build.steps.find((step) => step.name === "Prepare package assets");
  assert.ok(assetsStep, "_build.yml/build must prepare the package assets");
  assert.match(assetsStep.run, /bun run prepare:package-assets/u);
  const packWinLinux = build.jobs.build.steps.find((step) => step.name === "Package Windows/Linux");
  assert.ok(
    build.jobs.build.steps.indexOf(packWinLinux) > build.jobs.build.steps.indexOf(assetsStep),
  );
  assert.doesNotMatch(packWinLinux.run, /prepare:package-assets/u);

  const macAssetsStep = build.jobs.mac_prepare.steps.find(
    (step) => step.name === "Prepare package assets",
  );
  assert.ok(macAssetsStep, "_build.yml/mac_prepare must prepare the package assets");
  assert.match(macAssetsStep.run, /bun run prepare:package-assets/u);
  const macArchiveUploadPrep = build.jobs.mac_prepare.steps.find(
    (step) => step.name === "Archive prepared macOS inputs",
  );
  assert.ok(
    build.jobs.mac_prepare.steps.indexOf(macArchiveUploadPrep) >
      build.jobs.mac_prepare.steps.indexOf(macAssetsStep),
  );
  const packMac = build.jobs.package_mac.steps.find((step) => step.name === "Package macOS");
  assert.equal(build.jobs.package_mac.needs, "mac_prepare");
  assert.doesNotMatch(packMac.run, /prepare:package-assets/u);
  const server = await readWorkflow("_server-artifact.yml");
  const assemble = server.jobs.build.steps.find(
    (step) => step.name === "Build and assemble the server artifact",
  );
  const { scripts } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.match(assemble.run, /bun run build:web/u);
  assert.match(scripts["build:web"], /bun run prepare:web:ssh/u);
  assert.match(scripts["prepare:web:ssh"], /bun run prepare:package-assets/u);
  assert.ok(
    scripts["prepare:web:ssh"].indexOf("build:electron") <
      scripts["prepare:web:ssh"].indexOf("build-web-ssh-runtime"),
  );
  assert.match(scripts["prepare:package-assets"], /prepare-agent-plugins\.mjs/u);
  assert.equal(scripts["prepare:execd"], "node scripts/prepare-execd.mjs");
  const execdPrepare = "node scripts/prepare-execd.mjs --if-supported";
  for (const name of ["build:electron", "prepare:package-assets"]) {
    assert.ok(scripts[name].includes(execdPrepare), `${name} must prepare execd`);
    assert.ok(
      scripts[name].indexOf("prepare-pty-job-owner.mjs") < scripts[name].indexOf(execdPrepare),
    );
    assert.doesNotMatch(scripts[name], /prepare-execd\.mjs --if-supported --host-only/u);
  }
  assert.ok(
    scripts["build:electron"].indexOf(execdPrepare) < scripts["build:electron"].indexOf("tsdown"),
  );
  assert.match(
    scripts["dev:runtime"],
    /prepare-pty-job-owner\.mjs --if-supported --host-only && node scripts\/prepare-execd\.mjs --if-supported --host-only && node scripts\/dev-runtime-watch\.mjs/u,
  );
  assert.doesNotMatch(assemble.run, /bun run prepare:(package-assets|agent-plugins)/u);

  const desktop = await readFile(
    new URL("../scripts/build-desktop-artifact.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    desktop,
    /- dist\/main\/sshEnvironmentWorker\.cjs/u,
    "the retired Node SSH utility child must not be shipped",
  );
  assert.match(
    desktop,
    /- from: resources\/hostd/u,
    "poracode-hostd must ship as an extra resource for SSH and host services",
  );
  assert.doesNotMatch(
    desktop,
    /ssh-runtime-archive/u,
    "SSH machines download the published server for their own system",
  );
});

void test("release promotes the qualified bytes and never rebuilds the tarball", async () => {
  const build = await readWorkflow("_build.yml");
  const buildSteps = build.jobs.build.steps.map((step) => step.name);
  assert.ok(
    !buildSteps.some((name) => /server tarball/i.test(name ?? "")),
    "the desktop build must not assemble a second server recipe",
  );
  const upload = build.jobs.build.steps.find((step) => step.name === "Upload built artifacts");
  assert.ok(
    !upload.with.path.includes("poracode-server-"),
    "desktop upload must not carry a server tarball",
  );

  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    const releaseSteps = release.jobs.release.steps;
    const verifyIndex = releaseSteps.findIndex((step) =>
      /Verify every qualified server artifact/u.test(step.name ?? ""),
    );
    const publishIndex = releaseSteps.findIndex((step) =>
      step.uses?.startsWith("softprops/action-gh-release"),
    );
    assert.ok(verifyIndex >= 0, `${releaseName} must verify the qualified artifacts`);
    assert.ok(publishIndex > verifyIndex, `${releaseName} must verify before publishing`);
    const verify = releaseSteps[verifyIndex];
    assert.equal(verify.run, "node scripts/ci-server-artifact-meta.mjs verify-release");
    assert.equal(verify.env.ASSETS, "${{ runner.temp }}/release-assets");
    assert.equal(verify.env.RELEASE_VERSION, "${{ needs.prepare.outputs.version }}");
    // The installers and SHA256SUMS are added after verification and before
    // the draft upload, so the checksums cover every uploaded asset.
    const checksumsIndex = releaseSteps.findIndex(
      (step) => step.name === "Add the one-line installers and release checksums",
    );
    assert.ok(checksumsIndex > verifyIndex && checksumsIndex < publishIndex);
    assert.match(releaseSteps[checksumsIndex].run, /website\/public\/install\.sh/u);
    assert.match(releaseSteps[checksumsIndex].run, /website\/public\/install\.ps1/u);
    assert.match(releaseSteps[checksumsIndex].run, /release-checksums\.mjs "\$ASSETS"/u);
    assert.ok(
      !releaseSteps.some((step) => /assemble:server-tarball/u.test(step.run ?? "")),
      `${releaseName} must not rebuild the tarball after qualification`,
    );
  }

  // npm allows up to 10 trusted publishers per package; one dispatched
  // publish-npm.yml keeps a single trusted-publisher entry to audit. Both
  // trains dispatch it after their GitHub release, gated on explicit
  // authorization, then wait for the run so a failed publish fails the
  // release. Stable takes `latest`; nightly only ever takes `nightly`
  // (a prerelease must never take the mutable `latest` dist-tag, which the
  // publish script also refuses).
  for (const [releaseName, tag] of [
    ["release.yml", "latest"],
    ["release-nightly.yml", "nightly"],
  ]) {
    const npmJob = (await readWorkflow(releaseName)).jobs.publish_npm;
    assert.ok(npmJob, `${releaseName} must define the npm publication job`);
    assert.match(String(npmJob.if), /NPM_PUBLISH_ENABLED/u);
    assert.ok(npmJob.needs.includes("release"), "npm publishes only after the GitHub release");
    assert.equal(npmJob.permissions.actions, "write");
    assert.equal(npmJob.permissions.contents, "read", "the sparse checkout reads the repository");
    assert.equal(npmJob.permissions["id-token"], undefined, "only publish-npm.yml mints OIDC");
    // The dispatch, the lookup of the run it started and the wait live in
    // scripts/dispatch-npm-publish.mjs (dispatch-npm-publish.test.mjs), which
    // the job checks out on its own before running it.
    const dispatchIndex = npmJob.steps.findIndex(
      (step) => step.name === "Dispatch the npm trusted-publisher workflow",
    );
    const dispatch = npmJob.steps[dispatchIndex];
    assert.equal(
      dispatch.run,
      `node scripts/dispatch-npm-publish.mjs --version "$RELEASE_VERSION" --source-ref "$SOURCE_REF" --dist-tag ${tag}`,
    );
    assert.equal(dispatch.env.RELEASE_VERSION, "${{ needs.prepare.outputs.version }}");
    assert.equal(dispatch.env.SOURCE_REF, "${{ needs.prepare.outputs.source_ref }}");
    assert.equal(dispatch.env.GH_TOKEN, "${{ github.token }}");
    const checkoutIndex = npmJob.steps.findIndex((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.ok(checkoutIndex >= 0 && checkoutIndex < dispatchIndex);
    assert.equal(
      npmJob.steps[checkoutIndex].with["sparse-checkout"],
      "scripts/dispatch-npm-publish.mjs",
    );
  }

  const publish = await readWorkflow("publish-npm.yml");
  assert.equal(
    publish["run-name"],
    "Publish poracode ${{ inputs.version }} (${{ inputs.dist_tag }}) for run ${{ inputs.source_run_id }}",
    "the dispatch lookup matches the exact version, channel and source run",
  );
  const publishJob = publish.jobs.publish;
  assert.match(String(publishJob.if), /NPM_PUBLISH_ENABLED/u);
  assert.equal(publishJob.permissions["id-token"], "write");
  const trigger = publish.on ?? publish[true];
  assert.deepEqual(trigger.workflow_dispatch.inputs.dist_tag.options, ["latest", "nightly"]);
  const steps = publishJob.steps;
  const verifySource = steps.find(
    (step) => step.name === "Verify the source run and the public release",
  );
  assert.match(
    verifySource.run,
    /\.github\/workflows\/release\.yml:latest \| \.github\/workflows\/release-nightly\.yml:nightly/u,
  );
  assert.match(verifySource.run, /isDraft/u);
  assert.equal(verifySource.env.DIST_TAG, "${{ inputs.dist_tag }}");
  const checkout = steps.find((step) => step.name === "Checkout the release source");
  assert.equal(checkout.with.ref, "refs/tags/v${{ inputs.version }}");
  assert.equal(checkout.with["fetch-depth"], 2);
  const source = steps.find((step) => step.name === "Verify the release source commit");
  assert.equal(source.env.SOURCE_REF, "${{ inputs.source_ref }}");
  assert.ok(
    steps.indexOf(source) > steps.indexOf(checkout) &&
      steps.indexOf(source) < steps.findIndex((step) => step.run?.includes("node scripts/")),
  );
  assert.match(source.run, /git diff --exit-code --quiet/u);
  const download = steps.find((step) => step.name === "Download the aggregate qualified artifact");
  assert.equal(download.with["run-id"], "${{ inputs.source_run_id }}");
  const compare = steps.findIndex(
    (step) => step.name === "Require the public release to carry the qualified manifest",
  );
  const publishIndex = steps.findIndex(
    (step) => step.name === "Pack and publish the exact qualified package",
  );
  assert.ok(compare >= 0 && compare < publishIndex);
  assert.match(steps[compare].run, /^cmp /u);
  const publishStep = steps[publishIndex];
  assert.match(publishStep.run, /publish-npm-package\.mjs/u);
  assert.match(publishStep.run, /--standalone/u);
  assert.match(publishStep.run, /--tag "\$DIST_TAG"/u);
  assert.match(
    publishStep.run,
    /--trusted-publishing/u,
    "the OIDC publish job must opt in explicitly; ambient OIDC env is not authority",
  );
});

void test("self-contained archives are built and qualified natively from the qualified bytes", async () => {
  const workflow = await readWorkflow("_server-artifact.yml");
  const {
    build: primary,
    build_darwin: mac,
    build_windows: windows,
    native_qualification: alternate,
    darwin_qualification: intel,
    aggregate,
  } = workflow.jobs;
  assert.equal(primary.needs, "linux_arm64_helpers");
  for (const job of [mac, windows]) {
    assert.equal(job.needs, undefined);
    assert.deepEqual(job.steps, primary.steps);
    assert.deepEqual(job.defaults, primary.defaults);
  }
  assert.equal(alternate.needs, "build");
  assert.equal(intel.needs, "build_darwin");
  assert.deepEqual(intel.steps, alternate.steps);
  const entries = [primary, mac, windows, alternate, intel].flatMap(
    (job) => job.strategy.matrix.include,
  );
  const expected = {
    "linux-x64": ["ubuntu-latest", "linux"],
    "linux-arm64": ["ubuntu-24.04-arm", "linux"],
    "darwin-arm64": ["macos-26", "darwin"],
    "darwin-x64": ["macos-15-intel", "darwin"],
    "win32-x64": ["windows-latest", "windows"],
  };
  assert.deepEqual(entries.map((entry) => entry.target).sort(), Object.keys(expected).sort());
  for (const entry of entries) {
    assert.deepEqual(
      [entry.os, entry.build_leg ?? entry.name],
      expected[entry.target],
      entry.target,
    );
    assert.equal(entry.computer_use, entry.target !== "linux-arm64");
  }
  const steps = primary.steps.slice(-3);
  assert.deepEqual(alternate.steps.slice(-3), steps);
  const [build, qualify, upload] = steps;
  const download = alternate.steps.find(
    (step) => step.name === "Download the build leg's exact bytes",
  );
  assert.equal(build.env.QUALIFIED_DIR, "dist");
  assert.equal(download.with.path, build.env.QUALIFIED_DIR);
  assert.equal(download.with.name, "${{ inputs.artifact_name }}-build-${{ matrix.build_leg }}");
  assert.equal(build.env.TARGET, "${{ matrix.target }}");
  assert.match(build.run, /ci-server-artifact-meta\.mjs native-target/u);
  assert.match(build.run, /build-standalone-archive\.mjs/u);
  assert.equal(qualify.name, "Qualify the zero-Node standalone archive without host Node on PATH");
  assert.match(qualify.run, /server-install-qualification\.mjs .*--standalone/u);
  assert.match(qualify.run, /poracode-cli-qualification\.mjs --runtime-tarball "\$ARCHIVE"/u);
  assert.match(
    qualify.run,
    /installer-qualification\.mjs --archive "\$ARCHIVE" --metadata "\$METADATA"/u,
  );
  assert.match(String(qualify.env.PORACODE_EXPECT_COMPUTER_USE), /matrix\.computer_use/u);
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.overwrite, true);
  assert.equal(upload.with.name, "${{ inputs.artifact_name }}-standalone-${{ matrix.target }}");

  assert.deepEqual(aggregate.needs, [
    "build",
    "build_darwin",
    "build_windows",
    "native_qualification",
    "darwin_qualification",
  ]);
  const merge = aggregate.steps.find(
    (step) => step.name === "Merge, verify, and emit the aggregate artifact",
  );
  assert.match(merge.run, /ci-server-artifact-meta\.mjs aggregate-standalone/u);
  assert.match(merge.run, /generate-runtime-manifest\.mjs "\$\{STANDALONE_ARGS\[@\]\}"/u);
  assert.match(merge.run, /--verify "\$\{STANDALONE_ARGS\[@\]\}"/u);
});

void test("the terminal turn command is valid in sh, cmd.exe and PowerShell and only its output matches", () => {
  const posix = terminalTurnInput("linux");
  const windows = terminalTurnInput("win32");
  assert.ok(posix.endsWith("\n") && windows.endsWith("\r"));
  for (const input of [posix, windows]) {
    // The needle is computed/formatted at runtime, so echoed input can never contain it.
    assert.ok(!input.includes("pty-192-turn"));
    assert.ok(!/\$\(|`/u.test(input), "no shell-specific expansion syntax");
    assert.ok(!/\bnode\b/u.test(input), "zero-Node standalone shells must not require node");
  }
});

void test("standalone qualification PATH holds the bundled runtime but no host Node or npm", async () => {
  const { standaloneQualificationPath } = await import("./server-install-qualification.mjs");
  const posix = standaloneQualificationPath(
    "/prefix/current/runtime",
    { PATH: "/opt/node/bin:/usr/bin" },
    "linux",
  );
  assert.equal(posix.split(":")[0], "/prefix/current/runtime");
  assert.ok(!posix.split(":").includes("/opt/node/bin"), posix);
  // A git-only shim replaces a package-manager bin directory that holds node.
  const shimmed = standaloneQualificationPath(
    "/prefix/current/runtime",
    { PATH: "/opt/homebrew/bin:/usr/bin" },
    "darwin",
    "/tmp/poracode-qualify-git-x",
  );
  assert.deepEqual(shimmed.split(":").slice(0, 2), [
    "/prefix/current/runtime",
    "/tmp/poracode-qualify-git-x",
  ]);
  assert.ok(!shimmed.split(":").includes("/opt/homebrew/bin"), shimmed);
  const windows = standaloneQualificationPath(
    "C:\\p\\current\\runtime",
    { Path: "C:\\hostedtoolcache\\node;C:\\Windows\\System32", SystemRoot: "C:\\Windows" },
    "win32",
  );
  const entries = windows.split(";");
  assert.equal(entries[0], "C:\\p\\current\\runtime");
  assert.ok(entries.includes("C:\\Windows\\System32\\WindowsPowerShell\\v1.0"), windows);
  assert.ok(!entries.includes("C:\\hostedtoolcache\\node"), windows);
});

void test("release workflows support partial --failed reruns and pin Rust setup", async () => {
  const serverArtifactRaw = await readFile(workflowUrl("_server-artifact.yml"), "utf8");
  assert.doesNotMatch(
    serverArtifactRaw,
    /github\.run_attempt/u,
    "attempt-suffixed artifact names break partial --failed reruns when prior build legs are reused",
  );
  const serverArtifact = parse(serverArtifactRaw);
  for (const [jobName, job] of Object.entries(serverArtifact.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/upload-artifact@")) {
        assert.equal(
          step.with?.overwrite,
          true,
          `_server-artifact.yml ${jobName}/${step.name} must overwrite on rerun`,
        );
      }
    }
  }

  const build = await readWorkflow("_build.yml");
  for (const [jobName, job] of Object.entries(build.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("dtolnay/rust-toolchain@")) {
        assert.match(
          step.uses,
          /^dtolnay\/rust-toolchain@[0-9a-f]{40}$/u,
          `_build.yml ${jobName} must pin dtolnay/rust-toolchain to a full commit SHA`,
        );
      }
      if (step.uses?.startsWith("actions/upload-artifact@")) {
        assert.equal(
          step.with?.overwrite,
          true,
          `_build.yml ${jobName}/${step.name} must overwrite on rerun`,
        );
      }
    }
  }

  const publish = await readWorkflow("publish-npm.yml");
  const download = publish.jobs.publish.steps.find(
    (step) => step.name === "Download the aggregate qualified artifact",
  );
  const pattern = new RegExp(`^${download.with.pattern.replace("*", ".*")}$`, "u");
  assert.match("poracode-server-artifact-qualified", pattern);
});

void test("release helpers are complete and signed before build manifests freeze", async () => {
  const buildWorkflow = await readWorkflow("_build.yml");
  const macPrepare = buildWorkflow.jobs.mac_prepare.steps;
  const macNames = macPrepare.map((step) => step.name);
  const compile = macNames.indexOf("Compile macOS execd slices");
  const sign = macNames.indexOf("Sign macOS execd slices");
  assert.ok(compile >= 0 && compile < sign && sign < macNames.indexOf("Build app"));
  assert.match(macPrepare[compile].run, /prepare-execd\.mjs --out-dir tmp\/release-execd/u);
  assert.equal(macPrepare[sign].run, "node scripts/sign-mac-execd.mjs");

  const packageMac = buildWorkflow.jobs.package_mac.steps;
  assert.equal(
    packageMac.find((step) => step.name === "Package macOS").env.PORACODE_PRESIGNED_EXECD,
    "1",
  );
  const verify = packageMac.find(
    (step) => step.name === "Verify macOS app bundles and updater ZIPs",
  ).run;
  assert.match(verify, /cmp "resources\/\$execd"/u);
  const declaration = verify.split("\n").find((line) => line.trim().startsWith("local execd="));
  assert.ok(declaration);
  if (process.platform !== "win32") {
    for (const [arch, dir] of [
      ["x86_64", "x64"],
      ["arm64", "arm64"],
    ]) {
      const actual = execFileSync(
        "bash",
        ["-ec", `check() { ${declaration}; echo "$execd"; }; check`],
        { env: { ...process.env, expected_arch: arch }, encoding: "utf8" },
      );
      assert.equal(actual.trim(), `execd/darwin-${dir}/execd-v1`);
    }
  }
  const server = (await readWorkflow("_server-artifact.yml")).jobs.build.steps;
  const setup = server.find((step) => step.name === "Setup Rust for native helpers");
  assert.match(setup.with.targets, /x86_64-apple-darwin/u);
  assert.match(setup.with.targets, /aarch64-unknown-linux-gnu/u);
  assert.match(
    server.find((step) => step.name === "Install Linux helper build tools").run,
    /gcc-aarch64-linux-gnu libc6-dev-arm64-cross/u,
  );
  const build = server.find((step) => step.name === "Build and assemble the server artifact");
  assert.match(
    build.run,
    /CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc[\s\S]*bun run build:web/u,
  );
});

void test("Rust cleanup follows master cache producers even if another job failed", async () => {
  const workflow = await readWorkflow("prune-rust-caches.yml");
  assert.deepEqual(workflow.on, {
    workflow_run: {
      workflows: [
        (await readWorkflow("ci.yml")).name,
        (await readWorkflow("warm-ci-caches.yml")).name,
        (await readWorkflow("native-ci.yml")).name,
      ],
      branches: ["master"],
      types: ["completed"],
    },
  });
  const job = workflow.jobs.prune;
  assert.equal(
    job.if,
    "github.event.workflow_run.event == 'push' && " +
      "github.event.workflow_run.head_repository.full_name == github.repository && " +
      "(github.event.workflow_run.conclusion == 'success' || github.event.workflow_run.conclusion == 'failure')",
  );
  assert.deepEqual(job.permissions, { contents: "read", actions: "write" });
  assert.equal(job.steps[0].with.ref, undefined);
  assert.equal(job.steps[0].with["persist-credentials"], false);
});

void test("only fully superseded Rust dependency generations are pruned", () => {
  const previous = {
    id: 1,
    ref: "refs/heads/master",
    key: "v0-rust-release-host-Windows_NT-x64-40524fec-3e757b65",
    version: "format",
    size_in_bytes: 123,
    created_at: "2026-12-21T20:00:00Z",
    last_accessed_at: "2026-12-22T11:48:00Z",
  };
  const latest = {
    ...previous,
    id: 2,
    key: previous.key.replace("3e757b65", "994680aa"),
    created_at: "2026-12-22T12:13:00Z",
    last_accessed_at: "2026-12-22T12:13:00Z",
  };
  const keep = [
    { version: "other" },
    { ref: "refs/pull/42/merge" },
    { key: previous.key.replace("40524fec", "deadbeef") },
    { key: previous.key.replace("x64", "arm64") },
    { key: previous.key.replace("Windows_NT", "Linux") },
    { key: previous.key.replace("v0-rust-release-host", "wsl-services-v2") },
    { last_accessed_at: "2026-12-22T12:14:00Z" },
    { created_at: latest.created_at },
  ].map((extra, i) => ({ ...previous, id: i + 3, ...extra }));
  assert.deepEqual(supersededRustCaches([latest, ...keep, previous]), [previous]);
  assert.deepEqual(supersededRustCaches([previous, { ...latest, size_in_bytes: 0 }]), []);
});

void test("Blood pruning follows the configured job and shared cache keys", async () => {
  const jobs = (await readWorkflow("_blood-helpers.yml")).jobs;
  const old = [];
  const current = [];
  for (const [job, os, arch] of [
    ["helpers", "Linux", "arm64"],
    ["helpers", "Linux", "x64"],
    ["helpers", "Darwin", "arm64"],
    ["windows_helpers", "Windows_NT", "x64"],
    ["windows_writer", "Windows_NT", "x64"],
  ]) {
    const cache = jobs[job].steps.find((step) => step.id === "rust-cache").with;
    const prefix = [cache["prefix-key"], cache["shared-key"] ?? job, os, arch, "40524fec"].join(
      "-",
    );
    const entry = {
      ref: "refs/heads/master",
      version: "format",
      size_in_bytes: 123,
      id: old.length + 1,
      key: prefix + "-3e757b65",
      created_at: "2026-12-21T20:00:00Z",
      last_accessed_at: "2026-12-22T11:48:00Z",
    };
    old.push(entry);
    current.push({
      ...entry,
      id: entry.id + 10,
      key: prefix + "-994680aa",
      created_at: "2026-12-22T12:13:00Z",
    });
  }
  assert.deepEqual(supersededRustCaches(old), []);
  assert.deepEqual(supersededRustCaches([...old, ...current]), old);
});

void test("CI caches write only on master, destroyed/doomed merge groups cancel fast, and Android uses Google Maven mirror", async () => {
  // 1. Every Swatinem/rust-cache across CI and build workflows only saves on master
  // so ephemeral pull_request / merge_group refs never thrash the 10 GB repo quota.
  for (const workflowName of [
    "ci.yml",
    "native-ci.yml",
    "_server-artifact.yml",
    "_build.yml",
    "release-nightly.yml",
    "release-pwa.yml",
    "windows-wsl-qualification.yml",
    "warm-ci-caches.yml",
  ]) {
    const workflow = await readWorkflow(workflowName);
    const rustSteps = Object.values(workflow.jobs).flatMap((job) =>
      (job.steps ?? []).filter((step) => step.uses?.startsWith("Swatinem/rust-cache@")),
    );
    assert.ok(rustSteps.length > 0, `${workflowName} should configure Swatinem/rust-cache`);
    for (const step of rustSteps) {
      assert.equal(
        step.with?.["save-if"],
        "${{ github.ref == 'refs/heads/master' }}",
        `${workflowName} rust-cache must save only on master`,
      );
    }
  }

  // 2. Only Compose, release and warming jobs can write Gradle caches on master.
  const readOnlyOffMaster = "${{ github.ref != 'refs/heads/master' }}";
  for (const [workflowName, expected] of [
    [
      "native-ci.yml",
      {
        android: readOnlyOffMaster,
        remote_v3_contract: true,
        android_api37_runtime: true,
        android_api34_runtime: true,
      },
    ],
    ["release-mobile.yml", { android: readOnlyOffMaster }],
    ["warm-gradle.yml", { warm_gradle: readOnlyOffMaster }],
  ]) {
    const workflow = await readWorkflow(workflowName);
    const gradleSteps = Object.entries(workflow.jobs).flatMap(([id, job]) =>
      (job.steps ?? [])
        .filter((step) => step.uses?.startsWith("gradle/actions/setup-gradle@"))
        .map((step) => [id, step.with?.["cache-read-only"]]),
    );
    assert.equal(gradleSteps.length, Object.keys(expected).length, workflowName);
    assert.deepEqual(Object.fromEntries(gradleSteps), expected, workflowName);
  }

  // 3. Destroyed merge groups have their orphaned runs cancelled safely (candidates
  // collected before live-ref lookup + exact ref check before cancel).
  const cancel = await readWorkflow("cancel-destroyed-merge-group.yml");
  assert.deepEqual(cancel.on.merge_group, { types: ["checks_requested"], branches: ["master"] });
  assert.equal(cancel.permissions.contents, "read");
  assert.equal(cancel.permissions.actions, "write");
  const cancelRun = cancel.jobs.cancel.steps[0].run;
  assert.ok(
    cancelRun.indexOf("actions/runs?event=merge_group") <
      cancelRun.indexOf("git/matching-refs/heads/gh-readonly-queue/"),
    "must collect candidate runs before snapshotting live queue refs",
  );
  assert.match(cancelRun, /git\/ref\/heads\/\$head_branch/u);
  assert.match(cancelRun, /actions\/runs\/\$run_id\/cancel/u);

  // 4. Fast merge-group qualification mode is opt-in, uses an isolated cache prefix,
  // and never weakens release defaults or warms empty release cache keys.
  const serverArtifact = await readWorkflow("_server-artifact.yml");
  const trigger = serverArtifact.on ?? serverArtifact[true];
  assert.equal(trigger.workflow_call.inputs.qualification_mode.default, "full");
  assert.equal(
    serverArtifact.jobs.linux_arm64_helpers.if,
    "${{ inputs.qualification_mode != 'fast' }}",
  );
  assert.equal(
    serverArtifact.jobs.native_qualification.if,
    "${{ inputs.qualification_mode != 'fast' }}",
  );
  assert.equal(
    serverArtifact.jobs.darwin_qualification.if,
    "${{ inputs.qualification_mode != 'fast' }}",
  );
  const serverRustCache = serverArtifact.jobs.build.steps.find((step) =>
    step.uses?.startsWith("Swatinem/rust-cache@"),
  );
  assert.equal(
    serverRustCache.with["prefix-key"],
    "${{ inputs.qualification_mode == 'fast' && 'server-fast-ci' || 'v0-rust' }}",
  );
  assert.equal(serverRustCache.with["add-job-id-key"], false);
  const warmWorkflow = await readWorkflow("warm-ci-caches.yml");
  const gradleWorkflow = await readWorkflow("warm-gradle.yml");
  assert.deepEqual(gradleWorkflow.on.push.branches, ["master"]);
  assert.ok("workflow_call" in gradleWorkflow.on);
  assert.ok("schedule" in warmWorkflow.on && "workflow_dispatch" in warmWorkflow.on);
  assert.equal(warmWorkflow.jobs.warm_gradle.if, "github.event_name != 'push'");
  assert.equal(warmWorkflow.jobs.warm_gradle.uses, "./.github/workflows/warm-gradle.yml");
  assert.deepEqual(gradleWorkflow.on.push.paths, [
    ".github/workflows/warm-gradle.yml",
    "android/settings.gradle.kts",
    "android/build.gradle.kts",
    "android/app/build.gradle.kts",
  ]);
  assert.ok(!warmWorkflow.on.push.paths.includes("bun.lock"));
  const warms = (path) => warmWorkflow.on.push.paths.some((pattern) => matchesGlob(path, pattern));
  for (const path of gradleWorkflow.on.push.paths) assert.ok(!warms(path), path);
  for (const path of [
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "native/hostd/Cargo.toml",
    "native/crates/poracode-paths/Cargo.toml",
    "native/hostd/.cargo/config.toml",
  ]) {
    assert.ok(warms(path), path);
  }
  assert.ok(!warms("native/hostd/src/main.rs"));
  const warmSteps = warmWorkflow.jobs.warm_bun_and_fast_rust.steps;
  assert.equal(warmSteps.find((step) => step.name === "Setup Bun").with["registry-cache"], "none");
  assert.ok(!warmSteps.some((step) => step.run?.includes("bun install")));
  const warmRustCache = warmWorkflow.jobs.warm_bun_and_fast_rust.steps.find((step) =>
    step.uses?.startsWith("Swatinem/rust-cache@"),
  );
  assert.equal(warmRustCache.with["prefix-key"], "server-fast-ci");
  assert.equal(warmRustCache.id, "fast-rust-cache");
  assert.equal(warmRustCache.with["add-job-id-key"], false);
  assert.equal(warmRustCache.with.key, "server-host");
  assert.equal(
    serverRustCache.with.key,
    "${{ inputs.qualification_mode == 'fast' && 'server-host' || 'release-host' }}",
  );
  const warmHelpers = warmWorkflow.jobs.warm_bun_and_fast_rust.steps.find(
    (step) => step.name === "Warm ci-release native helper dependencies",
  );
  assert.equal(warmHelpers.env.PORACODE_NATIVE_CARGO_PROFILE, "ci-release");
  assert.equal(warmHelpers.if, "steps.fast-rust-cache.outputs.cache-hit != 'true'");
  assert.match(
    warmHelpers.run,
    /prebuild-native-workspace\.mjs --set server-host --target "\$TARGET"/u,
  );
  const warmGradle = gradleWorkflow.jobs.warm_gradle.steps.find((step) =>
    step.run?.includes("./gradlew"),
  );
  assert.match(warmGradle.run, /\btestDebugUnitTest\b/u);
  const assembleStep = serverArtifact.jobs.build.steps.find(
    (step) => step.name === "Build and assemble the server artifact",
  );
  assert.equal(
    assembleStep.env.PORACODE_NATIVE_CARGO_PROFILE,
    "${{ inputs.qualification_mode == 'fast' && 'ci-release' || 'release' }}",
  );
  assert.equal(assembleStep.env.PORACODE_NATIVE_SKIP_CLEAN, "1");
  assert.match(
    assembleStep.run,
    /if \[ "\$PORACODE_NATIVE_CARGO_PROFILE" = "ci-release" \]; then[\s\S]*--set server-host/u,
  );
  assert.doesNotMatch(assembleStep.run, /--target x86_64-apple-darwin --target/u);
  assert.ok(
    serverArtifact.jobs.linux_arm64_helpers.steps.every(
      (step) => !step.run?.includes("prebuild-native-workspace"),
    ),
  );
  assert.equal(
    assembleStep.env.PORACODE_MAC_HOST_ARCH_ONLY,
    "${{ inputs.qualification_mode == 'fast' && '1' || '0' }}",
  );
  assert.equal(
    assembleStep.env.PORACODE_EXECD_HOST_ONLY,
    "${{ inputs.qualification_mode == 'fast' && '1' || '0' }}",
  );

  const nativeCi = await readWorkflow("native-ci.yml");
  const ci = await readWorkflow("ci.yml");
  const rustCache = (job) =>
    job.steps.find((step) => step.uses?.startsWith("Swatinem/rust-cache@")).with;
  const webCache = rustCache(ci.jobs.typecheck);
  for (const job of [
    nativeCi.jobs.android_api37_runtime,
    nativeCi.jobs.native_e2e_foundation,
    (await readWorkflow("release-nightly.yml")).jobs.deploy_pwa,
    (await readWorkflow("release-pwa.yml")).jobs.web,
  ]) {
    const hostCache = rustCache(job);
    assert.equal(hostCache["prefix-key"], webCache["prefix-key"]);
    assert.equal(hostCache["shared-key"], webCache["shared-key"] ?? "typecheck");
  }
  const wsl = (await readWorkflow("windows-wsl-qualification.yml")).jobs.hosted_nat;
  const host = ci.jobs.host_services;
  const warmHost = warmWorkflow.jobs.host_services;
  assert.equal(warmHost.if, "github.ref == 'refs/heads/master'");
  assert.deepEqual(warmHost.strategy.matrix.os, ["windows-latest", "macos-latest"]);
  assert.deepEqual(warmHost.env, host.env);
  assert.deepEqual(rustCache(warmHost), rustCache(host));
  const warmDeps = warmHost.steps.find((step) => step.run?.includes("cargo check"));
  const cache = warmHost.steps.find((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
  assert.equal(warmDeps.if, `steps.${cache.id}.outputs.cache-hit != 'true'`);
  assert.equal(warmDeps["working-directory"], host.defaults.run["working-directory"]);
  const lint = host.steps.find((step) => step.name === "Lint host services");
  assert.equal(
    warmDeps.run.replace(/\\\s+/gu, "").trim(),
    lint.run.replace("cargo clippy", "cargo check").replace(" -- -D warnings", "") +
      "\ncargo build --locked -p poracode-execd -p poracode-hostd",
  );
  assert.equal(host.env.CARGO_PROFILE_DEV_DEBUG, "0");
  assert.equal(wsl.env.CARGO_PROFILE_DEV_DEBUG, host.env.CARGO_PROFILE_DEV_DEBUG);
  assert.equal(rustCache(wsl)["prefix-key"], rustCache(host)["prefix-key"]);
  assert.equal(rustCache(wsl)["shared-key"], rustCache(host)["shared-key"] ?? "host_services");
  assert.equal(
    nativeCi.jobs.server_install_qualification.with.qualification_mode,
    "${{ (github.event_name == 'merge_group' || github.event_name == 'pull_request') && 'fast' || 'full' }}",
  );

  // 5. Android settings.gradle.kts places Google's Maven Central mirror ahead of mavenCentral().
  const settings = await readFile(
    new URL("../android/settings.gradle.kts", import.meta.url),
    "utf8",
  );
  const mirrorUrl = "https://maven-central.storage-download.googleapis.com/maven2";
  const mirrorMatches = [
    ...settings.matchAll(new RegExp(mirrorUrl.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "gu")),
  ];
  const centralMatches = [...settings.matchAll(/mavenCentral\(\)/gu)];
  assert.equal(
    mirrorMatches.length,
    2,
    "both pluginManagement and dependencyResolutionManagement need the mirror",
  );
  assert.equal(centralMatches.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.ok(
      mirrorMatches[i].index < centralMatches[i].index,
      "mirror must precede mavenCentral()",
    );
  }
});

void test("native-helper-prepare resolves ci-release profiles, macOS fast triples, and isolates freshness", async (t) => {
  const { builtBinary, isCurrent, macBuildTriples, recordFreshness, resolveCargoProfile } =
    await import("./lib/native-helper-prepare.mjs");

  // macBuildTriples returns both triples in full mode and only host triple in fast mode.
  assert.deepEqual(macBuildTriples("arm64", false), [
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
  ]);
  assert.deepEqual(macBuildTriples("arm64", true), ["aarch64-apple-darwin"]);
  assert.deepEqual(macBuildTriples("x64", true), ["x86_64-apple-darwin"]);

  // builtBinary maps dev -> debug and preserves custom Cargo profile names.
  assert.equal(
    builtBinary("/target", "aarch64-apple-darwin", "dev", "poracode-hostd"),
    join("/target", "aarch64-apple-darwin", "debug", "poracode-hostd"),
  );
  assert.equal(
    builtBinary("/target", "aarch64-apple-darwin", "release", "poracode-hostd"),
    join("/target", "aarch64-apple-darwin", "release", "poracode-hostd"),
  );
  assert.equal(
    builtBinary("/target", "aarch64-apple-darwin", "ci-release", "poracode-hostd"),
    join("/target", "aarch64-apple-darwin", "ci-release", "poracode-hostd"),
  );
  assert.equal(
    builtBinary("/target", "x86_64-pc-windows-msvc", "ci-release", "poracode-hostd", ".exe"),
    join("/target", "x86_64-pc-windows-msvc", "ci-release", "poracode-hostd.exe"),
  );

  // resolveCargoProfile only overrides release with allowlisted profiles.
  assert.equal(resolveCargoProfile("release", {}), "release");
  assert.equal(
    resolveCargoProfile("release", { PORACODE_NATIVE_CARGO_PROFILE: "ci-release" }),
    "ci-release",
  );
  assert.equal(resolveCargoProfile("dev", { PORACODE_NATIVE_CARGO_PROFILE: "ci-release" }), "dev");
  assert.throws(
    () => resolveCargoProfile("release", { PORACODE_NATIVE_CARGO_PROFILE: "bench" }),
    /Unsupported PORACODE_NATIVE_CARGO_PROFILE/u,
  );

  // A fast single-arch macOS binary must never satisfy a full universal freshness check.
  const root = await mkdtemp(join(tmpdir(), "helper-freshness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "poracode-hostd");
  await writeFile(bin, "binary-bytes");
  recordFreshness(bin, "fp-1", root, "ci-release", { macHostArchOnly: true });
  assert.equal(isCurrent(bin, "fp-1", root, "ci-release", { macHostArchOnly: true }), true);
  assert.equal(isCurrent(bin, "fp-1", root, "ci-release", { macHostArchOnly: false }), false);
  assert.equal(isCurrent(bin, "fp-1", root, "release", { macHostArchOnly: false }), false);
  recordFreshness(bin, "fp-1", root, "release", { macHostArchOnly: false });
  assert.equal(isCurrent(bin, "fp-1", root, "release", { macHostArchOnly: false }), true);
  assert.equal(isCurrent(bin, "fp-1", root, "release", { macHostArchOnly: true }), false);

  for (const helper of ["execd", "pty-job-owner"]) {
    const source = await readFile(new URL(`./prepare-${helper}.mjs`, import.meta.url), "utf8");
    assert.match(source, /process\.env\.PORACODE_EXECD_HOST_ONLY === "1"/u);
  }
});

void test("release builds use ThinLTO, skip per-helper clean, parallelize Windows arm64 helpers, and avoid off-master cache bloat", async () => {
  const cargoToml = await readFile(new URL("../native/Cargo.toml", import.meta.url), "utf8");
  const releaseProfile =
    /\[profile\.release\][\s\S]*?(?=\n\[profile\.)/u.exec(cargoToml)?.[0] ?? "";
  assert.match(releaseProfile, /^lto\s*=\s*"thin"/mu);
  assert.match(releaseProfile, /^codegen-units\s*=\s*16/mu);
  assert.match(releaseProfile, /^opt-level\s*=\s*"s"/mu);
  for (const name of ["hostd", "hostdb-writer", "supervisor", "computer-use"]) {
    assert.ok(
      cargoToml
        .replaceAll("\r\n", "\n")
        .includes(`[profile.ci-release.package.poracode-${name}]\nopt-level = 0`),
    );
  }

  const build = await readWorkflow("_build.yml");
  assert.equal(build.jobs.build.env?.PORACODE_NATIVE_SKIP_CLEAN, "1");
  for (const job of [build.jobs.build, build.jobs.mac_prepare]) {
    assert.ok(job.steps.every((step) => !step.run?.includes("--set desktop-")));
  }

  const winArm64 = build.jobs.win_arm64_helpers;
  assert.ok(winArm64, "_build.yml must define parallel win_arm64_helpers job");
  assert.equal(winArm64["runs-on"], "windows-latest");
  assert.equal(winArm64.env?.PORACODE_NATIVE_SKIP_CLEAN, "1");
  const arm64Upload = winArm64.steps.find((step) => step.name === "Upload Windows arm64 helpers");
  assert.equal(arm64Upload.with.name, "win32-arm64-helpers");
  assert.equal(arm64Upload.with.overwrite, true);

  const buildSteps = build.jobs.build.steps;
  const stageArm64Index = buildSteps.findIndex(
    (step) => step.name === "Stage Windows arm64 helpers",
  );
  const prepareCuIndex = buildSteps.findIndex(
    (step) => step.name === "Prepare computer-use helper",
  );
  assert.ok(stageArm64Index >= 0 && stageArm64Index < prepareCuIndex);
  assert.match(
    buildSteps[stageArm64Index].run,
    /wait-for-run-artifact\.mjs win32-arm64-helpers tmp\/win32-arm64-helpers "build \/ Build Windows arm64 helpers"/u,
  );
  assert.match(
    buildSteps[stageArm64Index].run,
    /prebuild-native-workspace\.mjs --set win-arm64-helpers --stage-from tmp\/win32-arm64-helpers --stage-target-id win32-arm64/u,
  );

  for (const releaseName of ["release.yml", "release-nightly.yml"]) {
    const release = await readWorkflow(releaseName);
    for (const step of release.jobs.release.steps.filter((candidate) =>
      candidate.uses?.startsWith("actions/download-artifact@"),
    )) {
      const matcher = step.with.name ?? step.with.pattern;
      const pattern = new RegExp(`^${matcher.replace("*", ".*")}$`, "u");
      assert.doesNotMatch("win32-arm64-helpers", pattern);
    }
    const checkout = release.jobs.release.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(
      checkout.with["fetch-depth"],
      1,
      `${releaseName} release checkout should be shallow`,
    );
  }

  const browserLayout = await readWorkflow("browser-layout.yml");
  const playwrightCaches = browserLayout.jobs.browser_layout.steps.filter((step) =>
    String(step.with?.key).startsWith("playwright-chromium-"),
  );
  assert.equal(playwrightCaches.length, 2);
  const saveCache = playwrightCaches.find((step) => step.uses?.startsWith("actions/cache@"));
  const restoreCache = playwrightCaches.find((step) =>
    step.uses?.startsWith("actions/cache/restore@"),
  );
  assert.equal(saveCache.if, "github.ref == 'refs/heads/master'");
  assert.equal(restoreCache.if, "github.ref != 'refs/heads/master'");
});
