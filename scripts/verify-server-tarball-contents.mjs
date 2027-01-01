#!/usr/bin/env node
import blood from "../build/blood-helpers.cjs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SIDECAR_RUNTIME_PACKAGES } from "./assemble-server-tarball.mjs";
import { readServerNativeOverlay } from "./server-native-overlay.mjs";
import { resolveTar, tarCommand } from "./server-host-tools.mjs";

export function requiredServerTarballMembers(overlayRoot, targets, env = process.env) {
  const overlay = readServerNativeOverlay(overlayRoot);
  if (!overlay || !Array.isArray(overlay.targets)) {
    throw new Error("native-overlay/overlay.json carries no staged targets.");
  }

  const required = new Set([
    "npm-shrinkwrap.json",
    "lib/sidecarEntry.cjs",
    ...Object.entries(SIDECAR_RUNTIME_PACKAGES).flatMap(([name, files]) =>
      files.map((file) => `lib/node_modules/${name}/${file}`),
    ),
    "renderer/index.html",
    "native-overlay/overlay.json",
    "resources/wsl-helpers/pi-mcp-extension.mjs",
  ]);
  const advertised = new Set(
    overlay.targets.map((candidate) => (typeof candidate === "string" ? candidate : candidate.dir)),
  );
  for (const target of targets) {
    if (target.startsWith("win32-")) {
      required.add("resources/service-launcher/manifest.json");
      required.add(`resources/service-launcher/${target}/service-launcher-v1.exe`);
      required.add("resources/pty-job-owner/manifest.json");
      required.add(`resources/pty-job-owner/${target}/poracode-pty-job-owner.exe`);
    }
    required.add("resources/execd/manifest.json");
    required.add(`resources/execd/${target}/execd-v1${target.startsWith("win32-") ? ".exe" : ""}`);

    // Host helpers carry one native target per machine: macOS stages a single
    // universal binary, and Linux musl variants reuse the linux-<arch> build.
    const helperTarget = helperTargetId(target);
    const helperExtension = target.startsWith("win32-") ? ".exe" : "";
    required.add("resources/credstore/manifest.json");
    required.add(`resources/credstore/${helperTarget}/poracode-credstore${helperExtension}`);
    required.add("resources/hostd/manifest.json");
    required.add(`resources/hostd/${helperTarget}/poracode-hostd${helperExtension}`);
    required.add("resources/cli/manifest.json");
    required.add(`resources/cli/${helperTarget}/poracode-cli${helperExtension}`);
    required.add("resources/relay/manifest.json");
    required.add(`resources/relay/${helperTarget}/poracode-relay${helperExtension}`);

    required.add("resources/wsl-helpers/usage-scanner/manifest.json");
    required.add(
      `resources/wsl-helpers/usage-scanner/${helperTarget}/poracode-usage-scanner${helperExtension}`,
    );

    required.add("resources/wsl-helpers/hook/manifest.json");
    required.add(`resources/wsl-helpers/hook/${helperTarget}/poracode-hook${helperExtension}`);

    required.add("resources/wsl-helpers/mcp-relay/manifest.json");
    required.add(
      `resources/wsl-helpers/mcp-relay/${helperTarget}/poracode-mcp-relay${helperExtension}`,
    );

    required.add("resources/wsl-helpers/git-helper/manifest.json");
    required.add(
      `resources/wsl-helpers/git-helper/${helperTarget}/poracode-git-helper${helperExtension}`,
    );

    required.add("resources/chrome-native-host/manifest.json");
    required.add(
      `resources/chrome-native-host/${helperTarget}/poracode-chrome-native-host${helperExtension}`,
    );

    required.add("resources/hostdb-writer/manifest.json");
    required.add(
      `resources/hostdb-writer/${helperTarget}/poracode-hostdb-writer${helperExtension}`,
    );

    const [platform, arch] = target.replace(/^linuxmusl-/u, "linux-").split("-");
    if (blood.includeBlood(env, platform, arch)) {
      // The Linux server stages the Rust GUI driver for its build host
      // only. Dual-CPU archives still require both verified Blood drivers.
      if (
        platform !== "linux" ||
        arch !== "arm64" ||
        !targets.some((id) => /^linux(?:musl)?-x64$/u.test(id))
      ) {
        required.add("resources/computer-use-helper/manifest.json");
        required.add(
          `resources/computer-use-helper/${helperTarget}/poracode-computer-use${helperExtension}`,
        );
      }
      // A Windows server also installs the programs for its WSL distributions.
      for (const { dir, files } of blood.layout(platform, [arch], platform === "win32")) {
        required.add(`resources/blood-helpers/${dir}/manifest.json`);
        for (const { target: folder, filename } of files)
          required.add(`resources/blood-helpers/${dir}/${folder}/${filename}`);
      }
    }
    if (!advertised.has(target)) throw new Error(`native overlay does not advertise ${target}`);
  }
  return [...required].sort();
}

function helperTargetId(target) {
  if (target.startsWith("darwin-")) return "darwin-universal";
  if (target.startsWith("linuxmusl-")) return `linux-${target.slice("linuxmusl-".length)}`;
  return target;
}

export function verifyServerTarballContents({ tarball, overlayRoot, targets }) {
  const members = new Set(
    execFileSync(...tarCommand(resolveTar(), ["-tzf", tarball]), {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((entry) => entry.replace(/^\.\//u, "").replace(/\/$/u, "")),
  );
  const missing = requiredServerTarballMembers(overlayRoot, targets).filter(
    (required) => !members.has(required),
  );
  if (missing.length > 0) {
    throw new Error(`server tarball is missing required member(s): ${missing.join(", ")}`);
  }
}

function parseArgs(argv) {
  let tarball;
  let overlayRoot;
  const targets = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--tarball") tarball = argv[++index];
    else if (argument === "--overlay-root") overlayRoot = argv[++index];
    else if (argument === "--target") targets.push(argv[++index]);
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (!tarball || !overlayRoot || targets.length === 0 || targets.some((target) => !target)) {
    throw new Error(
      "usage: verify-server-tarball-contents --tarball <path> --overlay-root <path> --target <platform-arch> [...]",
    );
  }
  return { tarball, overlayRoot, targets };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  verifyServerTarballContents(parseArgs(process.argv.slice(2)));
}
