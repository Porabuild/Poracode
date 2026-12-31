import { appendFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DOCUMENTATION_PATH = /^(?:docs\/|[^/]+\.md$|\.github\/.+\.md$|\.agents\/.+\.md$)/u;
const CLASSIFIER_PATH = /^scripts\/ci-(?:change-scope|pr-evidence)\.mjs$/u;
const ANDROID_PATH = /^android\//u;
const IOS_PATH = /^ios\//u;
const KNOWN_PATH =
  /^(?:docs\/|[^/]+\.md$|\.(?:agents|claude|github|husky)\/|\.(?:editorconfig|env\.example|envrc|gitattributes|gitignore|nvmrc|oxfmtrc\.json|oxlintrc(?:\.type-aware)?\.json|vercelignore)$|(?:android|blood|blood-helpers|branding|build|chrome-extension|ios|native|packages|packaging|patches|protocol|public|resources|scripts|src|tests|tui|website)\/|(?:LICENSE|bun\.lock|bunfig\.toml|index\.html|lingui\.config\.ts|lint-staged\.config\.js|package\.json|postcss\.config\.mjs|skills-lock\.json|tsconfig\.json|tsdown\.config\.ts|turbo\.json|vercel\.json|vite\.config\.ts|vitest(?:\.(?:browser|integration|perf))?\.config\.ts)$)/u;

const JS_TOOLCHAIN_PATH =
  /^(?:package\.json|bun\.lock|bunfig\.toml|patches\/|vitest\.config\.ts|scripts\/renderer-fast-test-files\.(?:mjs|d\.mts)$|\.github\/actions\/setup-bun\/)/u;
const RUST_SHARED_BUILD_PATH =
  /^(?:native\/(?!quality\/)(?:[^/]+$|\.cargo\/|crates\/|[^/]+\/(?:Cargo\.toml$|\.cargo\/))|scripts\/lib\/native-(?:helper-prepare|artifact-cache)\.mjs$)/u;
const RUST_HELPER_PATH =
  /^(?:native\/(?:computer-use-helper|execd|locked-computer-use|pty-job-owner|server-service-launcher|wslfs|wslexec)\/|scripts\/(?:prepare-computer-use-helper|prepare-execd|prepare-locked-computer-use|locked-computer-use-installer)|src\/build\/nativeLauncherIdentity\.ts$|src\/shared\/(?:contracts\/execd(?:Artifact)?|execdArtifact)\.ts$|\.github\/workflows\/ci\.yml$)/u;
const MCP_RELAY_PATH =
  /^(?:native\/mcp-relay\/|src\/supervisor\/mcp\/|src\/shared\/(?:contracts\/mcpApps|mcpAppResources)\.ts$|scripts\/prepare-mcp-relay|\.github\/workflows\/ci\.yml$)/u;
const GIT_HELPER_PATH =
  /^(?:native\/git-helper\/|src\/supervisor\/git(?:\/|\.)|src\/supervisor\/(?:fileIndex|ProjectSearchIndex|projectTree|projectPaths|projectWatcher(?:Client|Filters|Worker)?)\.|src\/shared\/(?:searchMatching|reviewDiff)\.|scripts\/(?:prepare-git-helper|lib\/native-helper-prepare\.mjs$)|\.github\/workflows\/ci\.yml$)/u;
const HOST_SERVICES_PATH =
  /^(?:native\/(?:hostdb-writer|hostd|usage-scanner)\/|native\/mcp-relay\/(?:Cargo\.toml$|src\/(?!main\.rs$))|src\/shared\/host\/db\/|packages\/agents-usage\/src\/(?:historicalPricing|openRouterPricing)\.|scripts\/(?:prepare-(?:hostdb-writer|hostd|usage-scanner)|generate-hostdb-usage-pricing|rust-idle-qualify)|\.github\/workflows\/ci\.yml$)/u;
// Pure renderer utilities housed under `src/shared/` solely because shared
// contract/dedup files reference their TypeScript types (`import type`). They
// never enter server bundles, hostd, or remote-v3 contracts at runtime; the
// regression test in `scripts/ci-change-scope.test.mjs` enforces that invariant.
export const SHARED_RENDERER_ONLY_FILES = ["src/shared/paneLayout.ts", "src/shared/rowLayout.ts"];
const SHARED_RENDERER_ONLY_PATH = new Set(SHARED_RENDERER_ONLY_FILES);

const NATIVE_CONTRACT_PATH =
  /^(?:blood\/(?:packages\/protocol\/remote\.blood|contracts\/v3\.schema)$|protocol\/remote\/v3\/|src\/shared\/|tests\/native-e2e\/(?:harness\/operation-map\.json|operationMap\.test\.ts)$|android\/gradle|scripts\/remote-v3-|\.github\/workflows\/native-ci\.yml$)/u;
const NATIVE_IRRELEVANT_PATH =
  /^(?:blood\/(?!(?:packages\/protocol\/remote\.blood|contracts\/v3\.schema)$)|branding\/|chrome-extension\/|src\/renderer\/|src\/main\/|website\/|tui\/|native\/locked-computer-use\/|public\/|index\.html$|vite\.config\.ts$|postcss\.config\.mjs$|lingui\.config\.ts$|vercel\.json$|\.vercelignore$|vitest\.browser\.config\.ts$)/u;
const NATIVE_ANDROID_SHARED_PATH =
  /^(?:protocol\/remote\/v3\/|package\.json$|tests\/native-e2e\/harness\/|scripts\/(?:generate-android-themes|generate-native-custom-themes|native-e2e\.mjs$|ci-android-)|\.github\/workflows\/native-ci\.yml$)/u;
// On PRs, `package.json`-only changes (for example adding an npm script) defer
// Android Compose build/lint to the post-merge master run while real Android,
// protocol, theme-generator, and harness changes keep instant PR feedback.
const NATIVE_ANDROID_PREFLIGHT_PATH =
  /^(?:android\/|protocol\/remote\/v3\/|tests\/native-e2e\/harness\/|scripts\/(?:generate-android-themes|generate-native-custom-themes|native-e2e\.mjs$|ci-android-)|\.github\/workflows\/native-ci\.yml$)/u;
// Surfaces that directly own or configure the native wire/real-host foundation
// suite. On PRs, broader host/supervisor/script changes defer the 7+ minute
// foundation run to the post-merge master run.
const NATIVE_FOUNDATION_DIRECT_PATH =
  /^(?:tests\/native-e2e\/|scripts\/native-(?:foundation|e2e)|protocol\/remote\/v3\/|\.github\/workflows\/native-ci\.yml$)/u;
// Renderer, shared UI, build/style config, and browser-test workflow surfaces
// that can affect Chromium layout tests on preflight PRs.
const BROWSER_LAYOUT_PATH =
  /^(?:src\/(?:renderer|shared)\/|index\.html$|vite\.config\.ts$|postcss\.config\.mjs$|lingui\.config\.ts$|vitest\.browser\.config\.ts$|package\.json$|bun\.lock$|\.github\/workflows\/(?:ci|browser-layout)\.yml$)/u;
const NATIVE_IOS_SHARED_PATH =
  /^(?:protocol\/remote\/v3\/|public\/notification\.mp3$|scripts\/generate-native-custom-themes|\.github\/workflows\/native-ci\.yml$)/u;

const BLOOD_PACKAGING_PATHS = [
  /^blood\/(?:scripts\/desktop\.py|tests\/test_desktop_helpers\.py|packages\/shell_desktop\/registry\.blood)$/u,
  /^native\/hostd\/src\/remote_settings_defaults\.json$/u,
  /^blood-helpers\//u,
  /^(?:native\/computer-use-helper\/|scripts\/prepare-computer-use-helper\.mjs$|src\/shared\/contracts\/computerUse\.ts$)/u,
  /^build\/(?:blood-helpers\.cjs|blood-frontend\.cjs|after-pack\.cjs)$/u,
  /^scripts\/(?:build-blood-helpers|prepare-blood-helpers|prepare-blood-frontend|install-blood-helpers|sign-mac-execd|mac-notarization-dependency)\./u,
  /^scripts\/(?:build-desktop-artifact|assemble-server-tarball|verify-server-tarball-contents|lib\/native-helper-prepare)\.mjs$/u,
  /^scripts\/prepare-(?:hostd|execd|relay|mcp-relay|git-helper|usage-scanner|credstore|hook|chrome-native-host|cli)\.mjs$/u,
  /^native\/(?:crates\/poracode-hello\/|hostd\/src\/helper_backend\.rs$)/u,
  /^src\/shared\/contracts\/(?:execd(?:Artifact)?|ptyJobOwner|serverServiceLauncher)\.ts$/u,
  /^src\/shared\/(?:runtimeResourceInventory|windowsGuiExecutable|ptyJobOwnerArtifact|serverServiceLauncherArtifact)\.ts$/u,
  /^native\/(?:wslfs|wslexec)\/src\/protocol\.rs$/u,
  // The Blood job compares both CLIs, so a change of the Rust one needs it as well.
  /^native\/poracode-cli\//u,
  // The Blood job compares both storage writers, so a change of the Rust one needs it as well.
  /^(?:native\/hostdb-writer\/|scripts\/prepare-hostdb-writer\.mjs$)/u,
  // Its generated tables and C libraries come from the locked crates and the Rust toolchain.
  /^native\/(?:Cargo\.(?:lock|toml)|rust-toolchain\.toml)$/u,
  /^\.github\/workflows\/(?:ci|_blood-helpers|_build|_server-artifact|release|release-nightly)\.yml$/u,
];

export function affectsBloodHelpers(paths) {
  return paths.some((path) => BLOOD_PACKAGING_PATHS.some((pattern) => pattern.test(path)));
}

function isDocumentation(path) {
  return DOCUMENTATION_PATH.test(path);
}

function classifyKnownChanges(changed) {
  // Integration runs and PRs with an unknown diff cover the complete Linux suite.
  const core = changed.some((path) => !isDocumentation(path));
  const rustWorkspace = changed.some((path) => RUST_SHARED_BUILD_PATH.test(path));
  const rustHelper = rustWorkspace || changed.some((path) => RUST_HELPER_PATH.test(path));
  const helperRuntime = changed.some(
    (path) => path === "native/hostd/src/native_supervisor/wsl.rs" || JS_TOOLCHAIN_PATH.test(path),
  );
  const mcpRelay =
    rustWorkspace || helperRuntime || changed.some((path) => MCP_RELAY_PATH.test(path));
  const gitHelper =
    rustWorkspace || helperRuntime || changed.some((path) => GIT_HELPER_PATH.test(path));
  const hostServices =
    rustWorkspace ||
    helperRuntime ||
    changed.some(
      (path) =>
        HOST_SERVICES_PATH.test(path) ||
        path === "native/quality/src/bin/macos-counters.rs" ||
        path === "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json" ||
        path === "protocol/remote/v3/generated/ir.json" ||
        /^src\/shared\/(?:sshRemoteShell\.ts|sshRemoteScripts\.ts|remote\/protocol\/core\.ts)$/u.test(
          path,
        ),
    );
  const nativeContract = changed.some(
    (path) =>
      !SHARED_RENDERER_ONLY_PATH.has(path) &&
      (NATIVE_CONTRACT_PATH.test(path) || JS_TOOLCHAIN_PATH.test(path)),
  );
  const nativeShared = changed.some(
    (path) =>
      !isDocumentation(path) &&
      !ANDROID_PATH.test(path) &&
      !IOS_PATH.test(path) &&
      !SHARED_RENDERER_ONLY_PATH.has(path) &&
      // Native real-host suites exercise this renderer event collector.
      (!NATIVE_IRRELEVANT_PATH.test(path) ||
        path === "src/renderer/state/remote/runtimeRequests.ts"),
  );
  const nativeAndroid = changed.some(
    (path) => ANDROID_PATH.test(path) || NATIVE_ANDROID_SHARED_PATH.test(path),
  );
  const nativeIos = changed.some(
    (path) => IOS_PATH.test(path) || NATIVE_IOS_SHARED_PATH.test(path),
  );

  return {
    core,
    tui: core,
    testPerf: core,
    testProjects: "all",
    rustHelper,
    mcpRelay,
    gitHelper,
    hostServices,
    nativeContract,
    nativeAndroid,
    nativeIos,
    nativeShared,
  };
}

function changedPaths(paths, preflight = false) {
  const changed = [...new Set(paths.map((path) => path.trim()).filter(Boolean))];
  if (!changed.length || changed.some((path) => !KNOWN_PATH.test(path))) return null;
  // A classifier edit could hide a lane, so the master run covers everything.
  // The PR keeps the fast tier, which runs the classifier's own tests.
  if (!preflight && changed.some((path) => CLASSIFIER_PATH.test(path))) return null;
  return changed;
}

export function classifyChanges(paths) {
  const changed = changedPaths(paths);
  return changed ? classifyKnownChanges(changed) : fullScope();
}

export function fullScope() {
  return {
    core: true,
    tui: true,
    testPerf: true,
    testProjects: "all",
    rustHelper: true,
    mcpRelay: true,
    gitHelper: true,
    hostServices: true,
    nativeContract: true,
    nativeAndroid: true,
    nativeIos: true,
    nativeShared: true,
  };
}

function writeOutputs(scope) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error("GITHUB_OUTPUT is required");
  appendFileSync(
    output,
    [
      `core=${scope.core}`,
      `web_build=${scope.core && !scope.preflight}`,
      `browser_layout=${scope.browserLayout}`,
      `website=${scope.website}`,
      `preflight=${scope.preflight}`,
      `tui=${scope.tui}`,
      `test_perf=${scope.testPerf}`,
      `test_projects=${scope.testProjects}`,
      `blood_helpers=${scope.bloodHelpers ?? false}`,
      `rust_helper=${scope.rustHelper}`,
      `mcp_relay=${scope.mcpRelay}`,
      `git_helper=${scope.gitHelper}`,
      `host_services=${scope.hostServices}`,
      `rust_quality=${scope.rustQuality}`,
      `rust_helper_runners=${JSON.stringify(scope.rustHelperRunners)}`,
      `mcp_relay_runners=${JSON.stringify(scope.mcpRelayRunners)}`,
      `git_helper_runners=${JSON.stringify(scope.gitHelperRunners)}`,
      `host_services_runners=${JSON.stringify(scope.hostServicesRunners)}`,
      `native_contract=${scope.nativeContract}`,
      `native_android=${scope.nativeAndroid}`,
      `native_android_runtime=${scope.nativeAndroidRuntime}`,
      `native_ios=${scope.nativeIos}`,
      `native_ios_compile=${scope.nativeIosCompile}`,
      `native_ios_app_tests=${scope.nativeIosAppTests}`,
      `native_shared=${scope.nativeShared}`,
      `native_full=${scope.nativeFull}`,
      `native_ios_ui=${scope.nativeIosUi}`,
      `native_server_install=${scope.nativeServerInstall}`,
      "",
    ].join("\n"),
  );
}

