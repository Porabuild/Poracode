#!/usr/bin/env node

// Batches Rust workspace helper builds into one Cargo invocation per target
// triple (grouped by CRT linkage on Windows MSVC) so CI builds share one
// dependency graph and never re-link sequentially per binary.

import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NATIVE_HELPER_TARGETS,
  builtBinary,
  cargoBuildEnv,
  cargoTargetDirectory,
  copyBuiltBinary,
  helperBinaries,
  hostdScriptInputs,
  isMain,
  nativeCargoEnv,
  nativeSourceFingerprint,
  recordFreshness,
  resolveCargoProfile,
  run,
  withNativeBuildGateSync,
} from "./lib/native-helper-prepare.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const PREBUILD_HELPER_SPECS = {
  "poracode-credstore": {
    packageName: "poracode-credstore",
    binaryName: "poracode-credstore",
    scriptName: "prepare-credstore",
    resourcesRelDir: "resources/credstore",
    crtStaticOnWinMsvc: false,
  },
  "poracode-hostdb-writer": {
    packageName: "poracode-hostdb-writer",
    binaryName: "poracode-hostdb-writer",
    scriptName: "prepare-hostdb-writer",
    resourcesRelDir: "resources/hostdb-writer",
    crtStaticOnWinMsvc: true,
  },
  "poracode-hostd": {
    packageName: "poracode-hostd",
    binaryName: "poracode-hostd",
    scriptName: "prepare-hostd",
    resourcesRelDir: "resources/hostd",
    crtStaticOnWinMsvc: true,
  },
  "poracode-chrome-native-host": {
    packageName: "poracode-chrome-native-host",
    binaryName: "poracode-chrome-native-host",
    scriptName: "prepare-chrome-native-host",
    resourcesRelDir: "resources/chrome-native-host",
    crtStaticOnWinMsvc: false,
  },
  "poracode-usage-scanner": {
    packageName: "poracode-usage-scanner",
    binaryName: "poracode-usage-scanner",
    scriptName: "prepare-usage-scanner",
    resourcesRelDir: "resources/wsl-helpers/usage-scanner",
    crtStaticOnWinMsvc: true,
  },
  "poracode-hook": {
    packageName: "poracode-hook",
    binaryName: "poracode-hook",
    scriptName: "prepare-hook",
    resourcesRelDir: "resources/wsl-helpers/hook",
    crtStaticOnWinMsvc: false,
  },
  "poracode-computer-use": {
    packageName: "poracode-computer-use",
    binaryName: "poracode-computer-use",
    scriptName: "prepare-computer-use-helper",
    resourcesRelDir: "resources/computer-use-helper",
    crtStaticOnWinMsvc: true,
  },
  "poracode-mcp-relay": {
    packageName: "poracode-mcp-relay",
    binaryName: "poracode-mcp-relay",
    scriptName: "prepare-mcp-relay",
    resourcesRelDir: "resources/wsl-helpers/mcp-relay",
    crtStaticOnWinMsvc: true,
  },
  "poracode-git-helper": {
    packageName: "poracode-git-helper",
    binaryName: "poracode-git-helper",
    scriptName: "prepare-git-helper",
    resourcesRelDir: "resources/wsl-helpers/git-helper",
    crtStaticOnWinMsvc: true,
  },
  "poracode-cli": {
    packageName: "poracode-cli",
    binaryName: "poracode-cli",
    scriptName: "prepare-cli",
    resourcesRelDir: "resources/cli",
    crtStaticOnWinMsvc: true,
  },
  "poracode-relay": {
    packageName: "poracode-relay",
    binaryName: "poracode-relay",
    scriptName: "prepare-relay",
    resourcesRelDir: "resources/relay",
    crtStaticOnWinMsvc: false,
  },
  "poracode-forge-http": {
    packageName: "poracode-forge-http",
    binaryName: "poracode-forge-http",
    scriptName: "prepare-forge-http",
    resourcesRelDir: "resources/wsl-helpers/forge-http",
    crtStaticOnWinMsvc: false,
  },
};

const DESKTOP_WIN_HELPERS = [
  "poracode-credstore",
  "poracode-hostdb-writer",
  "poracode-hostd",
  "poracode-chrome-native-host",
  "poracode-usage-scanner",
  "poracode-hook",
  "poracode-computer-use",
  "poracode-mcp-relay",
  "poracode-git-helper",
];

const SERVER_LINUX_ARM64_HELPERS = [
  "poracode-credstore",
  "poracode-hostdb-writer",
  "poracode-hostd",
  "poracode-cli",
  "poracode-relay",
  "poracode-usage-scanner",
  "poracode-hook",
  "poracode-chrome-native-host",
  "poracode-mcp-relay",
  "poracode-git-helper",
];

