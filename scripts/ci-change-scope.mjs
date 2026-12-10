import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DOCUMENTATION_PATH = /^(?:docs\/|[^/]+\.md$|\.github\/.+\.md$|\.agents\/.+\.md$)/u;
const ANDROID_PATH = /^android\//u;
const IOS_PATH = /^ios\//u;
const KNOWN_PATH =
  /^(?:docs\/|[^/]+\.md$|\.(?:agents|claude|github|husky)\/|\.(?:editorconfig|env\.example|envrc|gitattributes|gitignore|nvmrc|oxfmtrc\.json|oxlintrc(?:\.type-aware)?\.json|vercelignore)$|(?:android|branding|build|chrome-extension|ios|native|packages|packaging|patches|protocol|public|resources|scripts|src|tests|tui|website)\/|(?:LICENSE|bun\.lock|bunfig\.toml|index\.html|lingui\.config\.ts|lint-staged\.config\.js|package\.json|poracode-initial\.png|postcss\.config\.mjs|skills-lock\.json|tsconfig\.json|tsdown\.config\.ts|turbo\.json|vercel\.json|vite\.config\.ts|vitest(?:\.(?:browser|integration|perf))?\.config\.ts)$)/u;

const JS_TOOLCHAIN_PATH =
  /^(?:package\.json|bun\.lock|bunfig\.toml|patches\/|vitest\.config\.ts|scripts\/renderer-fast-test-files\.(?:mjs|d\.mts)$|\.github\/actions\/setup-bun\/)/u;
const RUST_SHARED_BUILD_PATH =
  /^(?:native\/(?:[^/]+$|\.cargo\/|crates\/|[^/]+\/(?:Cargo\.toml$|\.cargo\/))|scripts\/lib\/native-helper-prepare\.mjs$)/u;
const RUST_HELPER_PATH =
  /^(?:native\/(?:computer-use-helper|execd|locked-computer-use|pty-job-owner|server-service-launcher)\/|scripts\/(?:prepare-computer-use-helper|prepare-execd|prepare-locked-computer-use|locked-computer-use-installer)|src\/build\/nativeLauncherIdentity\.ts$|src\/shared\/(?:contracts\/execd(?:Artifact)?|execdArtifact)\.ts$|\.github\/workflows\/ci\.yml$)/u;
const MCP_RELAY_PATH =
  /^(?:native\/mcp-relay\/|src\/supervisor\/mcp\/|src\/shared\/(?:contracts\/mcpApps|mcpAppResources)\.ts$|scripts\/prepare-mcp-relay|\.github\/workflows\/ci\.yml$)/u;
const GIT_HELPER_PATH =
  /^(?:native\/git-helper\/|src\/supervisor\/git(?:\/|\.)|src\/supervisor\/(?:fileIndex|ProjectSearchIndex|projectTree|projectPaths|projectWatcher(?:Client|Filters|Worker)?)\.|src\/host\/remote\/server\/projectWatchLeases(?:\.http)?\.|src\/shared\/(?:searchMatching|reviewDiff)\.|scripts\/(?:prepare-git-helper|lib\/native-helper-prepare\.mjs$)|\.github\/workflows\/ci\.yml$)/u;
const HOST_SERVICES_PATH =
  /^(?:native\/(?:hostdb-writer|hostd)\/|src\/host\/db\/|src\/backend\/quiesce\/|packages\/agents-usage\/src\/(?:historicalPricing|openRouterPricing)\.|scripts\/(?:prepare-(?:hostdb-writer|hostd)|generate-hostdb-usage-pricing)|\.github\/workflows\/ci\.yml$)/u;
const TUI_PATH =
  /^(?:tui\/|src\/shared\/|src\/build\/|src\/renderer\/state\/slices\/runtimeChatItem\.ts$|scripts\/build-tui|\.github\/workflows\/ci\.yml$)/u;
const PERF_PATH =
  /^(?:src\/supervisor\/|src\/renderer\/state\/remote\/|src\/shared\/remote\/|vite\.config\.ts$|vitest\.perf\.config\.ts$|scripts\/(?:dev-|vite-)|\.github\/workflows\/ci\.yml$)/u;
