// Shared driver for the native helper prepare scripts
// (prepare-computer-use-helper.mjs, prepare-mcp-relay.mjs): argument parsing,
// host/target selection, freshness checks, Windows/Linux and macOS (lipo)
// staging, the `--hello` handshake, manifest write/verify, and the main
// control flow. Each script supplies a spec; the machinery stays identical.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Optional so isolated temp-dir unit tests that copy only this driver keep working.
const heavyGateUrl = new URL("../heavy-run-gate.mjs", import.meta.url);
const heavyGate = existsSync(heavyGateUrl) ? await import(heavyGateUrl.href) : null;

const seedUrl = new URL("./native-build-seed.mjs", import.meta.url);
const buildSeed = existsSync(seedUrl) ? await import(seedUrl.href) : null;

const cacheUrl = new URL("./native-artifact-cache.mjs", import.meta.url);
const artifactCache = existsSync(cacheUrl) ? await import(cacheUrl.href) : null;

export function nativeCargoEnv(env = process.env) {
  return heavyGate ? heavyGate.localCargoEnv(env) : env;
}

export function withNativeBuildGateSync(fn, options = {}) {
  if (!heavyGate) return fn({});
  return heavyGate.withHeavyGateSync(fn, options);
}

export const NATIVE_HELPER_TARGETS = {
  win: [
    { arch: "x64", id: "win32-x64", triple: "x86_64-pc-windows-msvc" },
    { arch: "arm64", id: "win32-arm64", triple: "aarch64-pc-windows-msvc" },
  ],
  linux: [
    { arch: "x64", id: "linux-x64", triple: "x86_64-unknown-linux-musl" },
    { arch: "arm64", id: "linux-arm64", triple: "aarch64-unknown-linux-musl" },
  ],
};

export class UnsupportedArchError extends Error {}