export const PREBUILD_PACKAGE_SETS = {
  "desktop-win-x64": DESKTOP_WIN_HELPERS,
  "win-arm64-helpers": DESKTOP_WIN_HELPERS,
  "desktop-mac": DESKTOP_WIN_HELPERS,
  "desktop-linux": [...DESKTOP_WIN_HELPERS, "poracode-forge-http"],
  "server-linux-arm64": SERVER_LINUX_ARM64_HELPERS,
  "server-host": [...SERVER_LINUX_ARM64_HELPERS, "poracode-computer-use"],
};

export function resolvePackageSet(setName) {
  const names = PREBUILD_PACKAGE_SETS[setName];
  if (!names) {
    throw new Error(
      `Unknown prebuild package set "${setName}". Expected one of: ${Object.keys(PREBUILD_PACKAGE_SETS).join(", ")}.`,
    );
  }
  return names.map((name) => {
    const spec = PREBUILD_HELPER_SPECS[name];
    if (!spec) throw new Error(`Missing helper spec for package ${name}`);
    return spec;
  });
}

export function triplePlatformAndArch(triple) {
  const arch = triple.startsWith("aarch64-")
    ? "arm64"
    : triple.startsWith("x86_64-")
      ? "x64"
      : null;
  const platform = triple.includes("-windows-")
    ? "win"
    : triple.includes("-apple-darwin")
      ? "mac"
      : triple.includes("-linux-")
        ? "linux"
        : null;
  if (!arch || !platform) {
    throw new Error(`Unsupported target triple for prebuild: ${triple}`);
  }
  return { platform, arch };
}

/**
 * Group packages so every Cargo invocation matches the crate-local
 * `.cargo/config.toml` rustflags used by the individual `prepare-*.mjs` scripts.
 */
export function buildCargoGroups(specs, triple) {
  if (!triple.endsWith("-windows-msvc")) {
    return [{ configPath: null, specs: [...specs] }];
  }
  const crtStatic = specs.filter((spec) => spec.crtStaticOnWinMsvc);
  const defaultCrt = specs.filter((spec) => !spec.crtStaticOnWinMsvc);
  const groups = [];
  if (crtStatic.length > 0) {
    groups.push({ configPath: "hostd/.cargo/config.toml", specs: crtStatic });
  }
  if (defaultCrt.length > 0) {
    groups.push({ configPath: null, specs: defaultCrt });
  }
  return groups;
}

