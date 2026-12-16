import type { Project } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { repoIdentityKey } from "@/shared/repoIdentity";
import { readBridge } from "@/renderer/bridge";
import { isChatSidebarSurface } from "@/renderer/clientSurface";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore, type PrReviewContext } from "@/renderer/state/panelStore";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import { workspaceScope } from "@/renderer/state/workspaceScope";

export function chatPullRequest(url: URL, threadId?: string): PrReviewContext | null {
  // The review view can't navigate to a specific comment, file or commit.
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.host !== "github.com" ||
    url.username ||
    url.password ||
    url.hash
  )
    return null;
  const match = /^\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/u.exec(url.pathname);
  if (!match) return null;
  // Only MainView mounts the pull request overlay. A detached chat must keep its normal link action.
  if (readBridge()?.windowKind !== "main" || isChatSidebarSurface()) return null;
  const prNumber = Number(match[2]);
  if (!Number.isSafeInteger(prNumber)) return null;
  const repo = `https://github.com/${match[1]}`.toLocaleLowerCase();
  const { projects, threads } = useAppStore.getState();
  const { statuses, ghAvailable } = useGitStore.getState();
  const origin = threadId ? threads.find((thread) => thread.id === threadId)?.projectId : undefined;
  const { projectInWorkspace } = workspaceScope();
  let selected: Project | undefined;
  for (const project of projects) {
    if (
      project.disabled ||
      isHomeProject(project) ||
      ghAvailable[project.id] === false ||
      !projectInWorkspace(project) ||
      repoIdentityKey(statuses[project.id]?.remoteInfo) !== repo ||
      isRemoteProjectUnreachable(project)
    )
      continue;
    // Prefer the thread's checkout, then a local checkout as in the PR list.
    if (project.id === origin) {
      selected = project;
      break;
    }
    if (!selected || (selected.remoteServerId && !project.remoteServerId)) selected = project;
  }
  if (!selected) return null;
  return {
    projectId: selected.id,
    prNumber,
    // A URL says nothing about the checked-out branch. Keep its data separate.
    prKey: `__review:${selected.id}:${repo}#${prNumber}`,
    skipLocalSync: true,
  };
}

export function openChatPullRequest(url: URL, threadId?: string): boolean {
  const context = chatPullRequest(url, threadId);
  if (!context) return false;
  usePanelStore.getState().setPrReviewContext(context);
  return true;
}