export function parseArgs(argv, extraFlags = {}) {
  const options = {
    arch: null,
    check: false,
    force: false,
    hostOnly: false,
    platform: null,
  };
  for (const flag of Object.keys(extraFlags)) options[flag] = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--force") options.force = true;
    else if (argument === "--host-only") options.hostOnly = true;
    else if (argument === "--require") continue; // Accepted for existing build commands. All helpers are required.
    else if (argument === "--platform" || argument === "--arch") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
      options[argument === "--platform" ? "platform" : "arch"] = value;
      index += 1;
    } else if (argument.startsWith("--platform=")) {
      options.platform = argument.slice("--platform=".length);
    } else if (argument.startsWith("--arch=")) {
      options.arch = argument.slice("--arch=".length);
    } else if (extraFlags[argument.slice(2)] === true && argument.startsWith("--")) {
      options[argument.slice(2)] = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

export function hostPlatform() {
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "mac";
  if (process.platform === "linux") return "linux";
  throw new Error(`Unsupported host platform: ${process.platform}`);
}

export function normalizePlatform(value) {
  if (value === "win32") return "win";
  if (value === "darwin") return "mac";
  return value;
}

export function run(crateRoot, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: crateRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: options.capture ? "pipe" : "inherit",
    ...options,
  });
  if (result.error) {
    throw new Error(`${command} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stderr || result.stdout}` : "";
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}${detail}`);
  }
  return result.stdout?.trim() ?? "";
}

export function commandExists(command) {
  const result = spawnSync(command, ["--version"], { encoding: "utf8", stdio: "pipe" });
  return !result.error && result.status === 0;
}

export function releaseChannel(env = process.env) {
  const raw = env.PORACODE_RELEASE_CHANNEL?.trim() || env.PORACODE_CHANNEL?.trim() || "";
  return raw.toLowerCase() === "nightly" ? "nightly" : "stable";
}

function canonicalPath(path) {
  const resolved = resolve(path);
  if (existsSync(resolved)) return realpathSync.native(resolved);
  const parent = dirname(resolved);
  return parent === resolved ? resolved : join(canonicalPath(parent), basename(resolved));
}

function relativeSubpath(parent, child) {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : null;
}

const isLocalFastHostBuild = (env, hostOnly) =>
  Boolean(hostOnly && !env.CI && env.PORACODE_RELEASE_BUILD !== "1");

export function nativeSourceFingerprint(
  workspaceRoot,
  additionalFiles = [],
  targetDirectory = join(workspaceRoot, "target"),
  env = process.env,
  sourceDirectories = [workspaceRoot],
) {
  const digest = createHash("sha256");
  const targetPath = canonicalPath(targetDirectory);
  digest.update(`${JSON.stringify(["PORACODE_RELEASE_CHANNEL", releaseChannel(env)])}\n`);
  const addFile = (name, path) => {
    const contentHash = createHash("sha256").update(readFileSync(path)).digest("hex");
    digest.update(`${JSON.stringify([name, contentHash])}\n`);
  };
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const path = join(directory, entry.name);
      // The standalone quality workspace and its fuzz corpus never ship.
      if (directory === workspaceRoot && entry.isDirectory() && entry.name === "quality") continue;
      if (
        (entry.isDirectory() || entry.isSymbolicLink()) &&
        (realpathSync.native(path) === targetPath ||
          (entry.name === "target" && existsSync(join(directory, "Cargo.toml"))))
      )
        continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        const name = relative(workspaceRoot, path).split(sep).join("/");
        addFile(name, path);
      } else {
        throw new Error(`Unexpected non-file native workspace input: ${path}`);
      }
    }
  };
  for (const directory of sourceDirectories) visit(directory);
  for (const path of additionalFiles) {
    addFile(relative(workspaceRoot, path).split(sep).join("/"), path);
  }
  return digest.digest("hex");
}

export const WINDOWS_HOSTD_ROLES = ["poracode-profile-owner", "poracode-shell-listener"];

export function helperBinaries(binaryName, targetId) {
  return binaryName === "poracode-hostd" && targetId.startsWith("win32-")
    ? [binaryName, ...WINDOWS_HOSTD_ROLES]
    : [binaryName];
}

/** Files outside `native/` that hostd compiles in, through build.rs or include_str!. */
export function hostdScriptInputs(repoRoot) {
  return [
    join(repoRoot, "package.json"),
    join(repoRoot, "resources/plugins/computer-use/plugin.json"),
    join(repoRoot, "src/shared/scheduleTimeZones.ts"),
    join(repoRoot, "src/shared/sshRemoteShell.ts"),
    join(repoRoot, "src/shared/sshRemoteScripts.ts"),
    join(repoRoot, "src/shared/remote/protocol/core.ts"),
    join(repoRoot, "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json"),
    join(repoRoot, "protocol/remote/v3/generated/ir.json"),
  ];
}

/** Test, benchmark and example targets never reach a staged helper. */
const UNSHIPPED_CRATE_DIRECTORIES = new Set(["target", "tests", "benches", "examples"]);

/**
 * The files Cargo reads for one helper: its crate, the local crates it links or
 * builds with, and the workspace settings. Returns null when `cargo metadata`
 * did not describe the crate; callers then hash the whole workspace.
 */
export function helperSourceInputs(nativeRoot, packages, binaryName) {
  const byName = new Map((packages ?? []).map((pkg) => [pkg.name, pkg]));
  if (!byName.has(binaryName)) return null;
  const directories = new Set();
  const pending = [binaryName];
  const visited = new Set();
  while (pending.length > 0) {
    const name = pending.pop();
    if (visited.has(name)) continue;
    visited.add(name);
    const pkg = byName.get(name);
    if (!pkg) return null;
    directories.add(canonicalPath(dirname(pkg.manifest_path)));
    for (const dependency of pkg.dependencies)
      if (dependency.path && dependency.kind !== "dev") pending.push(dependency.name);
  }
  const files = [
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    ".cargo/config.toml",
    // Batch builds take the static CRT setting from here for every crate.
    "hostd/.cargo/config.toml",
  ]
    .map((path) => join(nativeRoot, path))
    .filter((path) => existsSync(path));
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error(`Unexpected non-file native workspace input: ${path}`);
    }
  };
  for (const directory of directories)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isFile()) files.push(path);
      else if (!UNSHIPPED_CRATE_DIRECTORIES.has(entry.name)) visit(path);
    }
  return [...new Set(files)].sort();
}

/** Identity of a staged helper. Prebuilt and locally built binaries must agree on it. */
export function helperFingerprint({
  repoRoot,
  scriptName,
  binaryName,
  targetDirectory,
  packages,
  env = process.env,
}) {
  // Canonicalize repoRoot so symlinked ancestors (e.g. macOS /var -> /private/var)
  // align with cargo metadata's canonical manifest_path values and sort order.
  const canonicalRepoRoot = canonicalPath(repoRoot);
  const nativeRoot = join(canonicalRepoRoot, "native");
  const extra = [
    join(canonicalRepoRoot, "scripts", "lib", "native-helper-prepare.mjs"),
    join(canonicalRepoRoot, "scripts", `${scriptName}.mjs`),
    ...(scriptName === "prepare-hostd" ? hostdScriptInputs(canonicalRepoRoot) : []),
  ];
  const inputs = helperSourceInputs(nativeRoot, packages, binaryName);
  return inputs
    ? nativeSourceFingerprint(nativeRoot, [...inputs, ...extra], targetDirectory, env, [])
    : nativeSourceFingerprint(nativeRoot, extra, targetDirectory, env);
}

function helperSourceFingerprint(ctx, targetDirectory, env = process.env) {
  return helperFingerprint({ ...ctx, targetDirectory, env });
}

/**
 * Checkout files that Cargo recorded for a binary but the fingerprint does not
 * cover. A build with any of these must not be shared: another worktree could
 * hold different content under the same key.
 */
export function undeclaredBuildInputs(ctx, binaryPath) {
  const canonicalRepoRoot = canonicalPath(ctx.repoRoot);
  const nativeRoot = join(canonicalRepoRoot, "native");
  const inputs = helperSourceInputs(nativeRoot, ctx.packages, ctx.binaryName);
  const depInfo = binaryPath.replace(/\.exe$/u, "") + ".d";
  if (!inputs || !existsSync(depInfo)) return ["(Cargo dependency information is missing)"];
  const identity = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
  const declared = new Set(
    [
      ...inputs,
      ...(ctx.scriptName === "prepare-hostd" ? hostdScriptInputs(canonicalRepoRoot) : []),
    ].map((path) => identity(resolve(path))),
  );
  const root = identity(canonicalRepoRoot + sep);
  const target = identity(canonicalPath(ctx.targetDirectory) + sep);
  const undeclared = new Set();
  for (const line of readFileSync(depInfo, "utf8").split(/\r?\n/u)) {
    const separator = line.indexOf(": ");
    if (separator < 0) continue;
    for (const match of line.slice(separator + 2).matchAll(/(?:\\ |[^ ])+/gu)) {
      const path = canonicalPath(resolve(nativeRoot, match[0].replaceAll("\\ ", " ")));
      const key = identity(path);
      if (!key.startsWith(root) || key.startsWith(target) || declared.has(key)) continue;
      // Build scripts may watch their whole crate directory.
      if (existsSync(path) && statSync(path).isDirectory()) continue;
      undeclared.add(path);
    }
  }
  return [...undeclared];
}

export function withTemporaryCargoTarget(repoRoot, prefix, build) {
  // MSVC writes linker arguments below this directory and rejects deep runtime paths.
  const scratch = process.platform === "win32" ? tmpdir() : join(repoRoot, "tmp");
  mkdirSync(scratch, { recursive: true });
  const targetDirectory = mkdtempSync(join(scratch, prefix));
  let failed = false;
  let failure;
  let result;
  try {
    result = build(targetDirectory);
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    rmSync(targetDirectory, { recursive: true, force: true });
  } catch (error) {
    if (!failed) throw error;
    console.warn(`Could not remove temporary Cargo target ${targetDirectory}: ${error.message}`);
  }
  if (failed) throw failure;
  return result;
}

/**
 * Shared-cache access for the launcher scripts, which compile in a temporary
 * directory and would otherwise start from nothing in every checkout. A restored
 * binary still passes through the caller's own checks. Inactive unless `enabled`.
 */
export function launcherBuilds({ repoRoot, name, sourceSha256, enabled, env = process.env }) {
  const cache = enabled
    ? (artifactCache?.openNativeArtifactCache(repoRoot, { env }) ?? null)
    : null;
  const key = (target) => [name, sourceSha256, target];
  const compiledHere = [];
  const has = (target, file) => Boolean(cache?.lookup(key(target), [file]));
  return {
    has,
    /** Copies a shared build to `compiled`; false means the caller must compile it. */
    restore(target, compiled) {
      const cached = cache?.lookup(key(target), [basename(compiled)]);
      if (!cached) return false;
      mkdirSync(dirname(compiled), { recursive: true });
      copyFileSync(cached[0], compiled);
      return true;
    },
    /** Restores every `[target, path]` pair, or copies nothing. */
    restoreAll(pairs) {
      return (
        pairs.every(([target, path]) => has(target, basename(path))) &&
        pairs.every((pair) => this.restore(...pair))
      );
    },
    /** Records a compiler output for `share`. */
    compiled: (target, compiled) => void compiledHere.push({ target, compiled }),
    /** Publishes the validated targets this process compiled. */
    share(targets) {
      if (!cache) return;
      for (const { target, compiled } of compiledHere)
        if (targets.includes(target)) cache.store(key(target), [compiled]);
    },
  };
}

function cleanPackage(ctx, triple) {
  // Cargo uses mtimes for path dependencies too. Clean the selected package
  // and its local dependency closure while retaining registry build outputs.
  const metadata = JSON.parse(
    run(
      ctx.crateRoot,
      "cargo",
      ["metadata", "--locked", "--format-version", "1", "--filter-platform", triple],
      { capture: true },
    ),
  );
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const root = metadata.packages.find((pkg) => pkg.name === ctx.binaryName && pkg.source === null);
  if (!root) throw new Error(`Cargo metadata did not report package ${ctx.binaryName}`);
  const pending = [root.id];
  const visited = new Set();
  const local = [];
  while (pending.length > 0) {
    const id = pending.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const pkg = packages.get(id);
    const node = nodes.get(id);
    if (!pkg || !node) throw new Error(`Cargo metadata is missing dependency ${id}`);
    if (pkg.source === null && !local.includes(pkg.name)) local.push(pkg.name);
    pending.push(...node.dependencies);
  }
  // Keep the other profiles warm and avoid deleting live Windows test executables.
  const clean = ["clean", "--profile", ctx.profile, ...local.flatMap((id) => ["--package", id])];
  run(ctx.crateRoot, "cargo", [...clean, "--target", triple]);
  // Build scripts and build dependencies are compiled for the host, even for
  // an explicit cross target, and have a separate set of Cargo outputs.
  run(ctx.crateRoot, "cargo", clean);
}

export function stagedBinary(resourcesRoot, binaryName, id) {
  return join(
    resourcesRoot,
    id,
    process.platform === "win32" && id.startsWith("win32-") ? `${binaryName}.exe` : binaryName,
  );
}

/** Output directory and local packages, without resolving the dependency graph. */
export function cargoWorkspace(crateRoot) {
  const metadata = JSON.parse(
    run(crateRoot, "cargo", ["metadata", "--format-version", "1", "--no-deps"], {
      capture: true,
    }),
  );
  if (typeof metadata.target_directory !== "string") {
    throw new Error("Cargo metadata did not report target_directory");
  }
  return { targetDirectory: metadata.target_directory, packages: metadata.packages };
}

export function builtBinary(targetDirectory, triple, profile, binaryName, extension = "") {
  return join(
    targetDirectory,
    triple,
    profile === "dev" ? "debug" : profile,
    `${binaryName}${extension}`,
  );
}

const ALLOWED_OVERRIDE_PROFILES = new Set(["release", "ci-release"]);

export function resolveCargoProfile(baseProfile, env = process.env, { hostOnly = false } = {}) {
  if (baseProfile !== "release") return baseProfile;
  const override = env.PORACODE_NATIVE_CARGO_PROFILE?.trim();
  if (override) {
    if (!ALLOWED_OVERRIDE_PROFILES.has(override)) {
      throw new Error(
        `Unsupported PORACODE_NATIVE_CARGO_PROFILE "${override}". Expected one of: ${[...ALLOWED_OVERRIDE_PROFILES].join(", ")}.`,
      );
    }
    return override;
  }
  // Local host-only helper builds default to ci-release (no ThinLTO, fast
  // codegen) so dev/smoke/check loops do not burn minutes of CPU. Packaging,
  // CI, and explicit PORACODE_NATIVE_CARGO_PROFILE=release retain full release.
  if (isLocalFastHostBuild(env, hostOnly)) {
    return "ci-release";
  }
  return baseProfile;
}

export function resolveMacHostArchOnly(platform, env = process.env, { hostOnly = false } = {}) {
  if (platform !== "mac") return false;
  const explicit = env.PORACODE_MAC_HOST_ARCH_ONLY?.trim();
  if (explicit) {
    if (explicit !== "1" && explicit !== "0") {
      throw new Error(
        `Unsupported PORACODE_MAC_HOST_ARCH_ONLY "${explicit}". Expected "1" or "0".`,
      );
    }
    return explicit === "1";
  }
  // Local --host-only builds only run on this Mac's architecture, so skip
  // cross-compiling the other Darwin slice and lipo. Packaging, CI, and
  // explicit PORACODE_MAC_HOST_ARCH_ONLY=0 retain universal binaries.
  return isLocalFastHostBuild(env, hostOnly);
}

/**
 * Fast local builds keep workspace outputs: `native/.cargo/config.toml` gives
 * each checkout private intermediates, so Cargo's own freshness check is
 * reliable and cleaning would discard the incremental cache.
 */
export function shouldSkipClean(env, profile) {
  const explicit = env.PORACODE_NATIVE_SKIP_CLEAN?.trim();
  if (explicit) return explicit === "1";
  return (profile === "ci-release" || profile === "dev") && !env.CI;
}

function freshnessPath(targetDirectory, destination) {
  const key = createHash("sha256").update(resolve(destination)).digest("hex");
  return join(targetDirectory, ".poracode-helper-freshness", `${key}.json`);
}

export function isCurrent(
  path,
  fingerprint,
  targetDirectory,
  profile,
  { macHostArchOnly = false } = {},
) {
  if (!existsSync(path)) return false;
  const stat = statSync(path);
  if (!stat.isFile() || stat.size === 0) return false;
  try {
    const record = JSON.parse(readFileSync(freshnessPath(targetDirectory, path), "utf8"));
    return (
      record.formatVersion === 1 &&
      record.fingerprint === fingerprint &&
      record.profile === profile &&
      Boolean(record.macHostArchOnly) === Boolean(macHostArchOnly) &&
      record.binarySha256 === binarySha256(path)
    );
  } catch {
    return false;
  }
}

export function recordFreshness(
  destination,
  fingerprint,
  targetDirectory,
  profile,
  { macHostArchOnly = false } = {},
) {
  const path = freshnessPath(targetDirectory, destination);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      formatVersion: 1,
      fingerprint,
      profile,
      ...(macHostArchOnly ? { macHostArchOnly: true } : {}),
      binarySha256: binarySha256(destination),
    }),
  );
}

export function binarySha256(path) {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, "r");
  try {
    for (let count; (count = readSync(fd, buffer)) > 0;) {
      digest.update(buffer.subarray(0, count));
    }
    return digest.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function copyBuiltBinary(source, destination) {
  const size = statSync(source, { throwIfNoEntry: false })?.size;
  if (!size) {
    throw new Error(`Cargo did not produce ${source}`);
  }
  mkdirSync(dirname(destination), { recursive: true });
  // Windows locks running executables. A rebuilt helper can still be byte-identical.
  if (
    statSync(destination, { throwIfNoEntry: false })?.size !== size ||
    binarySha256(source) !== binarySha256(destination)
  ) {
    copyFileSync(source, destination);
  }
  if (process.platform !== "win32") chmodSync(destination, 0o755);
}

// `ctx` carries the per-run values the spec fixed: { crateRoot, resourcesRoot,
// binaryName, noun, scriptName, label, helloNoun, targetTable, profile, repoRoot }.

export function cargoBuildEnv(
  platform,
  target,
  env = process.env,
  hasMuslGcc = commandExists("musl-gcc"),
  hostArch = process.arch,
) {
  if (platform !== "linux" || !target.triple.endsWith("-musl") || hostArch !== target.arch) {
    return env;
  }
  const ccKey = `CC_${target.triple.replaceAll("-", "_")}`;
  if (env[ccKey] || !hasMuslGcc) return env;
  return { ...env, [ccKey]: "musl-gcc" };
}

export function prepareWindowsOrLinux(
  ctx,
  platform,
  targets,
  fingerprint,
  force,
  targetDirectory,
  { skipClean = false, env = process.env } = {},
) {
  let built = false;
  for (const target of targets) {
    const binaries = helperBinaries(ctx.binaryName, target.id);
    const destinations = binaries.map((name) => stagedBinary(ctx.resourcesRoot, name, target.id));
    if (
      !force &&
      destinations.every((path) => isCurrent(path, fingerprint, targetDirectory, ctx.profile))
    ) {
      console.log(`[${ctx.scriptName}] ${target.id} is current, skipping`);
      continue;
    }
    run(ctx.crateRoot, "rustup", ["target", "add", target.triple]);
    if (!skipClean) cleanPackage(ctx, target.triple);
    run(
      ctx.crateRoot,
      "cargo",
      [
        "build",
        "--profile",
        ctx.profile,
        "--locked",
        "--target",
        target.triple,
        ...(platform === "win" && ctx.binaryName === "poracode-hostd"
          ? ["--features", "windows-desktop"]
          : []),
      ],
      { env: nativeCargoEnv(cargoBuildEnv(platform, target, env)) },
    );
    for (const [index, binary] of binaries.entries()) {
      copyBuiltBinary(
        builtBinary(
          targetDirectory,
          target.triple,
          ctx.profile,
          binary,
          platform === "win" ? ".exe" : "",
        ),
        destinations[index],
      );
    }
    if (helperSourceFingerprint(ctx, targetDirectory, env) !== fingerprint)
      throw new Error(
        "Native workspace inputs changed during the helper build; rerun preparation.",
      );
    for (const destination of destinations) {
      recordFreshness(destination, fingerprint, targetDirectory, ctx.profile);
      console.log(`[${ctx.scriptName}] staged ${target.id} -> ${destination}`);
    }
    built = true;
  }
  return built;
}

export function macBuildTriples(hostArch = process.arch, macHostArchOnly = false) {
  if (!macHostArchOnly) return ["x86_64-apple-darwin", "aarch64-apple-darwin"];
  return [hostArch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
}

export function prepareMac(
  ctx,
  fingerprint,
  force,
  targetDirectory,
  {
    hostArch = process.arch,
    env = process.env,
    macHostArchOnly = resolveMacHostArchOnly("mac", env),
    skipClean = false,
  } = {},
) {
  const id = "darwin-universal";
  const destination = stagedBinary(ctx.resourcesRoot, ctx.binaryName, id);
  if (
    !force &&
    isCurrent(destination, fingerprint, targetDirectory, ctx.profile, { macHostArchOnly })
  ) {
    console.log(`[${ctx.scriptName}] ${id} is current, skipping`);
    return false;
  }

  const triples = macBuildTriples(hostArch, macHostArchOnly);
  for (const triple of triples) {
    run(ctx.crateRoot, "rustup", ["target", "add", triple]);
    if (!skipClean) cleanPackage(ctx, triple);
    run(
      ctx.crateRoot,
      "cargo",
      ["build", "--profile", ctx.profile, "--locked", "--target", triple],
      { env: nativeCargoEnv(env) },
    );
  }
  mkdirSync(dirname(destination), { recursive: true });
  if (triples.length === 1) {
    copyBuiltBinary(
      builtBinary(targetDirectory, triples[0], ctx.profile, ctx.binaryName),
      destination,
    );
  } else {
    run(ctx.crateRoot, "lipo", [
      "-create",
      builtBinary(targetDirectory, triples[0], ctx.profile, ctx.binaryName),
      builtBinary(targetDirectory, triples[1], ctx.profile, ctx.binaryName),
      "-output",
      destination,
    ]);
    chmodSync(destination, 0o755);
  }
  if (helperSourceFingerprint(ctx, targetDirectory, env) !== fingerprint)
    throw new Error("Native workspace inputs changed during the helper build; rerun preparation.");
  recordFreshness(destination, fingerprint, targetDirectory, ctx.profile, { macHostArchOnly });
  console.log(
    `[${ctx.scriptName}] staged ${id}${macHostArchOnly ? ` (${triples[0]} host-arch)` : ""} -> ${destination}`,
  );
  return true;
}

export function requestedTargets(platform, arch, hostOnly, hostArch, targetTable, noun) {
  if (platform === "mac") {
    if (arch && arch !== "universal") {
      throw new Error(
        `The macOS ${noun} is always staged as a universal binary; use --arch universal`,
      );
    }
    return [{ arch: "universal", id: "darwin-universal" }];
  }

  const targets = targetTable[platform];
  if (!targets) throw new Error(`Unknown platform "${platform}". Expected win, mac, or linux.`);
  const selectedArch = arch ?? (hostOnly || platform === "linux" ? hostArch : null);
  if (!selectedArch) return targets;
  const selected = targets.filter((target) => target.arch === selectedArch);
  if (selected.length === 0) {
    throw new UnsupportedArchError(`Unsupported ${platform} ${noun} architecture: ${selectedArch}`);
  }
  return selected;
}

export function readHello(path, spec, expectedVersion) {
  let parsed;
  try {
    parsed = JSON.parse(run(spec.crateRoot, path, ["--hello"], { capture: true }));
  } catch (error) {
    throw new Error(`${spec.helloNoun} handshake failed for ${path}: ${error.message}`, {
      cause: error,
    });
  }
  spec.validateHello(parsed, path, expectedVersion);
  return parsed;
}

export function runnableBinary(ctx, platform) {
  if (platform === "mac")
    return stagedBinary(ctx.resourcesRoot, ctx.binaryName, "darwin-universal");
  if (platform === "win")
    return stagedBinary(ctx.resourcesRoot, ctx.binaryName, `win32-${process.arch}`);
  if (platform === "linux" && (process.arch === "x64" || process.arch === "arm64"))
    return stagedBinary(ctx.resourcesRoot, ctx.binaryName, `linux-${process.arch}`);
  return null;
}

export function discoverStagedTargets(ctx) {
  // macOS is staged as one universal binary, so it has no targetTable row.
  const ids = [
    ...Object.values(ctx.targetTable)
      .flat()
      .map((target) => target.id),
    "darwin-universal",
  ];
  return ids.filter((id) => {
    const path = stagedBinary(ctx.resourcesRoot, ctx.binaryName, id);
    return existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;
  });
}

export function gitSha(repoRoot) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function writeManifest(ctx, spec, expectedVersion, hello, built) {
  mkdirSync(ctx.resourcesRoot, { recursive: true });
  const manifestPath = join(ctx.resourcesRoot, "manifest.json");
  let previous = null;
  if (existsSync(manifestPath)) {
    try {
      previous = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      // Replace malformed generated state.
    }
  }
  const manifest = {
    ...spec.manifestFields(hello, expectedVersion),
    targets: discoverStagedTargets(ctx),
    builtAt:
      built || typeof previous?.builtAt !== "string" ? new Date().toISOString() : previous.builtAt,
    gitSha: gitSha(ctx.repoRoot),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[${ctx.scriptName}] manifest -> ${manifestPath}`);
  return manifest;
}