export function parseArgs(argv) {
  const options = {
    set: null,
    targets: [],
    profile: null,
    exportDir: null,
    stageFrom: null,
    stageTargetId: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const readVal = (flag) => {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      index += 1;
      return value;
    };
    if (arg === "--set") options.set = readVal(arg);
    else if (arg.startsWith("--set=")) options.set = arg.slice("--set=".length);
    else if (arg === "--target") options.targets.push(readVal(arg));
    else if (arg.startsWith("--target=")) options.targets.push(arg.slice("--target=".length));
    else if (arg === "--targets") {
      options.targets.push(
        ...readVal(arg)
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--targets=")) {
      options.targets.push(
        ...arg
          .slice("--targets=".length)
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      );
    } else if (arg === "--profile") options.profile = readVal(arg);
    else if (arg.startsWith("--profile=")) options.profile = arg.slice("--profile=".length);
    else if (arg === "--export-dir") options.exportDir = readVal(arg);
    else if (arg.startsWith("--export-dir=")) options.exportDir = arg.slice("--export-dir=".length);
    else if (arg === "--stage-from") options.stageFrom = readVal(arg);
    else if (arg.startsWith("--stage-from=")) options.stageFrom = arg.slice("--stage-from=".length);
    else if (arg === "--stage-target-id") options.stageTargetId = readVal(arg);
    else if (arg.startsWith("--stage-target-id=")) {
      options.stageTargetId = arg.slice("--stage-target-id=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

export function stagePrebuiltBinaries({
  repoRoot = defaultRepoRoot,
  specs,
  stageFrom,
  stageTargetId,
  profile,
  targetDirectory,
  macHostArchOnly = false,
}) {
  if (!stageTargetId) {
    throw new Error("--stage-target-id is required with --stage-from");
  }
  const sourceDir = resolve(repoRoot, stageFrom);
  const nativeRoot = join(repoRoot, "native");
  const prepareDriverPath = join(repoRoot, "scripts", "lib", "native-helper-prepare.mjs");
  const ext = stageTargetId.startsWith("win32-") ? ".exe" : "";

  for (const spec of specs) {
    const files = helperBinaries(spec.binaryName, stageTargetId).map((binary) => binary + ext);
    for (const file of files) {
      const source = join(sourceDir, file);
      if (!existsSync(source) || !statSync(source).isFile() || statSync(source).size === 0) {
        throw new Error(`Missing or empty prebuilt binary ${source}`);
      }
    }
    const fingerprint = nativeSourceFingerprint(
      nativeRoot,
      [
        prepareDriverPath,
        join(repoRoot, "scripts", `${spec.scriptName}.mjs`),
        ...(spec.packageName === "poracode-hostd" ? hostdScriptInputs(repoRoot) : []),
      ],
      targetDirectory,
    );
    for (const fileName of files) {
      const destination = join(repoRoot, spec.resourcesRelDir, stageTargetId, fileName);
      copyBuiltBinary(join(sourceDir, fileName), destination);
      recordFreshness(destination, fingerprint, targetDirectory, profile, { macHostArchOnly });
      console.log(`[prebuild-native-workspace] staged ${fileName} -> ${destination}`);
    }
  }
}

export function runPrebuild(options, { repoRoot = defaultRepoRoot, env = process.env } = {}) {
  if (!options.set) {
    throw new Error("--set <name> is required");
  }
  const specs = resolvePackageSet(options.set);
  const profile = options.profile
    ? resolveCargoProfile(options.profile, { PORACODE_NATIVE_CARGO_PROFILE: options.profile })
    : resolveCargoProfile("release", env);
  const nativeRoot = join(repoRoot, "native");
  const targetDirectory = cargoTargetDirectory(nativeRoot);

  if (options.stageFrom) {
    stagePrebuiltBinaries({
      repoRoot,
      specs,
      stageFrom: options.stageFrom,
      stageTargetId: options.stageTargetId,
      profile,
      targetDirectory,
    });
    return;
  }

  if (options.targets.length === 0) {
    throw new Error("At least one --target <triple> is required when building");
  }
  if (options.exportDir && options.targets.length !== 1) {
    throw new Error("--export-dir requires a single --target");
  }

  withNativeBuildGateSync(
    (gateEnv) => {
      const gatedEnv = nativeCargoEnv({ ...env, ...gateEnv });
      for (const triple of options.targets) {
        const { platform, arch } = triplePlatformAndArch(triple);
        run(nativeRoot, "rustup", ["target", "add", triple]);
        const buildEnv = cargoBuildEnv(platform, { arch, triple }, gatedEnv);
        const groups = buildCargoGroups(specs, triple);
        for (const group of groups) {
          const args = [
            "build",
            "--profile",
            profile,
            "--locked",
            "--target",
            triple,
            ...(group.configPath ? ["--config", group.configPath] : []),
            ...(platform === "win" &&
            group.specs.some((spec) => spec.packageName === "poracode-hostd")
              ? ["--features", "poracode-hostd/windows-desktop"]
              : []),
            ...group.specs.flatMap((spec) => ["--package", spec.packageName]),
          ];
          console.log(
            `[prebuild-native-workspace] ${triple} (${profile}): building ${group.specs.map((s) => s.packageName).join(", ")}`,
          );
          run(nativeRoot, "cargo", args, { env: buildEnv });
        }

        // Per-crate builds resolve different Cargo features and recompile the batch.
        // Fast qualification stages this job's binaries before prepare runs --hello.
        if (
          options.set === "server-host" &&
          profile === "ci-release" &&
          options.targets.length === 1
        ) {
          stagePrebuiltBinaries({
            repoRoot,
            specs,
            stageFrom: join(targetDirectory, triple, profile),
            stageTargetId:
              platform === "mac"
                ? "darwin-universal"
                : NATIVE_HELPER_TARGETS[platform].find((target) => target.triple === triple)?.id,
            profile,
            targetDirectory,
            macHostArchOnly: platform === "mac",
          });
        }

        if (options.exportDir) {
          const exportRoot = resolve(repoRoot, options.exportDir);
          mkdirSync(exportRoot, { recursive: true });
          const ext = platform === "win" ? ".exe" : "";
          const id = platform === "win" ? `win32-${arch}` : platform;
          const binaries = specs.flatMap((spec) => helperBinaries(spec.binaryName, id));
          for (const binary of binaries) {
            const source = builtBinary(targetDirectory, triple, profile, binary, ext);
            const dest = join(exportRoot, `${binary}${ext}`);
            mkdirSync(dirname(dest), { recursive: true });
            copyBuiltBinary(source, dest);
          }
          console.log(
            `[prebuild-native-workspace] exported ${binaries.length} binaries -> ${exportRoot}`,
          );
        }
      }
    },
    { command: `prebuild-native-workspace (${options.set})`, cwd: repoRoot, env },
  );
}

if (isMain(import.meta.url)) {
  try {
    runPrebuild(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(
      `[prebuild-native-workspace] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