function draftScope() {
  return {
    core: false,
    browserLayout: false,
    website: false,
    preflight: true,
    tui: false,
    testPerf: false,
    testProjects: "all",
    rustHelper: false,
    mcpRelay: false,
    gitHelper: false,
    hostServices: false,
    rustQuality: false,
    rustHelperRunners: ["ubuntu-latest"],
    mcpRelayRunners: ["ubuntu-latest"],
    gitHelperRunners: ["ubuntu-latest"],
    hostServicesRunners: ["ubuntu-latest"],
    nativeContract: false,
    nativeAndroid: false,
    nativeAndroidRuntime: false,
    nativeIos: false,
    nativeIosCompile: false,
    nativeIosAppTests: false,
    nativeShared: false,
    nativeFull: false,
    nativeIosUi: false,
    nativeServerInstall: false,
  };
}

function readEventPaths(base) {
  const head = process.env.CI_HEAD_SHA;
  if (![base, head].every((sha) => /^[0-9a-f]{40}$/u.test(sha ?? "") && sha !== "0".repeat(40))) {
    console.warn("::warning::Using the full change scope because the commit range is unavailable.");
    return null;
  }

  // The checkout is shallow: fetch just the two commits' trees. Renames are
  // listed as a delete plus an add, so the diff never needs file contents.
  spawnSync(
    "git",
    ["fetch", "--no-tags", "--depth=1", "--filter=blob:none", "origin", base, head],
    { encoding: "utf8", stdio: ["ignore", "ignore", "inherit"] },
  );
  const diff = spawnSync(
    "git",
    ["diff", "--name-only", "--no-renames", "--diff-filter=ACDMRTUXB", "-z", base, head, "--"],
    { encoding: "utf8" },
  );
  if (diff.status !== 0) {
    console.warn("::warning::Using the full change scope because git diff failed.");
    if (diff.stderr) process.stderr.write(diff.stderr);
    return null;
  }

  return diff.stdout.split("\0").filter(Boolean);
}

