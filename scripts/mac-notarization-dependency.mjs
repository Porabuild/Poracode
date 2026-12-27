import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import blood from "../build/blood-helpers.cjs";
import { verifySignature } from "./sign-mac-execd.mjs";

// 3.1.2 fixes stapling retries without changing signed artifact formats.
// https://github.com/electron/notarize/releases/tag/v3.1.2
export const MAC_NOTARIZE_VERSION = "3.1.2";

export function verifyMacNotarizationDependency(stageRoot) {
  const stageRequire = createRequire(join(stageRoot, "package.json"));
  const builderRequire = createRequire(stageRequire.resolve("electron-builder"));
  const appBuilderRequire = createRequire(builderRequire.resolve("app-builder-lib"));
  const notarizeEntry = appBuilderRequire.resolve("@electron/notarize");
  const notarizePackage = JSON.parse(
    readFileSync(join(dirname(notarizeEntry), "..", "package.json"), "utf8"),
  );
  if (
    notarizePackage.name !== "@electron/notarize" ||
    notarizePackage.version !== MAC_NOTARIZE_VERSION
  ) {
    throw new Error(
      `macOS packaging requires @electron/notarize@${MAC_NOTARIZE_VERSION}; ` +
        `electron-builder resolved ${notarizePackage.name}@${notarizePackage.version}`,
    );
  }
  return notarizePackage.version;
}

// Verify the exact nested code in both the application and the updater ZIP.
// A successful stapling step alone cannot detect an omitted helper.
export function verifyMacBloodSignatures(root, arches, team) {
  if (!team) throw new Error("Missing Apple team for Blood release verification");
  for (const path of blood.verifyBlood(root, "darwin", arches)) {
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--all-architectures", path]);
    for (const arch of execFileSync("lipo", ["-archs", path], { encoding: "utf8" })
      .trim()
      .split(/\s+/u)) {
      const details = spawnSync(
        "/usr/bin/codesign",
        ["--display", "--verbose=4", "--arch", arch, path],
        { encoding: "utf8" },
      );
      if (details.status !== 0) throw new Error("Cannot inspect Blood signature");
      verifySignature(details.stderr, team);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  verifyMacBloodSignatures(process.argv[2], process.argv.slice(3), process.env.APPLE_TEAM_ID);
