/**
 * Locate the native `poracode-relay` executable for the standalone server.
 * Mirrors `tryResolveHostDbWriterBinary()` in `src/host/db/rustWriter.ts`:
 * the explicit override wins, a checkout uses the cargo debug build, and an
 * install uses the staged `resources/relay/` artifact (or the packaged
 * Electron resources copy).
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const thisDirectory =
  typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));

function executableName(): string {
  return process.platform === "win32" ? "poracode-relay.exe" : "poracode-relay";
}

function stagedTargetIds(): string[] {
  if (process.platform === "darwin") {
    // macOS helpers are staged as one universal binary; also accept the
    // per-arch ids so a hand-staged darwin-<arch> artifact resolves.
    return ["darwin-universal", `darwin-${process.arch}`];
  }
  if (process.platform === "win32") return [`win32-${process.arch}`];
  if (process.platform === "linux") return [`linux-${process.arch}`];
  return [`${process.platform}-${process.arch}`];
}

function packagedBinaryPaths(): string[] {
  // Packaged Electron layout: extraResources land in
  // <resources>/relay/<platformDir>/<binary> beside the app.
  // `process.resourcesPath` is only set inside Electron, so this is empty
  // under plain Node/Bun.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath) return [];
  return stagedTargetIds().map((id) => join(resourcesPath, "relay", id, executableName()));
}

/**
 * Install roots that can carry a staged `resources/relay` tree. A standalone
 * server runs `<root>/lib/server.cjs` (or `<prefix>/current/lib`), the source
 * tree lives three ancestors below the repo root, and the bundled Node sits
 * at `<root>/runtime/node`. `process.cwd()` stays first so a launch from the
 * repo still prefers the checkout's staged artifact.
 */
function installRoots(): string[] {
  const roots = new Set<string>([resolve()]);
  const addAncestors = (start: string, depth: number): void => {
    let current = resolve(start);
    for (let index = 0; index <= depth; index += 1) {
      roots.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  addAncestors(thisDirectory, 4);
  addAncestors(dirname(process.execPath), 2);
  return [...roots];
}

function stagedResourceBinaryPaths(): string[] {
  const paths: string[] = [];
  for (const root of installRoots()) {
    for (const id of stagedTargetIds()) {
      paths.push(join(root, "resources", "relay", id, executableName()));
    }
  }
  return paths;
}

function repoDebugBinaryPath(): string {
  return join(resolve("native"), "target", "debug", executableName());
}

function candidateBinaryPaths(): string[] {
  // Dev cargo build first (freshest while iterating), then the staged
  // resources/relay/<target>/ artifact (resolved from the working directory,
  // the module install root, or the bundled Node's install root), then the
  // packaged Electron resources copy.
  return [repoDebugBinaryPath(), ...stagedResourceBinaryPaths(), ...packagedBinaryPaths()];
}

/**
 * Non-throwing resolution for production startup: env override, then the dev
 * `native/target/debug` build, then the staged `resources/relay/` artifact,
 * then the packaged Electron resources copy. Returns `undefined` when no
 * binary has been built/staged yet — unlike a build-on-demand resolver it
 * NEVER invokes cargo at runtime.
 */
export function tryResolveRelayBinary(): string | undefined {
  const override = process.env.PORACODE_RELAY_BIN?.trim();
  if (override) return existsSync(override) ? override : undefined;
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