function helperRunners(changed, crateDirectories, preflight = false) {
  // PR preflight runs fast Linux-only Rust verification. Windows and macOS Rust
  // matrices run on the master push after merge (and in merge_group runs).
  if (preflight) return ["ubuntu-latest"];
  const crates = Array.isArray(crateDirectories) ? crateDirectories : [crateDirectories];
  // The host integration tests use the Linux-built binary. Rust source and CI changes
  // also need the native compiler and crate tests on Windows and macOS.
  return !changed ||
    changed.includes(".github/workflows/ci.yml") ||
    (crates.includes("hostd") &&
      changed.some((path) => path.startsWith("scripts/rust-idle-qualify"))) ||
    (crates.includes("locked-computer-use") &&
      changed.some((path) => /^scripts\/(?:prepare-)?locked-computer-use/u.test(path))) ||
    changed.some((path) => RUST_SHARED_BUILD_PATH.test(path)) ||
    changed.some((path) => crates.some((crate) => path.startsWith(`native/${crate}/`)))
    ? ["ubuntu-latest", "windows-latest", "macos-latest"]
    : ["ubuntu-latest"];
}

// AppTests and the Swift packages compile checked-in iOS sources, bindings and
// fixtures. Host-only changes exercise the real host in foundation instead.
// Android also drives a real terminal and Git through the emulator (push/release
// device runs only — unchanged Kotlin sources do not need static build/lint on PRs).
const ANDROID_PEER_PATH =
  /^(?:src\/(?:host\/remote|shared\/remote|supervisor\/(?:pty|git)|backend|server)\/|native\/(?:execd|git-helper)\/|bun\.lock$)/u;
