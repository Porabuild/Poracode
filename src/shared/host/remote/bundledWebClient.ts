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
 * The returned directory's absence is the explicit API-only deployment: the
 * pairing page stays the entry, and every bundled path either falls back to the
 * pairing artifact where one exists or answers a truthful 404.
 *
 * `runtimeDir` is injectable for tests; production uses this module's directory.
 */
export function resolveBundledWebClientDir(runtimeDir: string = __dirname): string {
  return resolve(runtimeDir, "../renderer");
}
