import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { readBoundedRuntimeFileSync } from "../shared/readBoundedRuntimeFile.ts";
import { hasExecdFileCustody } from "../shared/execdArtifact.ts";

/** Links the Windows icon and version block into every launcher. */
const windowsResourceSourceDirectory = "native/crates/poracode-winres";

export const execdSourceDirectories = [
  "native/execd",
  "native/crates/poracode-framing",
  "native/crates/poracode-terminal",
  windowsResourceSourceDirectory,
] as const;

/** Inputs that determine a workspace-built launcher, including its build driver. */
export function nativeLauncherSourceFiles(
  root: string,
  name: "pty-job-owner" | "server-service-launcher" | "execd",
) {
  const files = [
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "scripts/lib/native-helper-prepare.mjs",
    "src/build/nativeLauncherIdentity.ts",
    name === "server-service-launcher"
      ? "scripts/prepare-service-launcher.mjs"
      : `scripts/prepare-${name}.mjs`,
    ...(name === "execd"
      ? [
          "src/shared/contracts/execd.ts",
          "src/shared/contracts/execdArtifact.ts",
          "src/shared/execdArtifact.ts",
          "src/shared/readBoundedRuntimeFile.ts",
          "src/shared/runtimeResourceInventory.ts",
          "src/shared/windowsGuiExecutable.ts",
        ]
      : []),
  ].map((path) => resolve(root, path));
  const config = resolve(root, "native/.cargo/config.toml");
  if (existsSync(config)) files.push(config);
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "target" && entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error(`Native launcher input is not a regular file: ${path}`);
    }
  };
  if (name === "execd") {
    for (const directory of execdSourceDirectories) visit(resolve(root, directory));
  } else {
    visit(resolve(root, "native", name));
    visit(resolve(root, windowsResourceSourceDirectory));
  }
  if (name === "execd")
    for (const file of files)
      if (!hasExecdFileCustody(file))
        throw new Error(`Execd source input has invalid custody: ${file}`);
  return files.sort();
}

function launcherReleaseChannel(env: NodeJS.ProcessEnv = process.env): "nightly" | "stable" {
  const raw = env.PORACODE_RELEASE_CHANNEL?.trim() || env.PORACODE_CHANNEL?.trim() || "";
  return raw.toLowerCase() === "nightly" ? "nightly" : "stable";
}

export function nativeLauncherSourceFingerprint(
  root: string,
  name: "pty-job-owner" | "server-service-launcher" | "execd",
  env: NodeJS.ProcessEnv = process.env,
) {
  const digest = createHash("sha256");
  digest.update(`${JSON.stringify(["PORACODE_RELEASE_CHANNEL", launcherReleaseChannel(env)])}\n`);
  for (const file of nativeLauncherSourceFiles(root, name)) {
    if (!lstatSync(file).isFile())
      throw new Error(`Native launcher input is not a regular file: ${file}`);
    const bytes = readBoundedRuntimeFileSync(file, 8 * 1024 * 1024);
    digest.update(
      `${JSON.stringify([relative(root, file).split(sep).join("/"), createHash("sha256").update(bytes).digest("hex")])}\n`,
    );
  }
  return digest.digest("hex");
}
