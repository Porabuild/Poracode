import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { z } from "zod";
import { nativeLauncherSourceFingerprint } from "../src/build/nativeLauncherIdentity.ts";
import {
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
} from "../src/shared/contracts/execd.ts";
import {
  EXECD_FILENAME,
  EXECD_MANIFEST_VERSION,
  EXECD_MAX_BYTES,
  EXECD_POSIX_FILENAME,
  execdManifestSchema,
} from "../src/shared/contracts/execdArtifact.ts";
import { readBoundedRuntimeFileSync } from "../src/shared/readBoundedRuntimeFile.ts";
import { isWindowsGuiExecutable } from "../src/shared/windowsGuiExecutable.ts";
import { hasExecdFileCustody, readExecdArtifact } from "../src/shared/execdArtifact.ts";
import { execdResource, runtimeDirectoryFiles } from "../src/shared/runtimeResourceInventory.ts";
import {
  launcherBuilds,
  nativeCargoEnv,
  withNativeBuildGateSync,
  withTemporaryCargoTarget,
} from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targets = [
  { target: "win32-x64", triple: "x86_64-pc-windows-msvc" },
  { target: "win32-arm64", triple: "aarch64-pc-windows-msvc" },
  { target: "darwin-x64", triple: "x86_64-apple-darwin" },
  { target: "darwin-arm64", triple: "aarch64-apple-darwin" },
  { target: "linux-x64", triple: "x86_64-unknown-linux-gnu" },
  { target: "linux-arm64", triple: "aarch64-unknown-linux-gnu" },
];
const targetFilename = (target) =>
  target.startsWith("win32-") ? EXECD_FILENAME : EXECD_POSIX_FILENAME;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pendingArtifact = (root, target) =>
  join(
    root,
    target,
    target.startsWith("win32-")
      ? `${EXECD_FILENAME}.pending.exe`
      : `${EXECD_POSIX_FILENAME}.pending`,
  );

// This historical contract authorizes replacement only, never runtime use.
const legacyDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const legacyArtifact = (relativePath) =>
  z.strictObject({
    relativePath: z.literal(relativePath),
    bytes: z.int().positive().max(EXECD_MAX_BYTES),
    sha256: legacyDigest,
  });
const legacyManifestSchema = z
  .strictObject({
    formatVersion: z.literal(1),
    protocolVersion: z.union([z.literal(1), z.literal(2)]),
    helperVersion: z.enum(["0.1.0", "0.2.0"]),
    sourceSha256: legacyDigest,
    targets: z
      .strictObject({
        "win32-x64": legacyArtifact("win32-x64/execd-v1.exe").optional(),
        "win32-arm64": legacyArtifact("win32-arm64/execd-v1.exe").optional(),
      })
      .refine((value) => Object.values(value).some(Boolean), "A staged target is required."),
  })
  .refine(
    (value) =>
      (value.protocolVersion === 1 && value.helperVersion === "0.1.0") ||
      (value.protocolVersion === 2 && value.helperVersion === "0.2.0"),
  );

function readLegacyStaging(root, value, files) {
  if (!hasExecdFileCustody(join(root, "manifest.json")))
    throw new Error("Invalid execd manifest custody.");
  const manifest = legacyManifestSchema.parse(value);
  const declared = new Set([
    "manifest.json",
    ...Object.values(manifest.targets).map((artifact) => artifact.relativePath),
  ]);
  if (files.length !== declared.size || files.some((file) => !declared.has(file.path)))
    throw new Error(
      "The execd directory contains undeclared or partial files; preserve and inspect it.",
    );
  for (const [target, artifact] of Object.entries(manifest.targets)) {
    const path = join(root, artifact.relativePath);
    if (!hasExecdFileCustody(path)) throw new Error("Invalid execd artifact custody.");
    const bytes = readBoundedRuntimeFileSync(path, EXECD_MAX_BYTES + 1);
    if (bytes.length !== artifact.bytes || bytes.length > EXECD_MAX_BYTES)
      throw new Error("Execd artifact size differs from its manifest.");
    if (hash(bytes) !== artifact.sha256)
      throw new Error("Execd artifact digest differs from its manifest.");
    if (!isWindowsGuiExecutable(bytes, target, EXECD_MAX_BYTES))
      throw new Error("Execd artifact is not the selected native Windows executable.");
  }
  return manifest;
}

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

