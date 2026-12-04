import type { ProjectLocation } from "./contracts";
import { toWslUncPath } from "./wsl";

/**
 * Host filesystem path of a Grok session. WSL requires an explicit Grok
 * home resolved inside the selected distro before forming the UNC path.
 *
 * Grok image_gen writes `images/<n>.ext` under this directory; chat markdown
 * resolves those relative paths through `extraRoots` on the local-image rewriter.
 */
export function resolveGrokSessionDir(options: {
  projectLocation: ProjectLocation;
  sessionId: string;
  /** Native host home directory (bridge `homeDir`). */
  homeDir: string;
  /** Absolute `GROK_HOME` on the execution host. Required for WSL. */
  grokHome?: string;
}): string | null {
  const sessionId = options.sessionId.trim();
  const homeDir = options.homeDir.trim();
  if (!sessionId || sessionId === "." || sessionId === ".." || /[/\\]/u.test(sessionId))
    return null;
  const grokHome = options.grokHome?.trim();
  if (options.projectLocation.kind === "wsl") {
    const { distro, linuxPath } = options.projectLocation;
    if (!grokHome?.startsWith("/") || !linuxPath) return null;
    return toWslUncPath(
      distro,
      joinPath(grokHome, "sessions", encodeURIComponent(linuxPath), sessionId),
    );
  }

  const cwd = options.projectLocation.path.trim();
  if (!cwd) return null;

  if (!grokHome && !homeDir) return null;
  const grokRoot = grokHome || joinPath(homeDir, ".grok");
  return joinPath(grokRoot, "sessions", encodeURIComponent(cwd), sessionId);
}

/** Resolve a managed Grok home with the namespace supplied by its local owner. */
export function resolveManagedGrokSessionHome(
  nativeHome: string,
  namespace: string | undefined,
  profileId: string,
): string | undefined {
  if (
    !namespace ||
    !/^[a-f0-9]{16}$/u.test(namespace) ||
    !profileId ||
    profileId === "." ||
    profileId === ".." ||
    /[/\\]/u.test(profileId)
  )
    return undefined;
  return joinPath(
    nativeHome,
    ".poracode",
    "grok-profiles",
    namespace,
    encodeURIComponent(profileId),
  );
}

/** Join path segments, preserving the separator style of the first segment. */
function joinPath(...parts: string[]): string {
  const sep = parts[0]?.includes("\\") ? "\\" : "/";
  return parts
    .map((part, index) =>
      index === 0
        ? part.replace(/[\\/]+$/, "")
        : part.replace(/^[\\/]+/, "").replace(/[\\/]+$/, ""),
    )
    .filter((part) => part.length > 0)
    .join(sep);
}
