import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { resolveSmokeRendererMode, SMOKE_RENDERER_MODES } from "./smoke-runner-cli.mjs";
import {
  assertWithin,
  copyFileKeepingTime,
  copyRuntimeDependencies,
  hashTree,
  phaseTimer,
} from "./smoke-runtime-files.mjs";

const execute = promisify(execFile);
export const SOURCE_PATHS = Object.freeze([
  "src",
  "packages",
  "resources",
  "build",
  "native",
  "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json",
  "protocol/remote/v3/generated/ir.json",
  "scripts",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsdown.config.ts",
  "tsconfig.json",
  "vite.config.ts",
  "lingui.config.ts",
  "postcss.config.mjs",
  "index.html",
  "public",
  ".agents/skills/interactive-testing",
]);

/** Test files never reach the built app, so editing one does not make a session stale. */
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/u;

/** Snapshot source and build into a fresh session root; checkout rebuilds cannot change lazy children. */
export async function prepareSmokeRuntime({
  repoRoot,
  root,
  build,
  ownerToken = randomUUID(),
  rendererViteHMR = false,
  rendererProd = false,
  rendererMode,
}) {
  const mode =
    rendererMode ??
    resolveSmokeRendererMode({
      rendererViteHMR,
      rendererProd,
      envMode: process.env.PORACODE_SMOKE_RENDERER_MODE,
    });
  const appRoot = join(root, "runtime");
  const mainBundleDir = join(appRoot, "dist", "main");
  await mkdir(root, { recursive: true });
  await mkdir(appRoot); // Reusing an old runtime would mix revisions or remove another owner's build.
  await writeFile(join(appRoot, ".smoke-owner"), ownerToken);
  const phases = phaseTimer();
  const source = await phases.run("source snapshot", () => snapshotSource(repoRoot, appRoot));
  const buildRuntime = build ?? (await import("./smoke-runtime-build.mjs")).buildSmokeRuntime;
  const { dependencies } = await buildRuntime({
    repoRoot,
    appRoot,
    rendererViteHMR: mode === SMOKE_RENDERER_MODES.hmr,
    rendererProd: mode === SMOKE_RENDERER_MODES.production,
    phases,
  });
  const native = await phases.run("runtime dependencies", async () => {
    await rm(join(appRoot, "node_modules"), { recursive: true, force: true });
    return copyRuntimeDependencies(repoRoot, appRoot, dependencies);
  });
  if (dependencies.includes("electron")) await validateSmokeNativeDependencies(appRoot);
  const manifest = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8"));
  await writeFile(
    join(appRoot, "package.json"),
    `${JSON.stringify(
      {
        name: manifest.name,
        version: manifest.version,
        type: "module",
        main: "dist/main/main.cjs",
      },
      null,
      2,
    )}\n`,
  );
  const artifact = await phases.run("artifact hash", () => hashTree(appRoot));
  const runtime = {
    formatVersion: 1,
    ownerToken,
    appRoot,
    mainBundleDir,
    resourcesDir: join(appRoot, "resources"),
    nodeModulesDir: native.nodeModulesDir,
    source,
    artifact,
    packages: native.packages,
    renderer: mode,
    rendererMode: mode,
    timings: phases.timings,
  };
  await writeFile(join(root, "runtime-manifest.json"), `${JSON.stringify(runtime, null, 2)}\n`);
  return runtime;
}

export async function sourceFiles(repoRoot, env = process.env) {
  const { stdout: listed } = await execute(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...SOURCE_PATHS],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  // An explicitly staged experimental build must be frozen and fingerprinted
  // with the session, just like its other runtime inputs.
  const files = new Set(listed.split("\0").filter((name) => name && !TEST_FILE_RE.test(name)));
  const bloodResources = [];
  if (
    env.PORACODE_INCLUDE_BLOOD_HELPERS === "1" ||
    env.PORACODE_HELPER_BACKEND === "blood" ||
    env.PORACODE_CHANNEL === "nightly"
  ) {
    bloodResources.push("resources/blood-helpers");
  }
  if (bloodResources.length || env.PORACODE_FRONTEND === "blood")
    bloodResources.push("resources/blood-frontend");
  if (bloodResources.length) {
    const { stdout } = await execute(
      "git",
      ["ls-files", "--others", "-z", "--", ...bloodResources],
      { cwd: repoRoot },
    );
    for (const file of stdout.split("\0")) if (file) files.add(file);
  }
  return files;
}

