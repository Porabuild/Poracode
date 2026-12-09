import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runtimePlatformKey } from "./server-native-overlay.mjs";

const require = createRequire(import.meta.url);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = join(repoRoot, "dist", "server-native");

// docs/STANDALONE_SERVER.md §3.4: glibc and musl Linux targets are distinguished
// because the prebuild directory names differ (`linux-*` vs `linuxmusl-*`).
const platformKey = runtimePlatformKey();

/** V6 D.2 machine shapes carried in addition to the packaging host's own. */
export const CROSS_TARGETS = ["linux-x64", "linux-arm64", "linuxmusl-x64", "linuxmusl-arm64"];

/** Windows machine shapes; better-sqlite3 publishes both prebuilds. */
export const WIN32_TARGETS = ["win32-x64", "win32-arm64"];

/** The packaging host's own `platform-arch` key (docs/STANDALONE_SERVER.md §3.4). */
export function hostPlatformKey() {
  return platformKey;
}

/**
 * Machine shapes a packaging host can stage beyond its own. Linux hosts stage
 * the D.2 cross targets (built in an emulated container or downloaded);
 * macOS hosts stage the other macOS arch from the modules' own published
 * prebuilds, so one `darwin-arm64`-assembled tarball also covers `darwin-x64`
 * (and vice versa on an Intel runner). The host's own shape is always staged
 * as the host binding, so it never appears here: listing it again would
 * duplicate the overlay entry and demand a `prebuilds/<host>.node` file no
 * cross source provides. Windows hosts stage the other Windows arch from the
 * modules' own published prebuilds.
 */
export function crossTargetsForHost(platform = platformKey, arch = process.arch) {
  const hostTarget = `${platform}-${arch}`;
  if (platform === "darwin") return ["darwin-arm64", "darwin-x64"].filter((t) => t !== hostTarget);
  if (platform === "win32") return WIN32_TARGETS.filter((t) => t !== hostTarget);
  return CROSS_TARGETS.filter((t) => t !== hostTarget);
}

export function parseRequireTargets(argv) {
  const required = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--require-target") {
      const value = argv[++index];
      if (!value) throw new Error("--require-target needs a <platform>-<arch> value");
      required.push(value);
    } else if (argv[index]?.startsWith("--")) {
      throw new Error(`Unknown option: ${argv[index]}`);
    }
  }
  return required;
}

/**
 * V6 D.2: `--require-target` is satisfied only when EVERY staged native module
 * covers the target. Returns the
 * `<module>/<target>` pairs that are missing; the caller fails the build when
 * any are.
 */
export function missingRequiredTargets(requiredTargets, stagedByModule) {
  const missing = [];
  for (const target of requiredTargets) {
    for (const [moduleName, stagedTargets] of Object.entries(stagedByModule)) {
      if (!stagedTargets.includes(target)) missing.push(`${moduleName}/${target}`);
    }
  }
  return missing;
}

/**
 * Stage the better-sqlite3 N-API bindings: the host binding next to the server
 * bundle (`better_sqlite3.node`, load-validated) plus one prebuild per D.2
 * cross target into `better-sqlite3/<target>.node` (the layout
 * `install-server-prefix.mjs` picks up from the tarball's `native-overlay/`).
 * Parameterized (`moduleRoot`/`destinationDir`/`validateBinding`) so tests can
 * stage hermetically. Returns every target the overlay now covers.
 */
export function stageBetterSqlite3({
  requiredTargets = [],
  moduleRoot = dirname(require.resolve("better-sqlite3/package.json")),
  destinationDir = outputDir,
  validateBinding = true,
} = {}) {
  const prebuildDir = join(moduleRoot, "prebuilds");
  const binding = join(prebuildDir, `${platformKey}-${process.arch}.node`);
  const outputFile = join(destinationDir, "better_sqlite3.node");

  // Validate the installed binary before replacing any previous-generation artifact.
  if (validateBinding) {
    const Database = require("better-sqlite3");
    new Database(":memory:", { nativeBinding: binding }).close();
  }
  mkdirSync(destinationDir, { recursive: true });
  copyFileSync(binding, outputFile);

  const hostTarget = `${platformKey}-${process.arch}`;
  const stagedTargets = [hostTarget];
  const targets = [
    {
      platform: platformKey,
      arch: process.arch,
      dir: hostTarget,
      file: "better_sqlite3.node",
      sha256: createHash("sha256").update(readFileSync(outputFile)).digest("hex"),
    },
  ];
  for (const target of crossTargetsForHost(platformKey, process.arch)) {
    const source = join(prebuildDir, `${target}.node`);
    if (!existsSync(source)) {
      const message = `[poracode-server] no better-sqlite3 prebuild for ${target}: checked ${source}.`;
      if (requiredTargets.includes(target)) throw new Error(message);
      console.warn(`[poracode-server] WARNING ${message} The overlay will not cover it.`);
      continue;
    }
    const destDir = join(destinationDir, "better-sqlite3");
    mkdirSync(destDir, { recursive: true });
    const destination = join(destDir, `${target}.node`);
    copyFileSync(source, destination);
    stagedTargets.push(target);
    targets.push({
      platform: target.split("-")[0],
      arch: target.split("-")[1],
      dir: target,
      file: `better-sqlite3/${target}.node`,
      sha256: createHash("sha256").update(readFileSync(destination)).digest("hex"),
    });
    console.log(`[poracode-server] staged better-sqlite3 ${target}.node`);
  }
  // Overlay manifest boundary (.agents/docs/versioning.md): the wrapper
  // version is recorded so an install can refuse bindings staged for another
  // better-sqlite3 version. Older tarballs without this file still apply.
  const modulePackagePath = join(moduleRoot, "package.json");
  const modulePackage = existsSync(modulePackagePath)
    ? JSON.parse(readFileSync(modulePackagePath, "utf8"))
    : undefined;
  mkdirSync(join(destinationDir, "better-sqlite3"), { recursive: true });
  writeFileSync(
    join(destinationDir, "better-sqlite3", "overlay.json"),
    `${JSON.stringify(
      {
        formatVersion: 1,
        package: "better-sqlite3",
        ...(typeof modulePackage?.version === "string" ? { version: modulePackage.version } : {}),
        hostTarget,
        targets,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`[poracode-server] prepared better-sqlite3 N-API binding: ${outputFile}`);
  return stagedTargets;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    const requiredTargets = parseRequireTargets(process.argv.slice(2));
    // Start from a clean overlay: a previous generation's build tree can carry
    // node_modules symlinks that the tarball contract refuses, and stale
    // targets must never ride into a new artifact.
    rmSync(outputDir, { recursive: true, force: true });
    const stagedByModule = {
      "better-sqlite3": stageBetterSqlite3({ requiredTargets }),
    };
    const missing = missingRequiredTargets(requiredTargets, stagedByModule);
    if (missing.length > 0) {
      throw new Error(
        `[poracode-server] required native target(s) were not staged: ${missing.join(", ")}.`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
