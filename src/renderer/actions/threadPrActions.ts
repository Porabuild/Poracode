import type {
  PrData,
  PrDetails,
  PullRequestSummary,
  Thread,
  ThreadPullRequestLink,
  ThreadPullRequestLinkSource,
} from "@/shared/contracts";
import {
  dedupeThreadPullRequests,
  threadPullRequestIdentityKey,
} from "@/shared/threadPullRequests";
import { entityHost } from "@/renderer/state/entityHost";
import { useAppStore } from "@/renderer/state/appStore";

function resolveThreadHost(threadId: string) {
  const thread = useAppStore.getState().threads.find((t) => t.id === threadId);
  return entityHost(thread ?? { id: threadId });
}

export function threadPrLinkFromPrData(input: {
  projectId: string;
  pr: PrData;
  source: ThreadPullRequestLinkSource;
  headBranch?: string | undefined;
  details?: PrDetails | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  now?: string | undefined;
}): ThreadPullRequestLink | null {
  const repository = input.pr.source?.repository ?? "";
  if (!repository) return null;
  const now = input.now ?? input.pr.updatedAt ?? new Date().toISOString();
  const additions = input.additions ?? input.details?.additions;
  const deletions = input.deletions ?? input.details?.deletions;
  return {
    projectId: input.projectId,
    repository,
    number: input.pr.number,
    url: input.pr.url,
    source: input.source,
    ...((input.headBranch ?? input.details?.headBranch)
      ? { headBranch: (input.headBranch ?? input.details?.headBranch)! }
      : {}),
    ...(input.pr.baseBranch ? { baseBranch: input.pr.baseBranch } : {}),
    ...(input.pr.title ? { title: input.pr.title } : {}),
    state: input.pr.state,
    isDraft: input.pr.isDraft,
    ...(input.pr.isInMergeQueue !== undefined ? { isInMergeQueue: input.pr.isInMergeQueue } : {}),
    ...(input.pr.mergeQueue ? { mergeQueue: input.pr.mergeQueue } : {}),
    ...(additions !== undefined && additions >= 0 ? { additions } : {}),
    ...(deletions !== undefined && deletions >= 0 ? { deletions } : {}),
    ...(input.pr.checksStatus ? { checksStatus: input.pr.checksStatus } : {}),
    ...(input.pr.reviewDecision ? { reviewDecision: input.pr.reviewDecision } : {}),
    ...(input.pr.mergeable ? { mergeable: input.pr.mergeable } : {}),
    ...(input.pr.mergeStateStatus ? { mergeStateStatus: input.pr.mergeStateStatus } : {}),
    ...(input.pr.stack ? { stack: input.pr.stack } : {}),
    linkedAt: now,
    updatedAt: now,
  };
}

export function threadPrLinkFromSummary(input: {
  projectId: string;
  summary: PullRequestSummary;
  source: ThreadPullRequestLinkSource;
  now?: string | undefined;
}): ThreadPullRequestLink {
  const now = input.now ?? input.summary.pr.updatedAt ?? new Date().toISOString();
  return {
    projectId: input.projectId,
    repository: input.summary.repository || input.summary.pr.source?.repository || "",
    number: input.summary.pr.number,
    url: input.summary.pr.url,
    source: input.source,
    ...(input.summary.headBranch ? { headBranch: input.summary.headBranch } : {}),
    ...(input.summary.pr.baseBranch ? { baseBranch: input.summary.pr.baseBranch } : {}),
    ...(input.summary.pr.title ? { title: input.summary.pr.title } : {}),
    state: input.summary.pr.state,
    isDraft: input.summary.pr.isDraft,
    ...(input.summary.pr.isInMergeQueue !== undefined
      ? { isInMergeQueue: input.summary.pr.isInMergeQueue }
      : {}),
    ...(input.summary.pr.mergeQueue ? { mergeQueue: input.summary.pr.mergeQueue } : {}),
    ...(input.summary.additions >= 0 ? { additions: input.summary.additions } : {}),
    ...(input.summary.deletions >= 0 ? { deletions: input.summary.deletions } : {}),
    ...(input.summary.pr.checksStatus ? { checksStatus: input.summary.pr.checksStatus } : {}),
    ...(input.summary.pr.reviewDecision ? { reviewDecision: input.summary.pr.reviewDecision } : {}),
    ...(input.summary.pr.mergeable ? { mergeable: input.summary.pr.mergeable } : {}),
    ...(input.summary.pr.mergeStateStatus
      ? { mergeStateStatus: input.summary.pr.mergeStateStatus }
      : {}),
    ...(input.summary.pr.stack ? { stack: input.summary.pr.stack } : {}),
    linkedAt: now,
    updatedAt: now,
  };
}

