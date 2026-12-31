import { homedir } from "node:os";
import { canonicalHostPath } from "@/shared/hostOwnership/hostRootPaths";
import { resolvePoracodeBaseDir } from "@/shared/poracodePaths";

const RELEASE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function channelOf(version: string): "stable" | "nightly" {
  return /^\d+\.\d+\.\d+-nightly\.\d+$/u.test(version) ? "nightly" : "stable";
}

/** Nightly releases keep a profile of their own. */
export function defaultServerProfile(version: string, home = homedir()): string {
  return resolvePoracodeBaseDir(channelOf(version), home);
}

/** A release never opens the default profile of the other channel. */
export function assertChannelProfile(version: string, profile: string, home = homedir()): void {
  if (!RELEASE.test(version)) return;
  const own = channelOf(version);
  const other = resolvePoracodeBaseDir(own === "nightly" ? "stable" : "nightly", home);
  // Letter case only separates profiles on Linux.
  const comparable = (path: string) =>
    process.platform === "linux" ? canonicalHostPath(path) : canonicalHostPath(path).toLowerCase();
  if (comparable(profile) === comparable(other))
    throw new Error(
      `This ${own} release cannot open ${other}, the default profile of the other channel.`,
    );
}