export function verifyRequested(ctx, spec, expectedVersion, manifest, targets) {
  spec.verifyManifest(manifest, expectedVersion);
  for (const target of targets) {
    if (!manifest.targets.includes(target.id)) {
      throw new Error(`${ctx.label} target is missing from manifest: ${target.id}`);
    }
    for (const binary of helperBinaries(ctx.binaryName, target.id)) {
      const path = stagedBinary(ctx.resourcesRoot, binary, target.id);
      if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) {
        throw new Error(`${ctx.label} binary is missing or empty: ${path}`);
      }
    }
  }
}

/**
 * Runs one prepare script end to end. `io` exists for tests: it can pin the
 * host platform/arch and argv so target selection and the unsupported-arch
 * fallback can be exercised without cargo.
 */
export function runNativeHelperPrepare(spec, io = {}) {
  const options = parseArgs(io.argv ?? process.argv.slice(2), spec.extraFlags ?? {});
  const baseEnv = io.env ?? process.env;
  const profile = resolveCargoProfile(spec.cargoProfile(options), baseEnv, {
    hostOnly: options.hostOnly,
  });
  const resourcesRoot = spec.resourcesRoot(options);
  const ctx = {
    repoRoot: spec.repoRoot,
    crateRoot: spec.crateRoot,
    resourcesRoot,
    binaryName: spec.binaryName,
    noun: spec.noun,
    scriptName: spec.scriptName,
    label: spec.label,
    helloNoun: spec.helloNoun,
    targetTable: spec.targetTable ?? NATIVE_HELPER_TARGETS,
    profile,
  };
  const host = io.platform ?? hostPlatform();
  const hostArch = io.arch ?? process.arch;
  const platform = normalizePlatform(options.platform ?? host);
  if (platform !== host) {
    throw new Error(
      `Cross-platform ${spec.noun} builds are unsupported (${host} host, ${platform} requested)`,
    );
  }
  const manifestPath = join(resourcesRoot, "manifest.json");
  const expectedVersion = spec.expectedVersion();

  const targets = requestedTargets(
    platform,
    options.arch,
    options.hostOnly,
    hostArch,
    ctx.targetTable,
    spec.noun,
  );

  if (options.check) {
    if (!existsSync(manifestPath))
      throw new Error(`${spec.helloNoun} manifest is missing: ${manifestPath}`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    verifyRequested(ctx, spec, expectedVersion, manifest, targets);
    const executable = runnableBinary(ctx, platform);
    if (!executable || !existsSync(executable)) {
      throw new Error(
        `No staged ${spec.noun} binary can run on this host for handshake verification`,
      );
    }
    const hello = readHello(executable, spec, expectedVersion);
    if (!spec.manifestMatchesHello(manifest, hello)) {
      throw new Error(`${spec.helloNoun} manifest does not match the staged binary handshake`);
    }
    console.log(`[${spec.scriptName}] verified ${targets.map((target) => target.id).join(", ")}`);
    return;
  }

  // A batch passes the workspace it already queried, which also proves the toolchain.
  if (!io.workspace && (!commandExists("cargo") || !commandExists("rustup"))) {
    throw new Error("Rust cargo/rustup is required to build " + spec.binaryName);
  }

  const env = baseEnv;
  const { targetDirectory, packages } = io.workspace ?? cargoWorkspace(spec.crateRoot);
  Object.assign(ctx, { targetDirectory, packages });
  const fingerprint = helperSourceFingerprint(ctx, targetDirectory, env);
  const skipClean = shouldSkipClean(env, profile);
  const macHostArchOnly = resolveMacHostArchOnly(platform, env, { hostOnly: options.hostOnly });
  const destinations = targets.map((target) =>
    helperBinaries(ctx.binaryName, target.id).map((name) =>
      stagedBinary(ctx.resourcesRoot, name, target.id),
    ),
  );
  const current = () =>
    destinations.every((paths) =>
      paths.every((path) =>
        isCurrent(path, fingerprint, targetDirectory, ctx.profile, { macHostArchOnly }),
      ),
    );
  // Shipping profiles always compile here. Development profiles may reuse a
  // binary that another worktree or smoke session built from the same inputs.
  const cache =
    options.force || profile === "release"
      ? null
      : (artifactCache?.openNativeArtifactCache(spec.repoRoot, { env }) ?? null);
  const cacheKey = (target) => [
    spec.scriptName,
    fingerprint,
    profile,
    target.id,
    macHostArchOnly ? hostArch : "",
  ];
  let allCurrent = !options.force && current();
  if (!allCurrent && cache) {
    const cached = targets.map((target, index) =>
      cache.lookup(
        cacheKey(target),
        destinations[index].map((path) => basename(path)),
      ),
    );
    if (cached.every(Boolean)) {
      for (const [index, paths] of destinations.entries())
        for (const [file, path] of paths.entries()) {
          copyBuiltBinary(cached[index][file], path);
          recordFreshness(path, fingerprint, targetDirectory, ctx.profile, { macHostArchOnly });
        }
      console.log(`[${spec.scriptName}] reused a build shared by another checkout`);
      allCurrent = current();
    }
  }
  const runPrepareBuild = (buildEnv) =>
    platform === "mac"
      ? prepareMac(ctx, fingerprint, options.force, targetDirectory, {
          hostArch,
          macHostArchOnly,
          skipClean,
          env: buildEnv,
        })
      : prepareWindowsOrLinux(ctx, platform, targets, fingerprint, options.force, targetDirectory, {
          skipClean,
          env: buildEnv,
        });
  // Avoid queuing on the heavy gate when every requested target is already up to date.
  const built = allCurrent
    ? runPrepareBuild(env)
    : withNativeBuildGateSync(
        (gateEnv) => {
          seedBuild(spec.repoRoot, env);
          return runPrepareBuild(nativeCargoEnv({ ...env, ...gateEnv }));
        },
        { command: spec.scriptName, cwd: spec.repoRoot, env },
      );
  const executable = runnableBinary(ctx, platform);
  if (!executable || !existsSync(executable)) {
    throw new Error(
      `No staged ${spec.noun} binary can run on this host for handshake verification`,
    );
  }
  const manifest = writeManifest(
    ctx,
    spec,
    expectedVersion,
    readHello(executable, spec, expectedVersion),
    built,
  );
  verifyRequested(ctx, spec, expectedVersion, manifest, targets);
  if (built && cache && ownsCargoTarget(spec.repoRoot, targetDirectory)) {
    const triples =
      platform === "mac"
        ? macBuildTriples(hostArch, macHostArchOnly)
        : targets.map((target) => target.triple);
    shareBuild(ctx, { triples, targets, destinations, cache, cacheKey });
  }
}

/**
 * Cargo compares relative paths and file times, so in a target directory that
 * several source trees write to, another tree's crate can look up to date. That
 * includes smoke snapshots, which all build in their checkout. A build from one
 * stays private instead of spreading through the shared cache.
 */
export function ownsCargoTarget(repoRoot, targetDirectory) {
  return (
    relativeSubpath(canonicalPath(join(repoRoot, "native")), canonicalPath(targetDirectory)) !==
    null
  );
}

/** Warms a new build directory and prunes superseded workspace outputs. */
function seedBuild(repoRoot, env) {
  const checkout = env.PORACODE_NATIVE_SEED_ROOT?.trim();
  const nativeRoot = checkout || join(repoRoot, "native");
  // The checkout comes first: creating `target/smoke` would hide that it is new.
  if (!buildSeed?.seedNativeBuild(nativeRoot, { env })) {
    buildSeed?.pruneStaleNativeBuild(nativeRoot, { env });
  }
  if (!checkout || !env.CARGO_BUILD_BUILD_DIR) return;
  const directory = relativeSubpath(nativeRoot, env.CARGO_BUILD_BUILD_DIR);
  if (directory && !buildSeed?.seedNativeBuild(nativeRoot, { directory, env })) {
    if (directory !== "target" && !directory.startsWith(`target${sep}`))
      buildSeed?.pruneStaleNativeBuild(nativeRoot, { directory, env });
  }
}

/** Publishes a build that passed its handshake for other checkouts to reuse. */
function shareBuild(ctx, { triples, targets, destinations, cache, cacheKey }) {
  const undeclared = triples.flatMap((triple) =>
    undeclaredBuildInputs(
      ctx,
      builtBinary(ctx.targetDirectory, triple, ctx.profile, ctx.binaryName),
    ),
  );
  if (undeclared.length > 0) {
    console.warn(
      `[${ctx.scriptName}] build not shared; add these inputs to its fingerprint: ${[...new Set(undeclared)].join(", ")}`,
    );
    return;
  }
  for (const [index, target] of targets.entries())
    cache.store(cacheKey(target), destinations[index]);
}

/** True when this module is the process entry point (not a test import). */
export function isMain(metaUrl) {
  const entry = process.argv[1];
  if (entry == null) return false;
  const metaPath = fileURLToPath(metaUrl);
  try {
    // argv[1] can reach the script through a symlinked path (macOS /tmp,
    // /var, a linked worktree) while import.meta.url is already realpath'd
    // — compare canonical paths or the entry check silently never fires.
    return realpathSync(resolve(entry)) === realpathSync(metaPath);
  } catch {
    return resolve(entry) === metaPath;
  }
}

/** Entry-point wrapper: run the spec, report failures with the log prefix. */
export function runScript(spec) {
  try {
    runNativeHelperPrepare(spec);
  } catch (error) {
    console.error(`[${spec.scriptName}] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
