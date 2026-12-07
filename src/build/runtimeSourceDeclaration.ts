import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { readBoundedRuntimeFileSync } from "../shared/readBoundedRuntimeFile.ts";
import {
  nativeLauncherSourceFiles,
  nativeLauncherSourceFingerprint,
} from "./nativeLauncherIdentity.ts";
import {
  runtimeDirectoryFiles,
  runtimeResourceIdentity,
  ptyJobOwnerResource,
  execdResource,
  sourceAgentPluginFiles,
} from "../shared/runtimeResourceInventory.ts";

export const runtimeSourceRoots = [
  "src/backend",
  "src/build",
  "src/host",
  "src/main",
  "src/server",
  "src/shared",
  "src/supervisor",
  "packages/agents-usage/src",
];
export const runtimeConfigurationFiles = [
  "tsdown.config.ts",
  "tsconfig.json",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "scripts/prepare-agent-plugins.mjs",
  "scripts/prepare-pty-job-owner.mjs",
  "native/pty-job-owner/main.rs",
  // The one native-overlay implementation and the shared release-install
  // contract it imports are bundled into the server entry
  // (`src/server/serverNativeOverlay.ts` re-exports both), so both are real
  // first-party build inputs and must be declared.
  "scripts/server-native-overlay.mjs",
  "scripts/server-release-install.mjs",
  // server-release-install.mjs resolves tar/npm and links through the shared
  // host tools, so they are bundled with it.
  "scripts/server-host-tools.mjs",
  // These shared CLI modules are bundled by the server and desktop entries.
  "packages/poracode-cli/lib/completion.mjs",
  "packages/poracode-cli/lib/desktopBundle.mjs",
  "packages/poracode-cli/lib/installPaths.mjs",
  "packages/poracode-cli/lib/artifact.mjs",
  "packages/poracode-cli/lib/errors.mjs",
];
const MAX_RUNTIME_INPUT_BYTES = 8 * 1024 * 1024;

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
    .join(",")}}`;
}

export function readRuntimeSourceDeclaration(
  root: string,
  buildOptions: Readonly<Record<string, unknown>>,
) {
  const inputs = new Set<string>();
  const visit = (directory: string): void => {
    const directoryStat = lstatSync(directory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory())
      throw new Error(`Runtime input must be a real directory: ${directory}`);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (
        ["node_modules", "fixtures", "__fixtures__", "__tests__"].includes(entry.name) ||
        /(?:\.test\.|\.test$|testFixtures)/u.test(entry.name)
      )
        continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(`Runtime input cannot be a symbolic link: ${path}`);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        if (/\.(?:[cm]?tsx?|[cm]?js|json)$/u.test(entry.name)) inputs.add(resolve(path));
      } else throw new Error(`Runtime input is not a regular file: ${path}`);
    }
  };
  for (const path of runtimeSourceRoots) visit(join(root, path));
  for (const path of runtimeConfigurationFiles) {
    const absolute = resolve(root, path);
    if (!existsSync(absolute) || !lstatSync(absolute).isFile())
      throw new Error(`Required runtime build input is missing: ${path}`);
    inputs.add(absolute);
  }
  for (const file of nativeLauncherSourceFiles(root, "pty-job-owner")) inputs.add(file);
  for (const file of nativeLauncherSourceFiles(root, "execd")) inputs.add(file);
  const pluginFiles = sourceAgentPluginFiles(join(root, "src/supervisor/agents"));
  const bundledFiles = runtimeDirectoryFiles(join(root, "resources/plugins"));
  const ptyOwnerRoot = join(root, "resources/pty-job-owner");
  const ptyOwner = existsSync(ptyOwnerRoot) ? ptyJobOwnerResource(ptyOwnerRoot) : undefined;
  const execdRoot = join(root, "resources/execd");
  const execd = existsSync(execdRoot) ? execdResource(execdRoot) : undefined;
  if (
    ptyOwner &&
    ptyOwner.manifest.sourceSha256 !== nativeLauncherSourceFingerprint(root, "pty-job-owner")
  )
    throw new Error(
      "Staged PTY job owner source differs. Rebuild the native helper before the runtime.",
    );
  if (execd && execd.manifest.sourceSha256 !== nativeLauncherSourceFingerprint(root, "execd"))
    throw new Error("Staged execd source differs. Rebuild the native helper before the runtime.");
  for (const file of [
    ...pluginFiles,
    ...bundledFiles,
    ...(ptyOwner?.files ?? []),
    ...(execd?.files ?? []),
  ])
    inputs.add(resolve(file.source));
  const files = [...inputs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash("sha256");
  digest.update(canonical(buildOptions) + "\n");
  for (const file of files) {
    const bytes = readBoundedRuntimeFileSync(file, MAX_RUNTIME_INPUT_BYTES);
    digest.update(
      JSON.stringify([
        relative(root, file).split(sep).join("/"),
        bytes.length,
        createHash("sha256").update(bytes).digest("hex"),
      ]) + "\n",
    );
  }
  return {
    sourceHash: digest.digest("hex"),
    files,
    resources: [
      runtimeResourceIdentity("agent-plugins", pluginFiles),
      runtimeResourceIdentity("bundled-plugins", bundledFiles),
      ...(ptyOwner ? [runtimeResourceIdentity("pty-job-owner", ptyOwner.files)] : []),
      ...(execd ? [runtimeResourceIdentity("execd", execd.files)] : []),
    ],
  };
}