// Surfaces that can break the standalone server tarball, CLI launcher, installer,
// or bundled Windows execd/service launcher — the narrower set that full
// pre-merge runs qualify.
const SERVER_PACKAGING_PATH =
  /^(?:blood-helpers\/poracode-cli\/|src\/(?:server|build)\/|src\/shared\/(?:execdArtifact|ptyJobOwnerArtifact|serverServiceLauncherArtifact|runtimeResourceInventory|contracts\/(?:execd(?:Artifact)?|serverServiceLauncher))\.ts$|native\/(?:execd|pty-job-owner|server-service-launcher)\/|native\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|\.cargo\/)|packages\/poracode-cli\/|packaging\/|resources\/|build\/|scripts\/(?:.*(?:server|standalone|install|qualif|runtime|artifact)|prepare-|lib\/|setup-bun)|\.github\/workflows\/(?:native-ci|_server-artifact)\.yml$|tsdown\.config\.ts$)/u;
// Broader host/supervisor/helper surfaces that also run full 5-target server
// artifact qualification asynchronously on master pushes and releases.
const SERVER_INSTALL_PATH =
  /^(?:blood-helpers\/poracode-cli\/|src\/(?:server|build|backend|host|supervisor|shared)\/|native\/(?!locked-computer-use\/)|packages\/|packaging\/|resources\/|build\/|scripts\/(?:.*(?:server|standalone|install|qualif|runtime|artifact)|prepare-|lib\/|setup-bun)|\.github\/workflows\/(?:native-ci|_server-artifact)\.yml$|tsdown\.config\.ts$)/u;

