import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeLauncherSourceFingerprint } from "../src/build/nativeLauncherIdentity.ts";
import { EXECD_HELPER_VERSION, EXECD_PROTOCOL_VERSION } from "../src/shared/contracts/execd.ts";
import {
  EXECD_FILENAME,
  EXECD_MANIFEST_VERSION,
  EXECD_MAX_BYTES,
  execdManifestSchema,
} from "../src/shared/contracts/execdArtifact.ts";
import { readBoundedRuntimeFileSync } from "../src/shared/readBoundedRuntimeFile.ts";
import { isWindowsGuiExecutable } from "../src/shared/windowsGuiExecutable.ts";
import { hasExecdFileCustody, readExecdArtifact } from "../src/shared/execdArtifact.ts";
import { execdResource, runtimeDirectoryFiles } from "../src/shared/runtimeResourceInventory.ts";
import { withTemporaryCargoTarget } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targets = [
  { target: "win32-x64", triple: "x86_64-pc-windows-msvc" },
  { target: "win32-arm64", triple: "aarch64-pc-windows-msvc" },
];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pendingArtifact = (root, target) => join(root, target, `${EXECD_FILENAME}.pending.exe`);

function assertOutputCustody(path) {
  let current = resolve(path);
  let nearest;
  for (;;) {
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Invalid execd output directory custody.");
      nearest ??= current;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!nearest) throw new Error("Invalid execd output directory custody.");
  const actual = realpathSync.native(nearest);
  const same =
    process.platform === "win32"
      ? toNamespacedPath(actual).toLowerCase() === toNamespacedPath(nearest).toLowerCase()
      : actual === nearest;
  if (!same) throw new Error("Invalid execd output directory custody.");
}

function hello(run, executable, arch) {
  let value;
  try {
    value = JSON.parse(
      String(run(executable, ["--hello"], { windowsHide: true, encoding: "utf8", timeout: 5_000 })),
    );
  } catch (error) {
    throw new Error("Execd --hello failed or returned invalid JSON.", { cause: error });
  }
  const expected = {
    helper: "poracode-execd",
    helperVersion: EXECD_HELPER_VERSION,
    protocolVersion: EXECD_PROTOCOL_VERSION,
    platform: "win32",
    arch,
  };
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== Object.keys(expected).length ||
    Object.entries(expected).some(([key, item]) => value[key] !== item)
  )
    throw new Error("Execd --hello differs from the exact declared contract.");
}

// Recheck after acquiring the exclusive pending manifest: another preparer may
// have published while Cargo was running. Never overwrite its generation.
function snapshot(root, ignorePendingManifest = false) {
  if (!existsSync(root)) return "[]";
  return JSON.stringify(
    runtimeDirectoryFiles(root)
      .filter((file) => !ignorePendingManifest || file.path !== "manifest.json.pending")
      .map((file) => [file.path, hash(readBoundedRuntimeFileSync(file.source, EXECD_MAX_BYTES))]),
  );
}