async function snapshotSource(repoRoot, appRoot) {
  const files = await sourceFiles(repoRoot);
  const directories = new Set();
  for (const name of [...files].sort()) {
    const source = join(repoRoot, name);
    const target = join(appRoot, name);
    assertWithin(repoRoot, source);
    assertWithin(appRoot, target);
    // This runs in the dedicated build child. Avoid a thread-pool round trip
    // for every filesystem operation on thousands of individual source files.
    const directory = dirname(target);
    if (!directories.has(directory)) mkdirSync(directory, { recursive: true });
    directories.add(directory);
    try {
      copyFileKeepingTime(source, target);
    } catch (error) {
      // A tracked deletion belongs to the dirty source snapshot too.
      if (error.code !== "ENOENT") throw error;
    }
  }
  const [{ stdout: sha }, { stdout: status }, fingerprint] = await Promise.all([
    execute("git", ["rev-parse", "HEAD"], { cwd: repoRoot }),
    execute("git", ["status", "--porcelain=v1", "--", ...SOURCE_PATHS], { cwd: repoRoot }),
    hashTree(appRoot, new Set(), files),
  ]);
  return { revision: sha.trim(), dirty: status.length > 0, ...fingerprint };
}

export async function verifyReusableSmokeRuntime(
  runtime,
  { root, repoRoot, rendererViteHMR = false, rendererProd = false, rendererMode },
) {
  const renderer =
    rendererMode ??
    resolveSmokeRendererMode({
      rendererViteHMR,
      rendererProd,
      envMode: process.env.PORACODE_SMOKE_RENDERER_MODE,
    });
  const active = runtime?.rendererMode ?? runtime?.renderer;
  if (active !== renderer)
    throw new Error(
      "Active session renderer mode differs from this launch; stop it or use --new with a fresh root.",
    );
  const currentSource = await hashTree(repoRoot, new Set(), await sourceFiles(repoRoot));
  if (runtime.source?.sha256 !== currentSource.sha256)
    throw new Error(
      "Checkout source changed since this session was built; stop it or use --new with a fresh root. Explicit --session inspection remains available for the old baseline.",
    );
  return verifySmokeRuntime(runtime, root);
}

