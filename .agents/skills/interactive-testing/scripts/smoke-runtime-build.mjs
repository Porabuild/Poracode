import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { localCargoEnv, withHeavyGate } from "../../../../scripts/heavy-run-gate.mjs";
import { nativeArtifactCacheRoot } from "../../../../scripts/lib/native-artifact-cache.mjs";
import { scanRuntimeExternals } from "../../../../scripts/runtime-externals.mjs";
import { resolveSmokeOptimizedHelpers } from "./smoke-runner-cli.mjs";
import { copyTree, linkBuildDependencies, phaseTimer } from "./smoke-runtime-files.mjs";

const SMOKE_BUILD_DIRECTORY = join("target", "smoke");

// Every Rust helper and generated resource a managed session needs. The
// prepare scripts stage into the session runtime, so a fresh worktree never
// launches with a checkout-only or missing helper.
const HELPER_SCRIPTS = [
  ["prepare-git-helper.mjs", "--host-only"],
  ["prepare-hook.mjs", "--host-only", "--dev"],
  ["prepare-usage-scanner.mjs", "--host-only", "--dev"],
  ["prepare-mcp-relay.mjs", "--host-only"],
  ["prepare-chrome-native-host.mjs", "--host-only", "--dev"],
  ["prepare-credstore.mjs", "--host-only"],
  ["prepare-hostdb-writer.mjs", "--host-only"],
  ["prepare-hostd.mjs", "--host-only"],
];

/** The runtime declaration in each bundle records these, so they come first. */
const DECLARED_LAUNCHER_SCRIPTS = [
  ...(process.platform === "win32"
    ? [
        ["prepare-pty-job-owner.mjs", "--host-only"],
        ["prepare-service-launcher.mjs", "--shared"],
      ]
    : []),
  ["prepare-execd.mjs", "--if-supported", "--host-only"],
];

/** These copy files that bundling produced. */
const BUNDLED_RESOURCE_SCRIPTS = [["prepare-wsl-helpers.mjs"], ["prepare-agent-plugins.mjs"]];

export function rendererViteBuildOptions({ appRoot, rendererProd }) {
  return {
    root: appRoot,
    configFile: join(appRoot, "vite.config.ts"),
    mode: rendererProd ? "production" : "development",
    logLevel: "warn",
    // The deterministic CDP test bridge belongs to the development snapshot.
    // A production renderer build is the artifact a performance run ships.
    define: {
      "import.meta.env.DEV": rendererProd ? "false" : "true",
      "import.meta.env.PROD": rendererProd ? "true" : "false",
    },
    build: {
      outDir: join(appRoot, "dist", "renderer"),
      minify: rendererProd,
    },
  };
}

export async function buildSmokeRuntime({
  repoRoot,
  appRoot,
  rendererViteHMR,
  rendererProd = false,
  optimizedHelpers = resolveSmokeOptimizedHelpers({
    envValue: process.env.PORACODE_SMOKE_OPTIMIZED_HELPERS,
  }),
  phases = phaseTimer(),
}) {
  if (rendererViteHMR && rendererProd)
    throw new Error("A Vite HMR session cannot also build a production renderer");
  await linkBuildDependencies(repoRoot, appRoot);
  process.chdir(appRoot); // This helper runs in its own managed build process.
  const helperEnv = smokeHelperEnv(repoRoot, { optimizedHelpers });
  await phases.run("launchers", () =>
    runResourceScripts(appRoot, DECLARED_LAUNCHER_SCRIPTS, helperEnv),
  );
  const helpers = phases.run("native helpers", () =>
    prepareNativeHelpers(repoRoot, appRoot, helperEnv, { optimizedHelpers }),
  );
  const bundling = bundleSmokeRuntime({ repoRoot, appRoot, rendererViteHMR, rendererProd, phases });
  // Both must settle before a failure is reported: ending this process while a
  // helper still compiles would leave Cargo writing into the session.
  bundling.catch((error) =>
    console.error(`Bundling failed, waiting for helper builds to stop: ${error.message}`),
  );
  const [bundled, prepared] = await Promise.allSettled([bundling, helpers]);
  for (const step of [bundled, prepared]) if (step.status === "rejected") throw step.reason;
  await runResourceScripts(appRoot, BUNDLED_RESOURCE_SCRIPTS, helperEnv);
  return { dependencies: await smokeRuntimeDependencyRoots(appRoot) };
}

/**
 * Bundling is short but uses every core, so it takes turns with other quick
 * checks. Rust builds queue separately, and only when nothing can be reused.
 */