const RENDERER_ONLY_TEST_PATH =
  /^(?:src\/renderer\/|public\/|index\.html$|postcss\.config\.mjs$|lingui\.config\.ts$|vite\.config\.ts$|vitest\.browser\.config\.ts$|branding\/|chrome-extension\/)/u;
const NODE_ONLY_TEST_PATH =
  /^(?:src\/(?:supervisor|host|server|backend|main)\/|packages\/|protocol\/|scripts\/|native\/|resources\/|tests\/|tui\/|tsdown\.config\.ts$)/u;
const NATIVE_CONTRACT_PATH =
  /^(?:protocol\/remote\/v3\/|src\/shared\/|tests\/native-e2e\/(?:harness\/operation-map\.json|operationMap\.test\.ts)$|android\/gradle|scripts\/remote-v3-|\.github\/workflows\/native-ci\.yml$)/u;
const NATIVE_IRRELEVANT_PATH =
  /^(?:branding\/|chrome-extension\/|src\/renderer\/|src\/main\/|website\/|tui\/|native\/locked-computer-use\/|public\/|index\.html$|vite\.config\.ts$|postcss\.config\.mjs$|lingui\.config\.ts$|vercel\.json$|\.vercelignore$|vitest\.browser\.config\.ts$)/u;
const NATIVE_ANDROID_SHARED_PATH =
  /^(?:protocol\/remote\/v3\/|package\.json$|tests\/native-e2e\/harness\/|scripts\/(?:generate-android-themes|generate-native-custom-themes|native-e2e\.mjs$|ci-android-)|\.github\/workflows\/native-ci\.yml$)/u;
const NATIVE_IOS_SHARED_PATH =
  /^(?:protocol\/remote\/v3\/|public\/notification\.mp3$|scripts\/generate-native-custom-themes|\.github\/workflows\/native-ci\.yml$)/u;

function isDocumentation(path) {
  return DOCUMENTATION_PATH.test(path);
}

function classifyTestProjects(corePaths) {
  if (corePaths.length === 0 || corePaths.some((path) => JS_TOOLCHAIN_PATH.test(path)))
    return "all";
  if (corePaths.every((path) => RENDERER_ONLY_TEST_PATH.test(path))) return "renderer";
  if (corePaths.every((path) => NODE_ONLY_TEST_PATH.test(path))) return "node";
  return "all";
}

function classifyKnownChanges(changed) {
  const corePaths = changed.filter(
    (path) => !isDocumentation(path) && !ANDROID_PATH.test(path) && !IOS_PATH.test(path),
  );
  const core = corePaths.length > 0;
  const tui = changed.some((path) => TUI_PATH.test(path) || JS_TOOLCHAIN_PATH.test(path));
  const testPerf = changed.some((path) => PERF_PATH.test(path) || JS_TOOLCHAIN_PATH.test(path));
  const testProjects = classifyTestProjects(corePaths);
  const rustWorkspace = changed.some((path) => RUST_SHARED_BUILD_PATH.test(path));
  const rustHelper = rustWorkspace || changed.some((path) => RUST_HELPER_PATH.test(path));
  const helperRuntime = changed.some(
    (path) => path === "src/supervisor/wsl/wslDeploy.ts" || JS_TOOLCHAIN_PATH.test(path),
  );
  const mcpRelay =
    rustWorkspace || helperRuntime || changed.some((path) => MCP_RELAY_PATH.test(path));
  const gitHelper =
    rustWorkspace || helperRuntime || changed.some((path) => GIT_HELPER_PATH.test(path));
  const hostServices =
    rustWorkspace || helperRuntime || changed.some((path) => HOST_SERVICES_PATH.test(path));
  const nativeContract = changed.some(
    (path) => NATIVE_CONTRACT_PATH.test(path) || JS_TOOLCHAIN_PATH.test(path),
  );
  const nativeShared = changed.some(
    (path) =>
      !isDocumentation(path) &&
      !ANDROID_PATH.test(path) &&
      !IOS_PATH.test(path) &&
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
    tui,
    testPerf,
    testProjects,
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

function changedPaths(paths) {
  const changed = [...new Set(paths.map((path) => path.trim()).filter(Boolean))];
  if (
    !changed.length ||
    changed.some((path) => path === "scripts/ci-change-scope.mjs" || !KNOWN_PATH.test(path))
  ) {
    return null;
  }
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
      `tui=${scope.tui}`,
      `test_perf=${scope.testPerf}`,
      `test_projects=${scope.testProjects}`,
      `rust_helper=${scope.rustHelper}`,
      `mcp_relay=${scope.mcpRelay}`,
      `git_helper=${scope.gitHelper}`,
      `host_services=${scope.hostServices}`,
      `mcp_relay_runners=${JSON.stringify(scope.mcpRelayRunners)}`,
      `git_helper_runners=${JSON.stringify(scope.gitHelperRunners)}`,
      `host_services_runners=${JSON.stringify(scope.hostServicesRunners)}`,
      `native_contract=${scope.nativeContract}`,
      `native_android=${scope.nativeAndroid}`,
      `native_ios=${scope.nativeIos}`,
      `native_shared=${scope.nativeShared}`,
      `native_full=${scope.nativeFull}`,
      `native_ios_ui=${scope.nativeIosUi}`,
      `native_server_install=${scope.nativeServerInstall}`,
      "",
    ].join("\n"),
  );
}