function affectsServerPackaging(path) {
  if (SHARED_RENDERER_ONLY_PATH.has(path)) return false;
  // The artifact itself runs CLI installation/upgrade and real Windows
  // executor tests. Ordinary unit tests never enter the shipped tarball.
  if (/^src\/.*\.test\.tsx?$/u.test(path)) {
    return path.startsWith("src/server/");
  }
  return SERVER_PACKAGING_PATH.test(path) || JS_TOOLCHAIN_PATH.test(path);
}

function affectsServerInstall(path) {
  if (SHARED_RENDERER_ONLY_PATH.has(path)) return false;
  if (/^src\/.*\.test\.tsx?$/u.test(path)) {
    return path.startsWith("src/server/");
  }
  return SERVER_INSTALL_PATH.test(path) || JS_TOOLCHAIN_PATH.test(path);
}

function nativeJobs(
  changed,
  scope,
  full,
  qualification,
  { preMerge = false, preflight = false } = {},
) {
  const serverMatcher = preMerge ? affectsServerPackaging : affectsServerInstall;
  const deferToMaster = preflight && Boolean(changed);
  return {
    nativeShared:
      scope.nativeShared &&
      (!deferToMaster || changed.some((path) => NATIVE_FOUNDATION_DIRECT_PATH.test(path))),
    nativeContract: scope.nativeContract,
    nativeAndroid:
      qualification !== "ios" &&
      scope.nativeAndroid &&
      (!deferToMaster || changed.some((path) => NATIVE_ANDROID_PREFLIGHT_PATH.test(path))),
    // macOS runners are scarce, so PRs leave every iOS check to the master run.
    nativeIos: scope.nativeIos && qualification !== "android" && !deferToMaster,
    nativeServerInstall:
      full &&
      (!qualification || qualification === "full") &&
      (!changed || changed.some(serverMatcher)),
  };
}

