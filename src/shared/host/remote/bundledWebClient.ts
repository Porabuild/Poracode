import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The canonical web client bundled into the standalone install layout (plan D2).
 *
 * `renderer/` is an additive, optional member of the install layout: it sits
 * beside the running server bundle's parent — `<prefix>/renderer` for the
 * published install prefix, `dist/renderer` inside a repository checkout. The
 * build copies the canonical web build there (`scripts/assemble-server-tarball.mjs`),
 * so the router can serve the real app instead of shadowing it with the
 * pairing-page artifacts.
 *
 * The packaged desktop CLI never stages its own copy. It runs from
 * `app.asar/dist/cli-runtime/lib`, so its first location is absent and it falls
 * back to the Electron app's single shared `app.asar/dist/renderer` build
 * (two levels above the CLI runtime). That keeps one 68 MB renderer per desktop
 * package instead of two identical copies.
 *
 * The returned directory's absence is the explicit API-only deployment: the
 * pairing page stays the entry, and every bundled path either falls back to the
 * pairing artifact where one exists or answers a truthful 404.
 *
 * `runtimeDir` is injectable for tests; production uses this module's directory.
 */
export function resolveBundledWebClientDir(runtimeDir: string = __dirname): string {
  const installLayout = resolve(runtimeDir, "../renderer");
  if (existsSync(installLayout)) return installLayout;
  // Only the desktop CLI prefix may use a sibling build: its runtime lives at
  // `app.asar/dist/cli-runtime/lib` and the app's one renderer at
  // `app.asar/dist/renderer`. Other prefixes keep the API-only answer rather
  // than resolving an unrelated grandparent directory.
  if (runtimeDir.split(/[\\/]/u).includes("cli-runtime"))
    for (const candidate of desktopPackagedRendererCandidates(runtimeDir))
      if (existsSync(candidate)) return candidate;
  return installLayout;
}

/**
 * Electron may expose an asar-unpacked module through either archive path, so
 * try the reported directory and its `app.asar` counterpart. The shared
 * renderer itself stays inside `app.asar`, beside the unpacked CLI runtime.
 */
function desktopPackagedRendererCandidates(runtimeDir: string): string[] {
  const candidates = [resolve(runtimeDir, "../../renderer")];
  const unpacked = /(^|[\\/])app\.asar\.unpacked([\\/])/u;
  if (unpacked.test(runtimeDir))
    candidates.push(resolve(runtimeDir.replace(unpacked, "$1app.asar$2"), "../../renderer"));
  return candidates;
}
