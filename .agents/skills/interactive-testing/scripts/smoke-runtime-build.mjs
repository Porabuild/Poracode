import { execFile, execFileSync } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { isBuiltin, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { localCargoEnv } from "../../../../scripts/heavy-run-gate.mjs";
import { resolveSmokeOptimizedHelpers } from "./smoke-runner-cli.mjs";
import { copyTree, linkBuildDependencies } from "./smoke-runtime-files.mjs";

const execute = promisify(execFile);

// Every Rust helper and generated resource a managed session needs. The
// prepare scripts stage into the session runtime, so a fresh worktree never
// launches with a checkout-only or missing helper.
const REQUIRED_HELPER_SCRIPTS = [
  ["prepare-wsl-helpers.mjs"],
  ["prepare-git-helper.mjs", "--host-only"],
  ["prepare-hook.mjs", "--host-only", "--dev"],
  ["prepare-usage-scanner.mjs", "--host-only", "--dev"],
  ["prepare-mcp-relay.mjs", "--host-only"],
  ["prepare-chrome-native-host.mjs", "--host-only", "--dev"],
  ["prepare-execd.mjs", "--if-supported", "--host-only"],
  ["prepare-credstore.mjs", "--host-only"],
  ["prepare-hostdb-writer.mjs", "--host-only"],
  ["prepare-hostd.mjs", "--host-only"],
  ["prepare-agent-plugins.mjs"],
];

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
}) {
  if (rendererViteHMR && rendererProd)
    throw new Error("A Vite HMR session cannot also build a production renderer");
  await linkBuildDependencies(repoRoot, appRoot);
  const require = createRequire(join(repoRoot, "package.json"));
  const { build } = await import(pathToFileURL(require.resolve("tsdown")).href);
  const mainBundleDir = join(appRoot, "dist", "main");
  process.chdir(appRoot); // This helper runs in its own managed build process.
  if (process.platform === "win32")
    await runResourceScripts(
      appRoot,
      [["prepare-pty-job-owner.mjs", "--host-only"], ["prepare-service-launcher.mjs"]],
      localCargoEnv(process.env),
    );
  const { bundles } = await build({
    cwd: appRoot,
    config: join(appRoot, "tsdown.config.ts"),
    outDir: mainBundleDir,
    watch: false,
    logLevel: "warn",
  });
  const packageManifest = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8"));
  const dependencies = new Set([
    "electron",
    ...smokeRuntimeDependencyRoots(packageManifest, bundles),
  ]);
  for (const bundle of bundles) await bundle[Symbol.asyncDispose]();
  for (const name of await readdir(mainBundleDir)) {
    if (!name.endsWith(".ssh-runtime-manifest.json")) continue;
    const manifest = JSON.parse(await readFile(join(mainBundleDir, name), "utf8"));
    for (const dependency of manifest.dependencies) dependencies.add(dependency);
  }
  if (!rendererViteHMR) {
    const { build: buildRenderer } = await import(pathToFileURL(require.resolve("vite")).href);
    await buildRenderer(rendererViteBuildOptions({ appRoot, rendererProd }));
  }
  await prepareResources(repoRoot, appRoot, { optimizedHelpers });
  return { dependencies: [...dependencies] };
}

export function smokeRuntimeDependencyRoots(packageManifest, bundles) {
  // createRequire-based lazy paths (diagnostics, updater and future adapters)
  // need the declared production closure even when bundle metadata cannot see them.
  const dependencies = new Set(Object.keys(packageManifest.dependencies ?? {}));
  const files = new Set(bundles.flatMap((bundle) => bundle.chunks.map((chunk) => chunk.fileName)));
  for (const bundle of bundles) {
    for (const chunk of bundle.chunks) {
      if (chunk.type !== "chunk") continue;
      for (const specifier of [...chunk.imports, ...chunk.dynamicImports]) {
        if (files.has(specifier)) continue;
        const name = packageName(specifier);
        if (name) dependencies.add(name);
      }
    }
  }
  return [...dependencies];
}

/**
 * Resolves a persistent Cargo target directory outside `appRoot` so managed
 * smoke builds reuse warm dependency artifacts across sessions instead of
 * cold-compiling every Rust helper into a throwaway directory and deleting it.
 */
export function resolveSmokeCargoTargetDir(repoRoot, env = process.env) {
  const explicit = env.CARGO_TARGET_DIR?.trim();
  if (explicit) return resolve(explicit);
  try {
    const common = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    ).trim();
    if (common) return join(common, "poracode-smoke-cargo-target");
  } catch {
    // Non-git fixture or detached temp checkout: keep cache outside appRoot.
  }
  return join(tmpdir(), "poracode-smoke-cargo-target");
}

async function prepareResources(repoRoot, appRoot, { optimizedHelpers }) {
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
  const cargoTargetDir = resolveSmokeCargoTargetDir(repoRoot, process.env);
  // The snapshot copied every source file freshly into appRoot with current
  // mtimes, so Cargo rebuilds changed workspace crates accurately without
  // cleaning shared workspace outputs between the 12 helper scripts.
  const helperEnv = {
    ...localCargoEnv(process.env),
    CARGO_TARGET_DIR: cargoTargetDir,
    PORACODE_NATIVE_CARGO_PROFILE:
      process.env.PORACODE_NATIVE_CARGO_PROFILE || (optimizedHelpers ? "release" : "ci-release"),
    PORACODE_NATIVE_SKIP_CLEAN: process.env.PORACODE_NATIVE_SKIP_CLEAN || "1",
  };
  await runResourceScripts(
    appRoot,
    [
      ...REQUIRED_HELPER_SCRIPTS,
      optimizedHelpers
        ? ["prepare-computer-use-helper.mjs", "--host-only", "--force"]
        : ["prepare-computer-use-helper.mjs", "--host-only", "--dev", "--force"],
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
    const result = await execute(process.execPath, [join(appRoot, "scripts", script), ...args], {
      cwd: appRoot,
      env,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
}

function packageName(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("/") || isBuiltin(specifier)) return null;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}
