import type { Project } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { repoIdentityKey } from "@/shared/repoIdentity";
import { readBridge } from "@/renderer/bridge";
import { isChatSidebarSurface } from "@/renderer/clientSurface";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore, type PrReviewContext } from "@/renderer/state/panelStore";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import { getThreadMap } from "@/renderer/state/useThread";
import { workspaceScope } from "@/renderer/state/workspaceScope";

export interface PullRequestUrl {
  /** Lowercased repository URL, comparable with `repoIdentityKey`. */
  repo: string;
  /** "owner/repository" as written in the link. */
  repository: string;
  number: number;
}

/** The pull request a GitHub link belongs to, including links to its files, commits or comments. */
export function parsePullRequestUrl(url: URL): PullRequestUrl | null {
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.host !== "github.com" ||
    url.username ||
    url.password
  )
    return null;
  const match = /^\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/u.exec(url.pathname);
  const number = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(number)) return null;
  return {
    repo: `https://github.com/${match[1]}`.toLocaleLowerCase(),
    repository: match[1]!,
    number,
  };
}

type GitStatuses = ReturnType<typeof useGitStore.getState>["statuses"];
let repoIndex:
  | { projects: Project[]; statuses: GitStatuses; byRepo: Map<string, Project[]> }
  | undefined;

/** Built once per projects and git-status snapshot; every badge then looks its repository up. */
function projectsForRepo(repo: string): Project[] | undefined {
  const { projects } = useAppStore.getState();
  const { statuses } = useGitStore.getState();
  if (repoIndex?.projects !== projects || repoIndex.statuses !== statuses) {
    const byRepo = new Map<string, Project[]>();
    for (const project of projects) {
      if (project.disabled || isHomeProject(project)) continue;
      const key = repoIdentityKey(statuses[project.id]?.remoteInfo);
      if (!key) continue;
      const matches = byRepo.get(key);
      if (matches) matches.push(project);
      else byRepo.set(key, [project]);
    }
    repoIndex = { projects, statuses, byRepo };
  }
  return repoIndex.byRepo.get(repo);
}

/** The reachable workspace project that can answer for this repository. */
export function findPullRequestProject(repo: string, threadId?: string): Project | null {
  const candidates = projectsForRepo(repo);
  if (!candidates) return null;
  const { ghAvailable } = useGitStore.getState();
  const origin = threadId
    ? getThreadMap(useAppStore.getState().threads).get(threadId)?.projectId
    : undefined;
  const { projectInWorkspace } = workspaceScope();
  let selected: Project | null = null;
  for (const project of candidates) {
    if (
      ghAvailable[project.id] === false ||
      !projectInWorkspace(project) ||
      isRemoteProjectUnreachable(project)
    )
      continue;
    // Prefer the thread's checkout, then a local checkout as in the PR list.
    if (project.id === origin) return project;
    if (!selected || (selected.remoteServerId && !project.remoteServerId)) selected = project;
  }
  return selected;
}

export function chatPullRequest(url: URL, threadId?: string): PrReviewContext | null {
  // The review view can't navigate to a specific comment, file or commit.
  if (url.hash || !/\/pull\/\d+\/?$/u.test(url.pathname)) return null;
  const target = parsePullRequestUrl(url);
  if (!target) return null;
  // Only MainView mounts the pull request overlay. A detached chat must keep its normal link action.
  if (readBridge()?.windowKind !== "main" || isChatSidebarSurface()) return null;
  const project = findPullRequestProject(target.repo, threadId);
  if (!project) return null;
  return {
    projectId: project.id,
    prNumber: target.number,
    // A URL says nothing about the checked-out branch. Keep its data separate.
    prKey: `__review:${project.id}:${target.repo}#${target.number}`,
    skipLocalSync: true,
  };
}

export function openChatPullRequest(url: URL, threadId?: string): boolean {
  const context = chatPullRequest(url, threadId);
  if (!context) return false;
  usePanelStore.getState().setPrReviewContext(context);
  return true;
}
