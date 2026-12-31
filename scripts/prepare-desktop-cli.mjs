import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DESKTOP_CLI_MANIFEST_VERSION,
  desktopCliCommandName,
  desktopCliExecutableName,
  desktopCliProgram,
  validateDesktopManifest,
} from "../packages/poracode-cli/lib/desktopBundle.mjs";

const MOVED =
  "Poracode desktop has moved or been removed. Open or reinstall the selected desktop release to repair its command.";

function windowsLauncher(program) {
  const path = `"%~dp0..\\${program.replaceAll("/", "\\")}"`;
  return [
    "@echo off",
    "rem poracode-desktop-cli-v2",
    `if not exist ${path} (`,
    `  echo ${MOVED} 1>&2`,
    "  exit /b 127",
    ")",
    "rem The failed goto ends batch processing before the program starts, so",
    "rem cmd.exe never rereads this file: an update can replace it meanwhile.",
    `goto #_undefined_# 2>NUL || title %COMSPEC% & ${path} %*`,
    "",
  ].join("\r\n");
}

function posixLauncher(program) {
  return [
    "#!/bin/sh",
    "# poracode-desktop-cli-v2",
    "self=$0",
    "hops=0",
    'while [ -L "$self" ]; do',
    '  [ "$hops" -lt 16 ] || { echo "Poracode command link loop." >&2; exit 1; }',
    '  target=$(readlink "$self") || exit 1',
    '  case "$target" in /*) self=$target ;; *) self=$(dirname "$self")/$target ;; esac',
    "  hops=$((hops + 1))",
    "done",
    'resources=$(CDPATH= cd -P "$(dirname "$self")/.." && pwd) || exit 1',
    `program="$resources/${program}"`,
    'if [ ! -x "$program" ]; then',
    `  echo "${MOVED}" >&2`,
    "  exit 127",
    "fi",
    'exec "$program" "$@"',
    "",
  ].join("\n");
}

/** Stage the terminal command of one desktop package beside its native program. */
export function prepareDesktopCli({ stageRoot, appVersion, platform, arch }) {
  const program = desktopCliProgram(platform, arch);
  const programPath = join(stageRoot, "resources", ...program.split("/"));
  const info = lstatSync(programPath, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0)
    throw new Error(
      `Desktop packaging requires the native CLI program at resources/${program}. Run node scripts/prepare-cli.mjs first.`,
    );
  // The manifest of the terminal UI is the trust root of its download. Without
  // one the command says that the terminal UI is not available.
  const tuiManifestPath = join(stageRoot, "resources", "tui", "manifest.json");
  const includeTuiManifest = existsSync(tuiManifestPath);
  if (includeTuiManifest && JSON.parse(readFileSync(tuiManifestPath, "utf8"))?.formatVersion !== 1)
    throw new Error(`Invalid TUI manifest at ${tuiManifestPath}`);
  const helperDir = join(stageRoot, "resources", "desktop-cli");
  return {
    helperDir,
    includeTuiManifest,
    writeManifest({ channel, executableName }) {
      if (!["stable", "nightly"].includes(channel) || !desktopCliExecutableName(executableName))
        throw new Error("Desktop CLI staging requires a channel and an executable basename.");
      const commandName = desktopCliCommandName(channel);
      const windows = platform === "win32";
      const launcher = windows ? windowsLauncher(program) : posixLauncher(program);
      const launcherName = `${commandName}${windows ? ".cmd" : ""}`;
      const sha256 = createHash("sha256").update(launcher).digest("hex");
      const manifest = {
        formatVersion: DESKTOP_CLI_MANIFEST_VERSION,
        runtime: "native",
        platform,
        channel,
        commandName,
        appVersion,
        executableName,
        program,
        files: [
          { path: `desktop-cli/${launcherName}`, bytes: Buffer.byteLength(launcher), sha256 },
        ],
      };
      validateDesktopManifest(manifest);
      // Resources of an earlier local build may still hold the Node command.
      rmSync(helperDir, { recursive: true, force: true });
      mkdirSync(helperDir, { recursive: true });
      writeFileSync(join(helperDir, launcherName), launcher);
      if (!windows) chmodSync(join(helperDir, launcherName), 0o755);
      writeFileSync(join(helperDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
      if (windows) {
        const buildDir = join(stageRoot, "build");
        mkdirSync(buildDir, { recursive: true });
        writeFileSync(
          join(buildDir, "desktop-cli-config.nsh"),
          [
            `!define PORACODE_CLI_CHANNEL "${channel}"`,
            `!define PORACODE_CLI_COMMAND "${commandName}"`,
            `!define PORACODE_CLI_LAUNCHER_SHA256 "${sha256}"`,
            "",
          ].join("\n"),
        );
      }
      return manifest;
    },
  };
}