export async function validateSmokeNativeDependencies(appRoot) {
  const validationEnv = smokeRuntimeEnvironment(process.env);
  // Unit-test installs can skip Electron; launching an isolated app requires it.
  delete validationEnv.ELECTRON_SKIP_BINARY_DOWNLOAD;
  const result = await execute(
    process.execPath,
    [join(appRoot, "scripts", "ensure-native-deps.mjs"), "--electron-native"],
    {
      cwd: appRoot,
      env: validationEnv,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

export async function verifySmokeRuntime(runtime, root) {
  if (
    !runtime ||
    runtime.formatVersion !== 1 ||
    resolve(runtime.appRoot) !== resolve(root, "runtime")
  ) {
    throw new Error(
      "Managed session does not identify an isolated runtime; stop it and launch a new session.",
    );
  }
  const current = await hashTree(runtime.appRoot);
  if (current.sha256 !== runtime.artifact.sha256)
    throw new Error(
      "Managed runtime artifacts changed after preparation; restart the session before recording evidence.",
    );
  return current;
}

export function smokeElectronLaunch(runtime, userDataDir, env) {
  // Chromium writes caches during startup, while a seeded legacy host root
  // must stay stable through its integrity-checked promotion.
  if (env?.PORACODE_BASE_DIR) {
    const profile = relative(resolve(env.PORACODE_BASE_DIR), resolve(userDataDir));
    if (!profile || (profile !== ".." && !profile.startsWith(`..${sep}`) && !isAbsolute(profile))) {
      throw new Error("Smoke Chromium userData must be outside the host data root.");
    }
  }
  const require = createRequire(join(runtime.appRoot, "package.json"));
  const electronRoot = dirname(require.resolve("electron/package.json"));
  const electronPath = join(
    electronRoot,
    "dist",
    readFileSync(join(electronRoot, "path.txt"), "utf8").trim(),
  );
  assertWithin(realpathSync(runtime.appRoot), realpathSync(electronPath));
  const args = [`--user-data-dir=${userDataDir}`];
  // Diagnostic-only, opt-in main-process inspector. Evidence lanes that need
  // exact main-process accounting (e.g. remote-HTTP byte ownership) set
  // PORACODE_SMOKE_MAIN_INSPECT_PORT to an explicit loopback port they own;
  // ordinary smoke runs pass no value and launch exactly as before.
  const inspectPort = env?.PORACODE_SMOKE_MAIN_INSPECT_PORT;
  if (inspectPort !== undefined) {
    args.push(`--inspect=127.0.0.1:${mainInspectPort(inspectPort)}`);
  }
  args.push(runtime.appRoot);
  return {
    command: electronPath,
    args,
    options: {
      cwd: runtime.appRoot,
      env: smokeRuntimeEnvironment({ ...env, PORACODE_CDP_USER_DATA_DIR: userDataDir }),
      detached: process.platform !== "win32",
      windowsHide: process.platform === "win32",
      stdio: "inherit",
    },
  };
}

/** Explicit main-process inspector port for diagnostic-only smoke evidence. */
function mainInspectPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `PORACODE_SMOKE_MAIN_INSPECT_PORT must be a TCP port between 1 and 65535, got: ${value}`,
    );
  }
  return port;
}

export function smokeRuntimeEnvironment(env) {
  const cleanEnv = { ...env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  delete cleanEnv.ELECTRON_OVERRIDE_DIST_PATH;
  delete cleanEnv.ELECTRON_SKIP_BINARY_DOWNLOAD;
  delete cleanEnv.NODE_PATH;
  delete cleanEnv.NODE_OPTIONS;
  delete cleanEnv.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  delete cleanEnv.PORACODE_COMPUTER_USE_HELPER_PATH;
  delete cleanEnv.PORACODE_SMOKE_MAIN_INSPECT_PORT;
  delete cleanEnv.PORACODE_BUNDLED_PLUGINS_DIR;
  delete cleanEnv.PORACODE_WSL_HELPERS_DIR;
  delete cleanEnv.PORACODE_WSL_WATCHER_DIR;
  // A managed app launched from a Vitest process must exercise the shipped Rust
  // hostdb-writer path, not the test-only JavaScript gate in BackendHostCore.
  delete cleanEnv.VITEST;
  delete cleanEnv.VITEST_WORKER_ID;
  delete cleanEnv.VITEST_POOL_ID;
  for (const key of Object.keys(cleanEnv)) {
    if (/^PORACODE_.+_PLUGIN_SOURCE$/.test(key)) delete cleanEnv[key];
  }
  return cleanEnv;
}

export async function removeSmokeRuntime(runtime, root) {
  if (!runtime || resolve(runtime.appRoot) !== resolve(root, "runtime"))
    throw new Error("Refusing to remove a runtime outside its owning session.");
  let owner;
  try {
    owner = await readFile(join(runtime.appRoot, ".smoke-owner"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (owner !== runtime.ownerToken)
    throw new Error("Refusing to remove a runtime owned by another session.");
  // Windows can hold a descendant's cwd briefly after the launcher exits.
  await rm(runtime.appRoot, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 5 : 0,
  });
}