export function hello(run, executable, arch, platform = "win32") {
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
    helperVersion: EXECD_SERVICE_HELPER_VERSION,
    protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
    platform,
    arch,
    capabilities:
      platform === "win32"
        ? [
            "windows-conpty-v2",
            "executor-inventory-v2",
            "epoch-barrier-v1",
            "named-job-custody-v1",
            "named-pipe-custody-v1",
            "mutual-hmac-v1",
            "lease-renewal-v1",
            "execution-readoption-v1",
            "stream-writeback-v1",
            "pipe-custody-v1",
            "pipe-stderr-merge-v1",
            "pipe-stderr-tail-v1",
          ]
        : [
            "posix-pty-v1",
            "executor-inventory-v2",
            "epoch-barrier-v1",
            "process-group-custody-v1",
            "pipe-custody-v1",
            "unix-socket-custody-v1",
            "mutual-hmac-v1",
            "lease-renewal-v1",
            "execution-readoption-v1",
            "stream-writeback-v1",
            "pipe-stderr-merge-v1",
            "pipe-stderr-tail-v1",
          ],
  };
  let recovery;
  try {
    recovery = JSON.parse(
      String(
        run(executable, ["--hello-v6"], { windowsHide: true, encoding: "utf8", timeout: 5_000 }),
      ),
    );
  } catch (error) {
    throw new Error("Execd --hello-v6 failed or returned invalid JSON.", { cause: error });
  }
  const expectedRecovery = {
    ...expected,
    protocolVersion: 6,
    capabilities: [...expected.capabilities, "executor-inventory-pages-v1", "orphan-reconcile-v1"],
  };
  if (
    !recovery ||
    typeof recovery !== "object" ||
    Array.isArray(recovery) ||
    Object.keys(recovery).length !== Object.keys(expectedRecovery).length ||
    Object.entries(expectedRecovery).some(([key, item]) =>
      Array.isArray(item)
        ? !Array.isArray(recovery[key]) ||
          recovery[key].length !== item.length ||
          item.some((capability, index) => recovery[key][index] !== capability)
        : recovery[key] !== item,
    )
  )
    throw new Error("Execd --hello-v6 differs from the exact declared contract.");
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== Object.keys(expected).length ||
    Object.entries(expected).some(([key, item]) =>
      Array.isArray(item)
        ? !Array.isArray(value[key]) ||
          value[key].length !== item.length ||
          item.some((capability, index) => value[key][index] !== capability)
        : value[key] !== item,
    )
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
  const supportedPlatforms = ["win32", "darwin", "linux"];
  if (ifSupported && !supportedPlatforms.includes(hostPlatform)) return null;
  if (!supportedPlatforms.includes(hostPlatform) || !["x64", "arm64"].includes(hostArch))
    throw new Error(
      "Build execd on a native Windows, macOS, or Linux host for x64 or arm64; no target is downloaded implicitly.",
    );
  const root = resolve(outDir);
  const workspace = join(sourceRoot, "native");
  const sourceSha256 = nativeLauncherSourceFingerprint(sourceRoot, "execd");
  const hostTarget = `${hostPlatform}-${hostArch}`;
  const ordered = targets
    .filter(({ target }) => target.startsWith(`${hostPlatform}-`))
    .sort((a, b) => Number(b.target === hostTarget) - Number(a.target === hostTarget));
  const manifestPath = join(root, "manifest.json");
  const pendingManifest = `${manifestPath}.pending`;
  assertOutputCustody(root);
  // Bind the validated generation to the later publication snapshot.
  const before = snapshot(root);
  let previous;
  let legacy = false;
  if (existsSync(root)) {
    const files = runtimeDirectoryFiles(root);
    if (
      files.some(
        (file) =>
          file.path === "manifest.json.pending" ||
          file.path.endsWith(`/${EXECD_FILENAME}.pending.exe`) ||
          file.path.endsWith(`/${EXECD_POSIX_FILENAME}.pending`),
      )
    )
      throw new Error("A partial execd publication exists; preserve and inspect it.");
    if (existsSync(manifestPath)) {
      const value = JSON.parse(readBoundedRuntimeFileSync(manifestPath, 16_384).toString("utf8"));
      if (
        (value?.protocolVersion === 1 && value?.helperVersion === "0.1.0") ||
        (value?.protocolVersion === 2 && value?.helperVersion === "0.2.0")
      ) {
        previous = readLegacyStaging(root, value, files);
        legacy = true;
      } else previous = execdResource(root).manifest;
    } else if (files.length)
      throw new Error("The execd directory contains undeclared files; preserve and inspect it.");
  }
  if (snapshot(root) !== before)
    throw new Error("Execd staging changed during inspection; rerun preparation.");
  const sameSource = !legacy && previous?.sourceSha256 === sourceSha256;
  if (
    previous &&
    !sameSource &&
    hostOnly &&
    Object.keys(previous.targets).some((target) => target !== hostTarget)
  )
    throw new Error(
      `Execd ${legacy ? "protocol" : "source"} changed with a staged cross target; rerun without --host-only.`,
    );
  const preserved = sameSource ? { ...previous.targets } : {};
  const rebuild = ordered.filter(
    ({ target }) => (!hostOnly || target === hostTarget) && !preserved[target],
  );
  if (sameSource && previous.targets[hostTarget])
    hello(run, readExecdArtifact(root, hostTarget).path, hostArch, hostPlatform);
  if (!rebuild.length) {
    if (nativeLauncherSourceFingerprint(sourceRoot, "execd") !== sourceSha256)
      throw new Error("Execd inputs changed during preparation; rerun.");
    return previous;
  }
  const builds = launcherBuilds({
    repoRoot: sourceRoot,
    name: "prepare-execd",
    sourceSha256,
    enabled: hostOnly && run === execFileSync,
  });
  const compiledName = (target) =>
    target.startsWith("win32-") ? "poracode-execd.exe" : "poracode-execd";
  const runBuild = (gateEnv = {}) =>
    withTemporaryCargoTarget(sourceRoot, "execd-build-", (temporaryDirectory) => {
      // Resolve Windows short names before comparing compiler output custody.
      const buildDirectory = realpathSync.native(temporaryDirectory);
      const cargoEnvBase = {
        ...nativeCargoEnv({ ...process.env, ...gateEnv }),
        CARGO_BUILD_BUILD_DIR: buildDirectory,
      };
      const built = {};
      for (const { target, triple } of rebuild) {
        try {
          const compiled = join(buildDirectory, triple, "launcher", compiledName(target));
          if (!builds.restore(target, compiled)) {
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
                // Keep the Linux ELF executable inside the artifact budget without
                // changing the profile shared by other launchers.
                ...(target.startsWith("linux-") ? ["-C", "strip=symbols"] : []),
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
                env: target.startsWith("win32-")
                  ? { ...cargoEnvBase, CARGO_ENCODED_RUSTFLAGS: "-C\x1ftarget-feature=+crt-static" }
                  : cargoEnvBase,
              },
            );
            builds.compiled(target, compiled);
          }
          if (!hasExecdFileCustody(compiled)) throw new Error("Invalid compiler output custody.");
          const bytes = readBoundedRuntimeFileSync(compiled, EXECD_MAX_BYTES);
          if (
            target.startsWith("win32-") &&
            !isWindowsGuiExecutable(bytes, target, EXECD_MAX_BYTES)
          )
            throw new Error("Compiler output is not the selected native GUI executable.");
          // A cross target can only be checked structurally here; its declared
          // versions are not evidence of a native handshake on that target.
          if (target === hostTarget) hello(run, compiled, hostArch, target.split("-")[0]);
          built[target] = bytes;
        } catch (error) {
          // A prior target may never be silently orphaned by a new generation.
          if (target === hostTarget || (previous?.targets[target] && !sameSource)) throw error;
          process.stderr.write(`[prepare-execd] Skipping optional ${target}: ${error.message}.\n`);
        }
      }
      if (nativeLauncherSourceFingerprint(sourceRoot, "execd") !== sourceSha256)
        throw new Error("Execd inputs changed during the build; rerun preparation.");
      builds.share(Object.keys(built));
      const manifest = execdManifestSchema.parse({
        formatVersion: EXECD_MANIFEST_VERSION,
        protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
        helperVersion: EXECD_SERVICE_HELPER_VERSION,
        sourceSha256,
        targets: {
          ...preserved,
          ...Object.fromEntries(
            Object.entries(built).map(([target, bytes]) => [
              target,
              {
                relativePath: `${target}/${targetFilename(target)}`,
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
        if (!target.startsWith("win32-")) chmodSync(pendingArtifact(root, target), 0o755);
      }
      for (const target of Object.keys(built))
        rename(pendingArtifact(root, target), join(root, target, targetFilename(target)));
      rename(pendingManifest, manifestPath);
      return manifest;
    });
  // Restoring a shared build needs no compiler, so it takes no build slot.
  const restorable = rebuild.every(({ target }) => builds.has(target, compiledName(target)));
  return run === execFileSync && !restorable
    ? withNativeBuildGateSync(runBuild, { command: "prepare-execd", cwd: sourceRoot })
    : runBuild();
}

if (
  process.argv[1] &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  const args = process.argv.slice(2);
  const ifSupported = args[0] === "--if-supported";
  if (ifSupported) args.shift();
  let hostOnly = false;
  if (args[0] === "--host-only") {
    hostOnly = true;
    args.shift();
  } else if (process.env.PORACODE_EXECD_HOST_ONLY === "1") {
    hostOnly = true;
  }
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--out-dir" || !args[1]))
    throw new Error("Usage: prepare-execd.mjs [--if-supported] [--host-only] [--out-dir PATH]");
  process.stdout.write(
    `${JSON.stringify(prepareExecd({ ifSupported, hostOnly, ...(args.length ? { outDir: resolve(args[1]) } : {}) }))}\n`,
  );
}
