import { create } from "zustand";
import type { GhGetPrDetailsResult, PrAuthor, PrData, Project } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import { parsePullRequestUrl, type PullRequestUrl } from "@/renderer/utils/chatPullRequest";

export interface ChatPullRequestSnapshot {
  pr: PrData;
  author?: PrAuthor;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergedAt?: string;
  closedAt?: string;
}

type PullRequestId = Pick<PullRequestUrl, "repo" | "number">;

interface Entry {
  /** `null` once a request failed without an earlier snapshot to keep. */
  snapshot: ChatPullRequestSnapshot | null;
  checkedAt: number;
  /** The project that answered or failed; another one may still succeed. */
  projectId: string;
  /** What the app's git state held when the snapshot arrived. */
  liveAtCheck?: PrData | undefined;
}

const CACHE_LIMIT = 200;
/** Each request runs `gh` twice on the host, and one message can list many pull requests. */
const MAX_CONCURRENT = 2;

export const useChatPullRequestStore = create<{ entries: Record<string, Entry> }>(() => ({
  entries: {},
}));

const pending = new Set<string>();
const queue: Array<{ key: string; run: () => Promise<void> }> = [];
/** Mounted badges per pull request; a queued request nobody shows anymore is dropped. */
const mounted = new Map<string, number>();
let running = 0;

export function retainChatPullRequest(key: string): () => void {
  mounted.set(key, (mounted.get(key) ?? 0) + 1);
  return () => {
    const left = mounted.get(key)! - 1;
    if (left > 0) mounted.set(key, left);
    else mounted.delete(key);
  };
}

/** Loads the pull request unless it is merged, in flight, or was checked within `maxAgeMs`. */
export function loadChatPullRequest(
  project: Project,
  target: PullRequestId,
  maxAgeMs: number,
): void {
  const key = chatPullRequestKey(target);
  const known = useChatPullRequestStore.getState().entries[key];
  if (pending.has(key) || known?.snapshot?.mergedAt) return;
  const canAnswer = known?.snapshot || known?.projectId === project.id;
  if (known && canAnswer && Date.now() - known.checkedAt < maxAgeMs) return;
  pending.add(key);
  const run = async () => {
    let snapshot: ChatPullRequestSnapshot | null = null;
    try {
      snapshot = toSnapshot(
        await readBridge().ghGetPrDetails({
          projectLocation: project.location,
          prNumber: target.number,
        }),
        target,
      );
    } catch {
      // The badge keeps its last snapshot, or falls back to the page's own metadata.
    }
    pending.delete(key);
    useChatPullRequestStore.setState(({ entries }) => {
      const { [key]: previous, ...rest } = entries;
      const ids = Object.keys(rest);
      const excess = ids.filter((id) => !mounted.has(id)).slice(0, ids.length + 1 - CACHE_LIMIT);
      if (ids.length >= CACHE_LIMIT) for (const id of excess) delete rest[id];
      const entry: Entry = snapshot
        ? {
            snapshot,
            liveAtCheck: findLivePullRequest(useGitStore.getState().prData, target),
            checkedAt: Date.now(),
            projectId: project.id,
          }
        : { snapshot: null, ...previous, checkedAt: Date.now(), projectId: project.id };
      return { entries: { ...rest, [key]: entry } };
    });
  };
  queue.push({ key, run });
  drain();
}

function drain(): void {
  while (running < MAX_CONCURRENT && queue.length > 0) {
    // Newest first: after a scroll, the badges on screen are the ones queued last.
    const { key, run } = queue.pop()!;
    if (!mounted.has(key)) {
      pending.delete(key);
      continue;
    }
    running += 1;
    void run().finally(() => {
      running -= 1;
      drain();
    });
  }
}

function toSnapshot(
  { details, pr }: GhGetPrDetailsResult,
  target: PullRequestId,
): ChatPullRequestSnapshot | null {
  // The host answers for the checkout's default repository, which in a fork can be its upstream.
  // Hosts that predate `pr` cannot say which one it was, nor whether it is a draft.
  if (!pr || pullRequestIdOf(pr.url) !== chatPullRequestKey(target)) return null;
  return {
    pr,
    ...(details.author ? { author: details.author } : {}),
    additions: details.additions,
    deletions: details.deletions,
    changedFiles: details.changedFiles,
    ...(details.mergedAt ? { mergedAt: details.mergedAt } : {}),
    ...(details.closedAt ? { closedAt: details.closedAt } : {}),
  };
}

function pullRequestIdOf(href: string): string | null {
  const parsed = URL.canParse(href) ? parsePullRequestUrl(new URL(href)) : null;
  return parsed && chatPullRequestKey(parsed);
}

export function chatPullRequestKey({ repo, number }: PullRequestId): string {
  return `${repo}#${number}`;
}

type PrDataByKey = Record<string, PrData | null>;
let liveIndex: { source: PrDataByKey; byId: Map<string, PrData> } | undefined;

/** The newest state the app's own git and review surfaces hold for a pull request. */
export function findLivePullRequest(
  source: PrDataByKey,
  target: PullRequestId,
): PrData | undefined {
  if (liveIndex?.source !== source) {
    const byId = new Map<string, PrData>();
    for (const pr of Object.values(source)) {
      const id = pr && pullRequestIdOf(pr.url);
      if (id) byId.set(id, newestPullRequest(byId.get(id), pr)!);
    }
    liveIndex = { source, byId };
  }
  return liveIndex.byId.get(chatPullRequestKey(target));
}

/**
 * The snapshot and the app's git state can carry the same `updatedAt` with different
 * checks, because finishing a check does not touch the pull request. The one that
 * changed last wins: git state only if it was replaced after the snapshot arrived.
 */
export function currentPullRequest(
  entry: Entry | undefined,
  live: PrData | undefined,
): PrData | undefined {
  const pr = entry?.snapshot?.pr;
  return live && live === entry?.liveAtCheck
    ? newestPullRequest(live, pr)
    : newestPullRequest(pr, live);
}

/** A merge is final, so it wins over any timestamp. On a tie `b` wins. */
function newestPullRequest(a: PrData | undefined, b: PrData | undefined): PrData | undefined {
  if (!a || !b) return a ?? b;
  if (a.state === "merged" || b.state === "merged") return a.state === "merged" ? a : b;
  return Date.parse(b.updatedAt) >= Date.parse(a.updatedAt) ? b : a;
}