function patchThreadPullRequests(
  threadId: string,
  transform: (current: readonly ThreadPullRequestLink[]) => ThreadPullRequestLink[],
): ThreadPullRequestLink[] | undefined {
  let previous: ThreadPullRequestLink[] | undefined;
  useAppStore.setState((state) => ({
    threads: state.threads.map((thread: Thread) => {
      if (thread.id !== threadId) return thread;
      previous = thread.pullRequests ? [...thread.pullRequests] : undefined;
      return {
        ...thread,
        pullRequests: transform(thread.pullRequests ?? []),
      };
    }),
  }));
  return previous;
}

function restoreThreadPullRequests(
  threadId: string,
  previous: ThreadPullRequestLink[] | undefined,
) {
  useAppStore.setState((state) => ({
    threads: state.threads.map((thread: Thread) => {
      if (thread.id !== threadId) return thread;
      if (!previous) {
        const { pullRequests: _, ...rest } = thread;
        return rest;
      }
      return { ...thread, pullRequests: previous };
    }),
  }));
}

export async function linkThreadPullRequest(
  threadId: string,
  link: ThreadPullRequestLink,
  options?: { force?: boolean; optimistic?: boolean },
): Promise<void> {
  const host = resolveThreadHost(threadId);
  if (!host) return;
  const hostThreadId = host.hostThreadId(threadId);
  const hostProjectId = host.hostProjectId(link.projectId);
  if (!hostThreadId || !hostProjectId) return;
  const normalizedLink: ThreadPullRequestLink = {
    ...link,
    projectId: hostProjectId,
    repository: link.repository.trim().toLowerCase(),
  };
  const optimistic = options?.optimistic ?? true;
  const previous = optimistic
    ? patchThreadPullRequests(threadId, (current) =>
        dedupeThreadPullRequests([{ ...link, repository: normalizedLink.repository }, ...current]),
      )
    : undefined;
  try {
    await host.sendThreadCommand({
      kind: "link-pull-request",
      threadId: hostThreadId,
      link: normalizedLink,
      ...(options?.force ? { force: true } : {}),
    });
  } catch (error) {
    if (optimistic) restoreThreadPullRequests(threadId, previous);
    throw error;
  }
}

export async function unlinkThreadPullRequest(input: {
  threadId: string;
  projectId: string;
  repository: string;
  prNumber: number;
}): Promise<void> {
  const host = resolveThreadHost(input.threadId);
  if (!host) return;
  const hostThreadId = host.hostThreadId(input.threadId);
  const hostProjectId = host.hostProjectId(input.projectId);
  if (!hostThreadId || !hostProjectId) return;
  const repo = input.repository.trim().toLowerCase();
  const targetKey = threadPullRequestIdentityKey({
    projectId: input.projectId,
    repository: repo,
    number: input.prNumber,
  });
  const previous = patchThreadPullRequests(input.threadId, (current) =>
    current.filter((item) => threadPullRequestIdentityKey(item) !== targetKey),
  );
  try {
    await host.sendThreadCommand({
      kind: "unlink-pull-request",
      threadId: hostThreadId,
      projectId: hostProjectId,
      repository: repo,
      prNumber: input.prNumber,
    });
  } catch (error) {
    restoreThreadPullRequests(input.threadId, previous);
    throw error;
  }
}

const attemptedAutoLinks = new Set<string>();

/** Best-effort auto-link for branch PR discovery; server respects unlink tombstones. */
export function autoLinkBranchPullRequest(thread: Thread, pr: PrData, headBranch?: string): void {
  if (!pr.source?.repository || !pr.url) return;
  const key = `${thread.id}\0${pr.source.repository.toLowerCase()}#${pr.number}`;
  if (attemptedAutoLinks.has(key)) return;
  const alreadyLinked = (thread.pullRequests ?? []).some(
    (item) =>
      item.number === pr.number &&
      item.repository.trim().toLowerCase() === pr.source?.repository.trim().toLowerCase(),
  );
  if (alreadyLinked) {
    attemptedAutoLinks.add(key);
    return;
  }
  const link = threadPrLinkFromPrData({
    projectId: thread.projectId,
    pr,
    source: "branch",
    headBranch,
  });
  if (!link) return;
  attemptedAutoLinks.add(key);
  void linkThreadPullRequest(thread.id, link, { optimistic: false }).catch(() => {
    attemptedAutoLinks.delete(key);
  });
}
