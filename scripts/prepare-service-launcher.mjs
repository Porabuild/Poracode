import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeLauncherSourceFingerprint } from "../src/build/nativeLauncherIdentity.ts";
import {
  SERVICE_LAUNCHER_FILENAME,
  SERVICE_LAUNCHER_MANIFEST_VERSION,
  SERVICE_LAUNCHER_MAX_BYTES,
  SERVICE_LAUNCHER_PROTOCOL_VERSION,
  SERVICE_LAUNCHER_VERSION,
  serviceLauncherManifestSchema,
} from "../src/shared/contracts/serverServiceLauncher.ts";
import { readBoundedRuntimeFileSync } from "../src/shared/readBoundedRuntimeFile.ts";
import { isWindowsGuiExecutable } from "../src/shared/windowsGuiExecutable.ts";
import {
  launcherBuilds,
  nativeCargoEnv,
  withNativeBuildGateSync,
  withTemporaryCargoTarget,
} from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function prepareServiceLauncher({
  outDir = join(repoRoot, "resources", "service-launcher"),
  run = execFileSync,
  publish = renameSync,
  shared = false,
} = {}) {
  const architecture = process.arch;
  if (process.platform !== "win32" || !["x64", "arm64"].includes(architecture))
    throw new Error(
      "Build the service launcher on native Windows for x64 or arm64; no target is downloaded implicitly.",
    );
  const workspace = join(repoRoot, "native");
  const sourceSha256 = nativeLauncherSourceFingerprint(repoRoot, "server-service-launcher");
  const target = `win32-${architecture}`;
  const directory = join(resolve(outDir), target);
  const manifestPath = join(resolve(outDir), "manifest.json");
  if (existsSync(manifestPath)) {
    if (!lstatSync(manifestPath).isFile())
      throw new Error("Preserve the non-file launcher manifest.");
    serviceLauncherManifestSchema.parse(
      JSON.parse(readBoundedRuntimeFileSync(manifestPath, 16_384).toString("utf8")),
    );
  }
  mkdirSync(directory, { recursive: true });
  const pending = join(directory, `${SERVICE_LAUNCHER_FILENAME}.pending.exe`);
  if (existsSync(pending))
    throw new Error("A partial launcher build exists; preserve and inspect it.");
  const pendingManifest = `${manifestPath}.pending`;
  if (existsSync(pendingManifest))
    throw new Error("A partial launcher manifest exists; preserve and inspect it.");
  const triple = architecture === "x64" ? "x86_64-pc-windows-msvc" : "aarch64-pc-windows-msvc";
  const builds = launcherBuilds({
    repoRoot,
    name: "prepare-service-launcher",
    sourceSha256,
    enabled: shared && run === execFileSync,
  });
  const runBuild = (gateEnv = {}) =>
    withTemporaryCargoTarget(repoRoot, "service-launcher-build-", (buildDirectory) => {
      const cargoEnv = {
        ...nativeCargoEnv({ ...process.env, ...gateEnv }),
        CARGO_BUILD_BUILD_DIR: buildDirectory,
      };
      const compiled = join(buildDirectory, triple, "launcher", "poracode-service-launcher.exe");
      if (!builds.restore(target, compiled)) {
        run(
          "cargo",
          [
            "rustc",
            "--manifest-path",
            join(workspace, "Cargo.toml"),
            "--locked",
            "--package",
            "poracode-service-launcher",
            "--bin",
            "poracode-service-launcher",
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
          { cwd: workspace, env: cargoEnv, windowsHide: true, stdio: "pipe" },
        );
        builds.compiled(target, compiled);
      }
      copyFileSync(compiled, pending, constants.COPYFILE_EXCL);
      const bytes = readBoundedRuntimeFileSync(pending, SERVICE_LAUNCHER_MAX_BYTES);
      if (!isWindowsGuiExecutable(bytes, target, SERVICE_LAUNCHER_MAX_BYTES))
        throw new Error("Compiler output is not the selected native GUI executable.");
      const version = String(
        run(pending, ["--version"], { windowsHide: true, encoding: "utf8" }),
      ).trim();
      if (version !== `poracode-service-launcher ${SERVICE_LAUNCHER_VERSION}`)
        throw new Error("The compiled helper version differs from the declared contract.");
      if (nativeLauncherSourceFingerprint(repoRoot, "server-service-launcher") !== sourceSha256)
        throw new Error("Service launcher inputs changed during the build; rerun preparation.");
      builds.share([target]);
      const manifest = serviceLauncherManifestSchema.parse({
        formatVersion: SERVICE_LAUNCHER_MANIFEST_VERSION,
        protocolVersion: SERVICE_LAUNCHER_PROTOCOL_VERSION,
        helperVersion: SERVICE_LAUNCHER_VERSION,
        sourceSha256,
        targets: {
          [target]: {
            relativePath: `${target}/${SERVICE_LAUNCHER_FILENAME}`,
            bytes: bytes.length,
            sha256: hash(bytes),
          },
        },
      });
      writeFileSync(pendingManifest, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
      publish(pending, join(directory, SERVICE_LAUNCHER_FILENAME));
      publish(pendingManifest, manifestPath);
      return manifest;
    });
  // Restoring a shared build needs no compiler, so it takes no build slot.
  return run === execFileSync && !builds.has(target, "poracode-service-launcher.exe")
    ? withNativeBuildGateSync(runBuild, { command: "prepare-service-launcher", cwd: repoRoot })
    : runBuild();
}

if (
  process.argv[1] &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  const args = process.argv.slice(2);
  const shared = args[0] === "--shared";
  if (shared) args.shift();
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--out-dir" || !args[1]))
    throw new Error("Usage: prepare-service-launcher.mjs [--shared] [--out-dir PATH]");
  process.stdout.write(
    `${JSON.stringify(prepareServiceLauncher({ shared, ...(args.length ? { outDir: resolve(args[1]) } : {}) }))}\n`,
  );
}