async function bundleSmokeRuntime({ repoRoot, appRoot, rendererViteHMR, rendererProd, phases }) {
  const require = createRequire(join(repoRoot, "package.json"));
  const { build } = await import(pathToFileURL(require.resolve("tsdown")).href);
  await withHeavyGate(
    async () => {
      const { bundles } = await phases.run("main bundle", () =>
        build({
          cwd: appRoot,
          config: join(appRoot, "tsdown.config.ts"),
          outDir: join(appRoot, "dist", "main"),
          watch: false,
          logLevel: "warn",
        }),
      );
      for (const bundle of bundles) await bundle[Symbol.asyncDispose]();
      if (rendererViteHMR) return;
      const { build: buildRenderer } = await import(pathToFileURL(require.resolve("vite")).href);
      await phases.run("renderer bundle", () =>
        buildRenderer(rendererViteBuildOptions({ appRoot, rendererProd })),
      );
    },
    { command: "prepare-smoke-runtime.mjs (bundle)", cwd: repoRoot, lane: "fast" },
  );
}

/**
 * Packages the compiled main process loads at run time, found the same way
 * packaging finds them. Renderer packages are already inside its bundle, so
 * copying every declared dependency would add tens of thousands of unused files.
 */
export async function smokeRuntimeDependencyRoots(appRoot) {
  const mainBundleDir = join(appRoot, "dist", "main");
  const dependencies = new Set(["electron", ...scanRuntimeExternals(appRoot)]);
  for (const name of await readdir(mainBundleDir)) {
    if (!name.endsWith(".ssh-runtime-manifest.json")) continue;
    const manifest = JSON.parse(await readFile(join(mainBundleDir, name), "utf8"));
    for (const dependency of manifest.dependencies) dependencies.add(dependency);
  }
  return [...dependencies];
}

/**
 * Resolves a persistent Cargo target directory outside `appRoot` so managed
 * smoke builds reuse warm artifacts across sessions. It belongs to one checkout:
 * another worktree's build could replace a helper before it is staged.
 */
export function resolveSmokeCargoTargetDir(repoRoot, env = process.env) {
  const explicit = env.CARGO_TARGET_DIR?.trim();
  return explicit ? resolve(explicit) : smokeCargoBuildDir(repoRoot);
}

/**
 * The snapshot keeps source mtimes, so its intermediates stay apart from other
 * worktrees and from this checkout's own builds, where an edit made after the
 * snapshot would look already compiled.
 */
function smokeCargoBuildDir(repoRoot) {
  return join(repoRoot, "native", SMOKE_BUILD_DIRECTORY);
}

function smokeHelperEnv(repoRoot, { optimizedHelpers }) {
  const cache = nativeArtifactCacheRoot(repoRoot);
  return {
    ...localCargoEnv(process.env),
    CARGO_TARGET_DIR: resolveSmokeCargoTargetDir(repoRoot, process.env),
    CARGO_BUILD_BUILD_DIR: smokeCargoBuildDir(repoRoot),
    PORACODE_NATIVE_CARGO_PROFILE:
      process.env.PORACODE_NATIVE_CARGO_PROFILE || (optimizedHelpers ? "release" : "ci-release"),
    PORACODE_NATIVE_SKIP_CLEAN: process.env.PORACODE_NATIVE_SKIP_CLEAN || "1",
    // The snapshot is not a Git checkout, so it cannot find either by itself.
    PORACODE_NATIVE_SEED_ROOT: join(repoRoot, "native"),
    ...(cache ? { PORACODE_NATIVE_ARTIFACT_CACHE: cache } : {}),
  };
}

async function prepareNativeHelpers(repoRoot, appRoot, helperEnv, { optimizedHelpers }) {
  // Refresh generated resources against this source/build snapshot, never the checkout.
  // Device Hub has no native prepare script; its packaged resources are copied.
  try {
    await copyTree(
      join(repoRoot, "resources", "device-hub"),
      join(appRoot, "resources", "device-hub"),
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(join(appRoot, "resources"), { recursive: true });
  await runResourceScripts(
    appRoot,
    [
      ...HELPER_SCRIPTS,
      ["prepare-computer-use-helper.mjs", "--host-only", ...(optimizedHelpers ? [] : ["--dev"])],
    ],
    helperEnv,
  );
  if (optimizedHelpers) {
    // A managed Electron shell is a dev shell (VITE_DEV_SERVER_URL is set), so
    // it resolves the -dev resource directory even for a performance run.
    await copyTree(
      join(appRoot, "resources", "computer-use-helper"),
      join(appRoot, "resources", "computer-use-helper-dev"),
    );
  }
}

async function runResourceScripts(appRoot, scripts, env = process.env) {
  for (const [script, ...args] of scripts) {
    // Inherited output shows a queued or compiling helper while it waits.
    const child = spawn(process.execPath, [join(appRoot, "scripts", script), ...args], {
      cwd: appRoot,
      env,
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    });
    const [code, signal] = await once(child, "close");
    if (code !== 0) throw new Error(`${script} failed (${signal ?? `exit code ${code}`})`);
  }
}
