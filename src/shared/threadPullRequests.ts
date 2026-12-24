import type { PrData } from "./contracts/github";
import type { ThreadPullRequestLink } from "./contracts/threadPullRequest";
import { resolvePrStacks } from "./prStacks";

export type ThreadPrVisualTone = "queued" | "merged" | "draft" | "danger" | "warning" | "success";

export interface ThreadPullRequestBadgeSummary {
  count: number;
  primaryState: "queued" | "open" | "draft" | "merged" | "closed";
  tone: ThreadPrVisualTone;
  isInMergeQueue: boolean;
  isSingleStack: boolean;
  primaryLink: ThreadPullRequestLink;
}

export interface OrderedThreadPullRequestRow {
  link: ThreadPullRequestLink;
  effective: ThreadPullRequestLink;
  depth: number;
  isInStack: boolean;
  stackPosition?: number | undefined;
  stackSize?: number | undefined;
}

export function threadPullRequestIdentityKey(
  link: Pick<ThreadPullRequestLink, "projectId" | "repository" | "number">,
): string {
  return `${link.projectId}\0${link.repository.trim().toLowerCase()}#${link.number}`;
}

export function dedupeThreadPullRequests(
  links: readonly ThreadPullRequestLink[],
): ThreadPullRequestLink[] {
  const byKey = new Map<string, ThreadPullRequestLink>();
  for (const link of links) {
    const key = threadPullRequestIdentityKey(link);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, link);
      continue;
    }
    const existingMs = Date.parse(existing.updatedAt) || 0;
    const nextMs = Date.parse(link.updatedAt) || 0;
    byKey.set(key, nextMs >= existingMs ? { ...existing, ...link } : existing);
  }
  return [...byKey.values()];
}

export type LivePrLookup = (link: ThreadPullRequestLink) => PrData | null | undefined;

function mergeWithLive(
  link: ThreadPullRequestLink,
  livePrLookup?: LivePrLookup,
): ThreadPullRequestLink {
  const live = livePrLookup?.(link);
  if (!live || live.number !== link.number) return link;
  const terminal = live.state === "merged" || live.state === "closed";
  const clearQueue = terminal || live.isInMergeQueue === false;
  const base: ThreadPullRequestLink = {
    ...link,
    title: live.title || link.title,
    state: live.state,
    isDraft: live.isDraft,
    baseBranch: live.baseBranch || link.baseBranch,
    ...(clearQueue
      ? { isInMergeQueue: false }
      : live.isInMergeQueue !== undefined
        ? { isInMergeQueue: live.isInMergeQueue }
        : {}),
    ...(live.checksStatus !== undefined ? { checksStatus: live.checksStatus } : {}),
    ...(live.reviewDecision !== undefined ? { reviewDecision: live.reviewDecision } : {}),
    ...(live.mergeable !== undefined ? { mergeable: live.mergeable } : {}),
    ...(live.mergeStateStatus !== undefined ? { mergeStateStatus: live.mergeStateStatus } : {}),
    ...(live.stack !== undefined ? { stack: live.stack } : {}),
    updatedAt: live.updatedAt || link.updatedAt,
  };
  if (clearQueue) {
    delete base.mergeQueue;
  } else if (live.mergeQueue !== undefined) {
    base.mergeQueue = live.mergeQueue;
  }
  return base;
}

function rowTone(link: ThreadPullRequestLink): ThreadPrVisualTone {
  if (link.state === "merged") return "merged";
  if (link.state === "closed") return "danger";
  if (link.state === "draft" || link.isDraft) return "draft";
  if (link.isInMergeQueue) {
    return link.mergeQueue?.state === "unmergeable" ? "danger" : "queued";
  }
  if (
    link.checksStatus === "FAILURE" ||
    link.reviewDecision === "CHANGES_REQUESTED" ||
    link.mergeable === "CONFLICTING" ||
    link.mergeStateStatus === "DIRTY"
  ) {
    return "danger";
  }
  if (
    link.checksStatus === "PENDING" ||
    link.mergeStateStatus === "BEHIND" ||
    link.mergeStateStatus === "UNSTABLE" ||
    link.mergeStateStatus === "BLOCKED"
  ) {
    return "warning";
  }
  return "success";
}

function statusRank(link: ThreadPullRequestLink): number {
  if (link.isInMergeQueue && link.state !== "merged" && link.state !== "closed") return 0;
  if (link.state === "open") return 1;
  if (link.state === "draft" || link.isDraft) return 2;
  if (link.state === "merged") return 3;
  if (link.state === "closed") return 4;
  return 1;
}

/**
 * Compute aggregate badge state for a thread's linked PRs.
 * Priority: queued > open (failing/blocked before clean) > draft > merged > closed.
 */
