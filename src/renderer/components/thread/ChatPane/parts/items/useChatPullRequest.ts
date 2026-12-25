import { useEffect, useEffectEvent } from "react";
import type { PrAuthor, PrData, PrState } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { findPullRequestProject, type PullRequestUrl } from "@/renderer/utils/chatPullRequest";
import { describePrStatus, getPrStatusTone } from "@/renderer/utils/prStatus";
import type { PrStatusPhrase, PrStatusTone } from "@/renderer/utils/prStatus";
import {
  chatPullRequestKey,
  currentPullRequest,
  findLivePullRequest,
  loadChatPullRequest,
  retainChatPullRequest,
  useChatPullRequestStore,
  type ChatPullRequestSnapshot,
} from "./chatPullRequestStore";

const MOUNT_MAX_AGE_MS = 5 * 60_000;
const PREVIEW_MAX_AGE_MS = 30_000;

export interface ChatPullRequestView {
  title: string;
  state: PrState;
  isInMergeQueue: boolean;
  tone: PrStatusTone;
  phrase: PrStatusPhrase;
  /** When it merged or closed, otherwise when it last changed. */
  at: string;
  author?: PrAuthor | undefined;
  size?: { additions: number; deletions: number; changedFiles: number } | undefined;
}

/**
 * Live state for a pull request linked in chat, when a workspace project has its
 * repository. `unavailable` means no project can answer, or the host could not.
 */
export function useChatPullRequest(
  target: PullRequestUrl,
  threadId: string | undefined,
): { view: ChatPullRequestView | null; unavailable: boolean; refresh: () => void } {
  const { repo } = target;
  const key = chatPullRequestKey(target);
  // Projects load before the git statuses that name their remotes, and a paired host can
  // connect later still, so follow all three. The app store changes on every streamed
  // token: compare its project list, never search it.
  useAppStore((s) => s.projects);
  const findProjectId = () => findPullRequestProject(repo, threadId)?.id;
  useRemoteServersStore(findProjectId);
  const projectId = useGitStore(findProjectId);
  // Neither read needs the project: what is known stays visible when its host disconnects.
  const entry = useChatPullRequestStore((s) => s.entries[key]);
  // A review, merge or watch elsewhere in the app can know a newer state than the last request.
  const live = useGitStore((s) => findLivePullRequest(s.prData, target));

  function load(maxAgeMs: number) {
    const project = findPullRequestProject(repo, threadId);
    if (project) loadChatPullRequest(project, target, maxAgeMs);
  }
  const loadShown = useEffectEvent((_key: string, projectToAsk: string | undefined) => {
    if (projectToAsk) load(MOUNT_MAX_AGE_MS);
  });
  useEffect(() => retainChatPullRequest(key), [key]);
  useEffect(() => loadShown(key, projectId), [key, projectId]);

  const pr = currentPullRequest(entry, live);
  const view = pr ? toView(pr, entry?.snapshot ?? undefined) : null;
  return {
    view,
    unavailable: !view && (!projectId || entry?.snapshot === null),
    refresh: () => load(PREVIEW_MAX_AGE_MS),
  };
}

function toView(pr: PrData, snapshot: ChatPullRequestSnapshot | undefined): ChatPullRequestView {
  const { state } = pr;
  const isInMergeQueue = Boolean(pr.isInMergeQueue && state === "open");
  const status = [state, pr.checksStatus, pr, isInMergeQueue] as const;
  const endedAt =
    state === "merged" ? snapshot?.mergedAt : state === "closed" ? snapshot?.closedAt : undefined;
  return {
    title: pr.title,
    state,
    isInMergeQueue,
    tone: getPrStatusTone(...status),
    phrase: describePrStatus(...status),
    at: endedAt ?? pr.updatedAt,
    author: snapshot?.author,
    size: snapshot,
  };
}
