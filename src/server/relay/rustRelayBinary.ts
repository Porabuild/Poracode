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

/** Only look beside the installed code. The caller's cwd can be a foreign repository. */
export function tryResolveRelayBinary(moduleDir = thisDirectory): string | undefined {
  const override = process.env.PORACODE_RELAY_BIN?.trim();
  if (override) return existsSync(override) ? override : undefined;
  const roots = [
    resolve(moduleDir, ".."),
    resolve(moduleDir, "../.."),
    resolve(moduleDir, "../../.."),
  ];
  const staged = roots.flatMap((root) =>
    stagedTargetIds().map((id) => join(root, "resources", "relay", id, executableName())),
  );
  const source = roots.find((root) =>
    existsSync(join(root, "native", "relay-server", "Cargo.toml")),
  );
  const debug = source ? [join(source, "native", "target", "debug", executableName())] : [];
  return [...packagedBinaryPaths(), ...staged, ...debug].find((path) => existsSync(path));
}