export function prepareExecd({
  outDir = join(repoRoot, "resources", "execd"),
  run = execFileSync,
  ifSupported = false,
  hostOnly = false,
  // Injectable host and source root keep the staging transaction testable on
  // other platforms without executing a foreign executable.
  hostPlatform = process.platform,
  hostArch = process.arch,
  sourceRoot = repoRoot,
  rename = renameSync,
} = {}) {
  if (ifSupported && hostPlatform !== "win32") return null;
  if (hostPlatform !== "win32" || !["x64", "arm64"].includes(hostArch))
    throw new Error(
      "Build execd on native Windows for x64 or arm64; no target is downloaded implicitly.",
    );
  const root = resolve(outDir);
  const workspace = join(sourceRoot, "native");
  const sourceSha256 = nativeLauncherSourceFingerprint(sourceRoot, "execd");
  const hostTarget = `win32-${hostArch}`;
  const ordered = [...targets].sort(
    (a, b) => Number(b.target === hostTarget) - Number(a.target === hostTarget),
  );
  const manifestPath = join(root, "manifest.json");
  const pendingManifest = `${manifestPath}.pending`;
  assertOutputCustody(root);
  let previous;
  if (existsSync(root)) {
    const files = runtimeDirectoryFiles(root);
    if (
      files.some(
        (file) =>
          file.path === "manifest.json.pending" ||
          file.path.endsWith(`/${EXECD_FILENAME}.pending.exe`),
      )
    )
      throw new Error("A partial execd publication exists; preserve and inspect it.");
    if (existsSync(manifestPath)) previous = execdResource(root).manifest;
    else if (files.length)
      throw new Error("The execd directory contains undeclared files; preserve and inspect it.");
  }
  const before = snapshot(root);
  const sameSource = previous?.sourceSha256 === sourceSha256;
  if (
    previous &&
    !sameSource &&
    hostOnly &&
    Object.keys(previous.targets).some((target) => target !== hostTarget)
  )
    throw new Error("Execd source changed with a staged cross target; rerun without --host-only.");
  const preserved = sameSource ? { ...previous.targets } : {};
  const rebuild = ordered.filter(
    ({ target }) => (!hostOnly || target === hostTarget) && !preserved[target],
  );
  if (sameSource && previous.targets[hostTarget])
    hello(run, readExecdArtifact(root, hostTarget).path, hostArch);
  if (!rebuild.length) {
    if (nativeLauncherSourceFingerprint(sourceRoot, "execd") !== sourceSha256)
      throw new Error("Execd inputs changed during preparation; rerun.");
    return previous;
  }
  return withTemporaryCargoTarget(sourceRoot, "execd-build-", (buildDirectory) => {
    const built = {};
    for (const { target, triple } of rebuild) {
      try {
        const compiled = join(buildDirectory, triple, "launcher", "poracode-execd.exe");
        run(
          "cargo",
          [
            "rustc",
            "--manifest-path",
            join(workspace, "Cargo.toml"),
            "--locked",
            "--package",
            "poracode-execd",
            "--bin",
            "poracode-execd",
            "--target",
            triple,
            "--target-dir",
            buildDirectory,
            "--profile",
            "launcher",
            "--",
            "-D",
            "warnings",
          ],
          {
            cwd: workspace,
            windowsHide: true,
            stdio: "pipe",
            // Cargo gives encoded flags precedence over inherited RUSTFLAGS and
            // target config, including for dependencies. The workspace cwd does
            // not discover the crate-local .cargo/config.toml.
            env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: "-C\x1ftarget-feature=+crt-static" },
          },
        );
        if (!hasExecdFileCustody(compiled)) throw new Error("Invalid compiler output custody.");
        const bytes = readBoundedRuntimeFileSync(compiled, EXECD_MAX_BYTES);
        if (!isWindowsGuiExecutable(bytes, target, EXECD_MAX_BYTES))
          throw new Error("Compiler output is not the selected native GUI executable.");
        // A cross target can only be checked structurally here; its declared
        // versions are not evidence of a native handshake on that target.
        if (target === hostTarget) hello(run, compiled, hostArch);
        built[target] = bytes;
      } catch (error) {
        // A prior target may never be silently orphaned by a new generation.
        if (target === hostTarget || (previous?.targets[target] && !sameSource)) throw error;
        process.stderr.write(`[prepare-execd] Skipping optional ${target}: ${error.message}.\n`);
      }
    }
    if (nativeLauncherSourceFingerprint(sourceRoot, "execd") !== sourceSha256)
      throw new Error("Execd inputs changed during the build; rerun preparation.");
    const manifest = execdManifestSchema.parse({
      formatVersion: EXECD_MANIFEST_VERSION,
      protocolVersion: EXECD_PROTOCOL_VERSION,
      helperVersion: EXECD_HELPER_VERSION,
      sourceSha256,
      targets: {
        ...preserved,
        ...Object.fromEntries(
          Object.entries(built).map(([target, bytes]) => [
            target,
            {
              relativePath: `${target}/${EXECD_FILENAME}`,
              bytes: bytes.length,
              sha256: hash(bytes),
            },
          ]),
        ),
      },
    });
    assertOutputCustody(root);
    mkdirSync(root, { recursive: true });
    assertOutputCustody(root);
    writeFileSync(pendingManifest, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    try {
      if (snapshot(root, true) !== before)
        throw new Error("Execd staging changed during the build; rerun preparation.");
      if (nativeLauncherSourceFingerprint(sourceRoot, "execd") !== sourceSha256)
        throw new Error("Execd inputs changed during publication; rerun preparation.");
      for (const target of Object.keys(built)) assertOutputCustody(join(root, target));
    } catch (error) {
      // We exclusively created this marker and have not written any artifact.
      // Other preparers never remove a marker they did not create.
      unlinkSync(pendingManifest);
      throw error;
    }
    for (const [target, bytes] of Object.entries(built)) {
      const directory = join(root, target);
      assertOutputCustody(directory);
      mkdirSync(directory, { recursive: true });
      assertOutputCustody(directory);
      writeFileSync(pendingArtifact(root, target), bytes, { flag: "wx" });
    }
    for (const target of Object.keys(built))
      rename(pendingArtifact(root, target), join(root, target, EXECD_FILENAME));
    rename(pendingManifest, manifestPath);
    return manifest;
  });
}

if (
  process.argv[1] &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  const args = process.argv.slice(2);
  const ifSupported = args[0] === "--if-supported";
  if (ifSupported) args.shift();
  const hostOnly = args[0] === "--host-only";
  if (hostOnly) args.shift();
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--out-dir" || !args[1]))
    throw new Error("Usage: prepare-execd.mjs [--if-supported] [--host-only] [--out-dir PATH]");
  process.stdout.write(
    `${JSON.stringify(prepareExecd({ ifSupported, hostOnly, ...(args.length ? { outDir: resolve(args[1]) } : {}) }))}\n`,
  );
}
