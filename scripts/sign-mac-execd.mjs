// Sign both thin Mach-O executables before tsdown computes the runtime
// declaration. electron-builder cannot sign inside the frozen SSH tarball.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import blood from "../build/blood-helpers.cjs";
import { execdResource } from "../src/shared/runtimeResourceInventory.ts";

export function signMacExecd(staging, destination, sign) {
  if (existsSync(destination)) throw new Error("Expected a clean execd release directory");
  const { manifest } = execdResource(staging);
  if (Object.keys(manifest.targets).sort().join(",") !== "darwin-arm64,darwin-x64")
    throw new Error("Release requires both Darwin execd architectures");
  for (const artifact of Object.values(manifest.targets)) {
    const path = join(staging, artifact.relativePath);
    sign(path);
    const bytes = readFileSync(path);
    artifact.bytes = bytes.length;
    artifact.sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  execdResource(staging);
  renameSync(staging, destination);
}

export function verifySignature(details, team) {
  const lines = details.split("\n");
  if (
    !lines.some((line) => line.startsWith("Authority=Developer ID Application:")) ||
    !lines.includes("TeamIdentifier=" + team) ||
    !lines.some((line) => line.startsWith("Timestamp=")) ||
    !/flags=.*\bruntime\b/u.test(details)
  )
    throw new Error("Expected a timestamped, hardened Developer ID signature for the release team");
}

// codesign --display defaults to the host slice. Inspect every architecture
// both immediately after signing and in the final package.
export function verifyMacCodeSignature(path, team, run = spawnSync) {
  const check = (tool, args) => {
    const result = run(tool, args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`Cannot verify ${path} with ${tool} ${args[0]}`);
    return result;
  };
  const codesign = "/usr/bin/codesign";
  check(codesign, ["--verify", "--strict", "--all-architectures", path]);
  const arches = check("lipo", ["-archs", path]).stdout.trim();
  if (!arches) throw new Error("Missing Mach-O architecture");
  for (const arch of arches.split(/\s+/u)) {
    const details = check(codesign, ["--display", "--verbose=4", "--arch", arch, path]);
    verifySignature(details.stderr, team);
  }
}

export function signMacBlood(root, sign) {
  const arches = ["arm64", "x64"];
  for (const path of blood.verifyBlood(root, "darwin", arches)) sign(path);
  blood.verifyBlood(root, "darwin", arches, { refresh: true });
  if (existsSync(join(root, "execd"))) execdResource(join(root, "execd"));
}

async function main() {
  const { CSC_LINK: cscLink, CSC_KEY_PASSWORD: cscKeyPassword, APPLE_TEAM_ID: team } = process.env;
  if (process.platform !== "darwin" || !team || !cscLink || !cscKeyPassword)
    throw new Error("macOS release signing credentials are required");
  // Reuse the pinned packager's temporary keychain and certificate handling.
  const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
  const { createKeychain, findIdentity, removeKeychain } = builder(
    "app-builder-lib/out/codeSign/macCodeSign",
  );
  const { TmpDir } = createRequire(builder.resolve("app-builder-lib"))("builder-util");
  const tmpDir = new TmpDir();
  try {
    const { keychainFile } = await createKeychain({
      tmpDir,
      cscLink,
      cscKeyPassword,
      currentDir: process.cwd(),
    });
    try {
      const identity = await findIdentity("Developer ID Application", team, keychainFile);
      if (!identity?.hash) throw new Error("Developer ID Application certificate unavailable");
      const sign = (path) => {
        execFileSync("/usr/bin/codesign", [
          "--force",
          "--keychain",
          keychainFile,
          "--sign",
          identity.hash,
          "--timestamp",
          "--options",
          "runtime",
          path,
        ]);
        verifyMacCodeSignature(path, team);
      };
      if (process.argv.includes("--blood-only"))
        signMacBlood(resolve("resources/blood-helpers"), sign);
      else signMacExecd(resolve("tmp/release-execd"), resolve("resources/execd"), sign);
    } finally {
      await removeKeychain(keychainFile);
    }
  } finally {
    await tmpDir.cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