function readEventPaths() {
  const base = process.env.CI_BASE_SHA;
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

  return changedPaths(diff.stdout.split("\0"));
}

function helperRunners(changed, crateDirectories) {
  const crates = Array.isArray(crateDirectories) ? crateDirectories : [crateDirectories];
  // The host integration tests use the Linux-built binary. Rust source and CI changes
  // also need the native compiler and crate tests on Windows and macOS.
  return !changed ||
    changed.includes(".github/workflows/ci.yml") ||
    changed.some((path) => RUST_SHARED_BUILD_PATH.test(path)) ||
    changed.some((path) => crates.some((crate) => path.startsWith(`native/${crate}/`)))
    ? ["ubuntu-latest", "windows-latest", "macos-latest"]
    : ["ubuntu-latest"];
}

function main() {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_REF: ref = "",
    CI_QUALIFICATION: qualification = "",
  } = process.env;
  if (!["", "full", "ios", "android", "mobile"].includes(qualification)) {
    throw new Error(`Unknown native qualification target: ${qualification}`);
  }
  const branchPush = event === "push" && ref.startsWith("refs/heads/");
  // Reusable workflows inherit the caller's event, including mobile release tag pushes.
  const explicitQualification =
    Boolean(qualification) || event === "workflow_dispatch" || event === "workflow_call";
  const changed =
    !explicitQualification && (branchPush || event === "pull_request") ? readEventPaths() : null;
  const scope = changed ? classifyKnownChanges(changed) : fullScope();
  // Shared host changes exercise both mobile clients, so they fold into the
  // platform lanes ahead of the release target filter: an ios or android
  // qualification must still skip the other platform even though shared is set.
  const nativeAndroid = (scope.nativeAndroid || scope.nativeShared) && qualification !== "ios";
  const ios = (scope.nativeIos || scope.nativeShared) && qualification !== "android";
  const nativeFull = explicitQualification || (branchPush && ref === "refs/heads/master");
  writeOutputs({
    ...scope,
    // PWA publication consumes the core gate on this exact commit. Keep its Linux proof
    // complete while selecting native clients and cross-platform helpers from the push diff.
    ...(branchPush && { core: true, tui: true, testPerf: true, testProjects: "all" }),
    mcpRelayRunners: helperRunners(changed, "mcp-relay"),
    gitHelperRunners: helperRunners(changed, "git-helper"),
    hostServicesRunners: helperRunners(changed, ["hostdb-writer", "hostd"]),
    nativeAndroid,
    nativeIos: ios,
    nativeFull,
    nativeIosUi: ios && explicitQualification,
    // Mobile releases exercise the host through the foundation and device suites.
    // The independently shipped server archives have their own release qualification.
    nativeServerInstall:
      scope.nativeShared && nativeFull && (!qualification || qualification === "full"),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