function runnerMatrices(changed, preflight = false) {
  return {
    rustHelperRunners: helperRunners(
      changed,
      [
        "computer-use-helper",
        "execd",
        "locked-computer-use",
        "pty-job-owner",
        "server-service-launcher",
        "wslfs",
        "wslexec",
      ],
      preflight,
    ),
    mcpRelayRunners: helperRunners(changed, "mcp-relay", preflight),
    gitHelperRunners: helperRunners(changed, "git-helper", preflight),
    hostServicesRunners: helperRunners(
      changed,
      ["hostdb-writer", "hostd", "mcp-relay", "usage-scanner"],
      preflight,
    ),
  };
}

function checkScope(changed, preflight) {
  const scope = changed ? classifyKnownChanges(changed) : fullScope();
  const website = !changed || changed.some((path) => path.startsWith("website/"));
  const quick = preflight && Boolean(changed);
  if (quick && scope.core) {
    const sources = changed.filter((path) => !isDocumentation(path));
    const renderer = sources.every((path) => path.startsWith("src/renderer/"));
    // Host/backend/supervisor, non-hostd Rust crates, workflows, and non-vite
    // scripts do not feed renderer JSDOM tests or TUI, so preflight scopes
    // Vitest shards to `node` and defers renderer/TUI checks to the master run.
    const nodeOnly = sources.every(
      (path) =>
        !JS_TOOLCHAIN_PATH.test(path) &&
        (/^(?:src\/(?:main|host|backend|server|supervisor)\/|native\/(?!hostd\/|hostdb-writer\/)|\.github\/)/u.test(
          path,
        ) ||
          (path.startsWith("scripts/") && !path.includes("vite"))),
    );
    scope.core = !sources.every((path) => /^(?:android|ios|tui|website)\//u.test(path));
    scope.tui =
      sources.some((path) => path.startsWith("tui/")) || (scope.core && !renderer && !nodeOnly);
    scope.testPerf = false;
    scope.testProjects = renderer ? "renderer" : nodeOnly ? "node" : "all";
  }
  const browserLayout = quick
    ? scope.core && changed.some((path) => BROWSER_LAYOUT_PATH.test(path))
    : scope.core;
  const rustQuality =
    !changed ||
    changed.some((path) =>
      /^(?:native\/(?:quality\/|crates\/poracode-framing\/|hostd\/src\/native_supervisor\/execd_client[./]|rust-toolchain\.toml$|Cargo\.toml$)|\.github\/workflows\/(?:ci|rust-quality)\.yml$)/u.test(
        path,
      ),
    );
  return {
    ...scope,
    browserLayout,
    website,
    preflight: quick,
    rustQuality,
    bloodHelpers: !changed || affectsBloodHelpers(changed),
  };
}

export function pullRequestScope(paths, preflight = false) {
  const changed = changedPaths(paths, preflight);
  const scope = checkScope(changed, preflight);
  return {
    ...scope,
    ...nativeJobs(changed, scope, !scope.preflight, "", {
      preMerge: true,
      preflight: scope.preflight,
    }),
    ...runnerMatrices(changed, scope.preflight),
  };
}

async function main() {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_REF: ref = "",
    CI_QUALIFICATION: qualification = "",
  } = process.env;
  if (!["", "full", "ios", "android", "mobile"].includes(qualification)) {
    throw new Error(`Unknown native qualification target: ${qualification}`);
  }
  const branchPush = event === "push" && ref.startsWith("refs/heads/");
  const masterPush = event === "push" && ref === "refs/heads/master";
  const mergeGroup = event === "merge_group";
  // Reusable workflows inherit the caller's event, including mobile release tag pushes.
  const explicitQualification =
    Boolean(qualification) || event === "workflow_dispatch" || event === "workflow_call";
  const workflow = process.env.CI_WORKFLOW;
  if (event === "pull_request" && process.env.CI_PR_DRAFT === "true") {
    if (workflow && !explicitQualification) {
      const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
      appendFileSync(process.env.GITHUB_OUTPUT, `tree=${tree}\n`);
    }
    // The native packaging guard has no release credentials or publishing.
    // Unknown files elsewhere in a draft cannot mask a Blood edit. An
    // unavailable diff itself must still run the native packaging guard.
    const paths = workflow === "ci" ? readEventPaths(process.env.CI_BASE_SHA) : [];
    const bloodHelpers = paths === null || affectsBloodHelpers(paths);
    const note = bloodHelpers
      ? "Draft PR checks include Blood packaging on all four build targets."
      : "Draft PR: heavy CI lanes are skipped until the PR is marked ready for review.";
    console.log(note);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, note + "\n");
    }
    writeOutputs({ ...draftScope(), bloodHelpers });
    return;
  }
  let base = process.env.CI_BASE_SHA;
  if (masterPush && workflow && !explicitQualification && process.env.GITHUB_TOKEN) {
    // Several merges can share one master run. Without a green run to start from,
    // the base is unknown and everything runs.
    const { lastGreenMaster } = await import("./ci-pr-evidence.mjs");
    base = await lastGreenMaster(
      {
        repository: process.env.GITHUB_REPOSITORY,
        workflow,
        runNumber: process.env.GITHUB_RUN_NUMBER,
      },
      process.env.GITHUB_TOKEN,
    );
  }
  const paths =
    !explicitQualification && (branchPush || event === "pull_request" || mergeGroup)
      ? readEventPaths(base)
      : null;
  const changed = paths && changedPaths(paths, event === "pull_request");
  // PRs always get the fast tier so merges stay quick. The master push then runs
  // the full matrix on the combined tree, and breakage there is fixed forward.
  // An unknown diff still runs everything.
  const preflight = event === "pull_request" && Boolean(changed);
  const scope = checkScope(changed, preflight);
  const nativeFull =
    explicitQualification || mergeGroup || (event === "pull_request" && !preflight) || masterPush;
  const preMerge = event === "pull_request" || mergeGroup;
  const native = nativeJobs(changed, scope, nativeFull, qualification, {
    preMerge,
    preflight: scope.preflight,
  });
  // Compute device coverage before reusing PR build results. Neither the
  // Android emulators nor the iOS simulator can be satisfied by a PR.
  // Host/peer changes (ANDROID_PEER_PATH) exercise the real host inside the
  // Android emulator on master pushes/releases without forcing static Kotlin
  // build/lint on unrelated PRs.
  const runDevices = explicitQualification || masterPush;
  const androidPeerAffected =
    qualification !== "ios" &&
    (native.nativeAndroid || Boolean(changed?.some((path) => ANDROID_PEER_PATH.test(path))));
  const nativeAndroidRuntime = runDevices && androidPeerAffected;
  const nativeIosAppTests = runDevices && native.nativeIos;
  const nativeIosCompile = !runDevices && native.nativeIos;
  const runners = runnerMatrices(changed, scope.preflight);
  if (workflow && !explicitQualification) {
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    appendFileSync(process.env.GITHUB_OUTPUT, `tree=${tree}\n`);
    if (
      changed &&
      masterPush &&
      process.env.GITHUB_TOKEN &&
      process.env.CI_HEAD_SHA === process.env.GITHUB_SHA &&
      (workflow === "native-ci"
        ? Object.values(native).some(Boolean)
        : Object.values(runners).some((systems) => systems.length > 1))
    ) {
      const { previousPrRun } = await import("./ci-pr-evidence.mjs");
      const repository = process.env.GITHUB_REPOSITORY;
      const run = await previousPrRun(
        {
          workflow,
          repository,
          before: base,
          after: process.env.CI_HEAD_SHA,
          tree,
        },
        process.env.GITHUB_TOKEN,
      );
      if (run) {
        const note = `${workflow} integration checks passed for this base and tree in https://github.com/${repository}/actions/runs/${run}`;
        console.log(note);
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, note + "\n");
        if (workflow === "native-ci") {
          // Pre-merge runs either skip server_install (for non-packaging host
          // changes) or execute only `fast` mode (3 native targets, ci-release,
          // read-only caches). Always preserve full 5-target post-merge server
          // qualification on master so full release targets stay qualified and
          // master Rust/Bun caches stay warm.
          const keepPostMergeServerInstall = native.nativeServerInstall;
          for (const key of Object.keys(native)) native[key] = false;
          if (keepPostMergeServerInstall) native.nativeServerInstall = true;
        } else {
          // The hosted PWA release still requires a fresh Linux proof on the pushed SHA.
          for (const key of Object.keys(runners)) runners[key] = ["ubuntu-latest"];
        }
      }
    }
  }
  writeOutputs({
    ...scope,
    // PWA publication consumes the core gate on this exact commit. Keep its Linux proof
    // complete while selecting native clients and cross-platform helpers from the push diff.
    ...(branchPush && {
      core: true,
      browserLayout: true,
      tui: true,
      testPerf: true,
      testProjects: "all",
    }),
    ...runners,
    ...native,
    nativeFull,
    nativeAndroidRuntime,
    nativeIosCompile,
    nativeIosAppTests,
    nativeIosUi: nativeIosAppTests && explicitQualification,
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
