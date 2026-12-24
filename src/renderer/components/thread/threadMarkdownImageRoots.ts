import type { ProjectLocation } from "@/shared/contracts";
import { getProjectFsPath } from "@/shared/wsl";
import { resolveProjectLocation } from "@/shared/worktree";
import { readBridge } from "@/renderer/bridge";
import { getProviderManifest } from "@/renderer/components/providers/providerManifest";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";

/**
 * The home directory of the machine a thread's host runs on, for provider
 * roots that live under it. The bridge reports this machine's home; a host on
 * another machine does not expose its own, so none is offered for it and its
 * provider roots stay unresolved instead of pointing at the wrong disk.
 */
export function threadHostHomeDir(thread: {
  readonly remoteServerId?: string | undefined;
}): string | undefined {
  return hostRunsOnThisMachine(thread) ? (readBridge()?.homeDir ?? undefined) : undefined;
}

/**
 * Provider-supplied filesystem roots for relative transcript images. Shared
 * chat code only consumes the generic roots; providers own their path rules.
 */
export function resolveThreadMarkdownImageRoots(input: {
  agentKind: string;
  sessionId?: string | undefined;
  projectLocation: ProjectLocation;
  homeDir?: string | undefined;
  managedProfileNamespace?: string | undefined;
}): readonly string[] | undefined {
  const managedProfileNamespace = input.homeDir
    ? (input.managedProfileNamespace ?? readBridge()?.managedProfileNamespace)
    : undefined;
  return getProviderManifest(input.agentKind)?.resolveMarkdownImageRoots?.({
    agentKind: input.agentKind,
    projectLocation: input.projectLocation,
    ...(managedProfileNamespace ? { managedProfileNamespace } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  });
}

interface ThreadMarkdownRootsThread {
  readonly agentKind: string;
  readonly sessionRef?: { readonly providerSessionId?: string } | undefined;
  readonly worktreePath?: string | undefined;
  readonly remoteServerId?: string | undefined;
}

/** Roots a thread's relative transcript images resolve against, from store records. */
export function threadMarkdownRoots(
  thread: ThreadMarkdownRootsThread,
  project: { readonly location: ProjectLocation },
): {
  projectLocation: ProjectLocation;
  projectRoot: string;
  extraRoots?: readonly string[];
} {
  const projectLocation = resolveProjectLocation(project.location, thread.worktreePath);
  const homeDir = threadHostHomeDir(thread);
  const extraRoots = resolveThreadMarkdownImageRoots({
    agentKind: thread.agentKind,
    ...(thread.sessionRef?.providerSessionId
      ? { sessionId: thread.sessionRef.providerSessionId }
      : {}),
    projectLocation,
    ...(homeDir ? { homeDir } : {}),
  });
  return {
    projectLocation,
    projectRoot: getProjectFsPath(projectLocation),
    ...(extraRoots ? { extraRoots } : {}),
  };
}