export function resolveThreadPullRequestBadge(
  links: readonly ThreadPullRequestLink[],
  livePrLookup?: LivePrLookup,
): ThreadPullRequestBadgeSummary | null {
  const deduped = dedupeThreadPullRequests(links).map((link) => mergeWithLive(link, livePrLookup));
  if (deduped.length === 0) return null;

  const sorted = [...deduped].sort((a, b) => {
    const rankDiff = statusRank(a) - statusRank(b);
    if (rankDiff !== 0) return rankDiff;
    const toneScore = (t: ThreadPrVisualTone) =>
      t === "queued" ? 0 : t === "danger" ? 1 : t === "warning" ? 2 : 3;
    const toneDiff = toneScore(rowTone(a)) - toneScore(rowTone(b));
    if (toneDiff !== 0) return toneDiff;
    return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || b.number - a.number;
  });

  const primary = sorted[0]!;
  const isInMergeQueue = Boolean(
    primary.isInMergeQueue && primary.state !== "merged" && primary.state !== "closed",
  );
  const primaryState: ThreadPullRequestBadgeSummary["primaryState"] = isInMergeQueue
    ? "queued"
    : primary.state === "merged"
      ? "merged"
      : primary.state === "closed"
        ? "closed"
        : primary.state === "draft" || primary.isDraft
          ? "draft"
          : "open";

  const stacks = resolvePrStacks(
    deduped
      .filter((item) => item.headBranch && item.baseBranch)
      .map((item) => ({
        repository: item.repository,
        number: item.number,
        headBranch: item.headBranch!,
        baseBranch: item.baseBranch!,
        state: item.state ?? "open",
        isDraft: item.isDraft,
        isInMergeQueue: item.isInMergeQueue,
        stack: item.stack,
      })),
  );
  const isSingleStack =
    deduped.length > 1 && stacks.length === 1 && stacks[0]!.layers.length === deduped.length;

  return {
    count: deduped.length,
    primaryState,
    tone: rowTone(primary),
    isInMergeQueue,
    isSingleStack,
    primaryLink: primary,
  };
}

/**
 * Order a thread's linked PRs for display: stacks grouped bottom-to-top with depth,
 * active/queued/open groups first, then merged, then closed (newest updated first).
 */
export function orderThreadPullRequestsForDisplay(
  links: readonly ThreadPullRequestLink[],
  livePrLookup?: LivePrLookup,
): OrderedThreadPullRequestRow[] {
  const deduped = dedupeThreadPullRequests(links);
  if (deduped.length === 0) return [];
  const effectiveByKey = new Map<string, ThreadPullRequestLink>();
  for (const link of deduped) {
    effectiveByKey.set(threadPullRequestIdentityKey(link), mergeWithLive(link, livePrLookup));
  }

  const candidatesByRepo = new Map<
    string,
    {
      repository: string;
      number: number;
      headBranch: string;
      baseBranch: string;
      state: NonNullable<ThreadPullRequestLink["state"]>;
      isDraft: boolean | undefined;
      isInMergeQueue: boolean | undefined;
      stack: ThreadPullRequestLink["stack"];
    }[]
  >();
  for (const link of deduped) {
    const effective = effectiveByKey.get(threadPullRequestIdentityKey(link))!;
    if (!effective.headBranch || !effective.baseBranch) continue;
    const repoKey = effective.repository.trim().toLowerCase();
    const list = candidatesByRepo.get(repoKey) ?? [];
    list.push({
      repository: effective.repository,
      number: effective.number,
      headBranch: effective.headBranch,
      baseBranch: effective.baseBranch,
      state: effective.state ?? "open",
      isDraft: effective.isDraft,
      isInMergeQueue: effective.isInMergeQueue,
      stack: effective.stack,
    });
    candidatesByRepo.set(repoKey, list);
  }

  const placed = new Set<string>();
  const groups: { rank: number; updatedMs: number; rows: OrderedThreadPullRequestRow[] }[] = [];

  for (const [repoKey, repoCandidates] of candidatesByRepo) {
    const stacks = resolvePrStacks(repoCandidates);
    for (const stack of stacks) {
      const memberLinks: ThreadPullRequestLink[] = [];
      for (const layer of stack.layers) {
        const match = deduped.find(
          (link) =>
            link.repository.trim().toLowerCase() === repoKey &&
            link.number === layer.number &&
            link.headBranch === layer.headBranch &&
            !placed.has(threadPullRequestIdentityKey(link)),
        );
        if (match) {
          memberLinks.push(match);
          placed.add(threadPullRequestIdentityKey(match));
        }
      }
      if (memberLinks.length === 0) continue;
      const rows: OrderedThreadPullRequestRow[] = memberLinks.map((link, index) => ({
        link,
        effective: effectiveByKey.get(threadPullRequestIdentityKey(link))!,
        depth: index,
        isInStack: memberLinks.length > 1,
        stackPosition: index + 1,
        stackSize: memberLinks.length,
      }));
      groups.push({
        rank: Math.min(...rows.map((row) => statusRank(row.effective))),
        updatedMs: Math.max(...rows.map((row) => Date.parse(row.effective.updatedAt) || 0)),
        rows,
      });
    }
  }

  for (const link of deduped) {
    const key = threadPullRequestIdentityKey(link);
    if (placed.has(key)) continue;
    const effective = effectiveByKey.get(key)!;
    groups.push({
      rank: statusRank(effective),
      updatedMs: Date.parse(effective.updatedAt) || 0,
      rows: [{ link, effective, depth: 0, isInStack: false }],
    });
  }

  groups.sort(
    (a, b) =>
      a.rank - b.rank ||
      b.updatedMs - a.updatedMs ||
      (b.rows[0]?.effective.number ?? 0) - (a.rows[0]?.effective.number ?? 0),
  );
  return groups.flatMap((group) => group.rows);
}
