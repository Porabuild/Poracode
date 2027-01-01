import { isBloodHelperPath } from "./launchEnvironment";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A Node -e bootstrap exposes "." as a global __dirname, even to imported modules.
const thisDirectory =
  typeof __dirname !== "undefined" && isAbsolute(__dirname)
    ? __dirname
    : dirname(fileURLToPath(import.meta.url));

function executableName(): string {
  return process.platform === "win32" ? "poracode-hostd.exe" : "poracode-hostd";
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
  // <resources>/hostd/<platformDir>/<binary> beside the app.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath) return [];
  return stagedTargetIds().map((id) => join(resourcesPath, "hostd", id, executableName()));
}

/** Resolve relative to the installed code, never an arbitrary project cwd.
 * Bundles live under lib/ or dist/main/, sources under src/shared/native/. */
function candidateBinaryPaths(): string[] {
  const packaged = packagedBinaryPaths();
  const roots = [
    resolve(thisDirectory, ".."),
    resolve(thisDirectory, "../.."),
    resolve(thisDirectory, "../../.."),
  ];
  const staged = roots.flatMap((root) =>
    stagedTargetIds().map((id) => join(root, "resources", "hostd", id, executableName())),
  );
  const sourceRoot = roots.find((root) => existsSync(join(root, "native", "hostd", "Cargo.toml")));
  if (!sourceRoot) return [...packaged, ...staged];
  const target = process.env.CARGO_TARGET_DIR?.trim() || "target";
  const debug = resolve(sourceRoot, "native", target, "debug", executableName());
  return [...packaged, ...staged, debug];
}

/**
 * Resolve the packaged/staged/debug `poracode-hostd` executable without ever
 * running cargo. An explicit non-Blood `PORACODE_HOSTD_BIN` wins. A missing override returns
 * `undefined` rather than falling through to a different binary.
 */
export function tryResolveHostdBinary(
  role?: "profile-owner" | "shell-listener",
): string | undefined {
  const override = process.env.PORACODE_HOSTD_BIN?.trim();
  if (override && !isBloodHelperPath(override)) return existsSync(override) ? override : undefined;
  for (const candidate of candidateBinaryPaths()) {
    if (!existsSync(candidate)) continue;
    if (role && process.platform === "win32") {
      const helper = join(dirname(candidate), `poracode-${role}.exe`);
      if (existsSync(helper)) return helper;
    }
    return candidate;
  }
  return undefined;
}
