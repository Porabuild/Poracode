import type { PrStackHeadPin } from "./contracts/forgeOperations";
import type { PrStackInfo, PrStackLayer, PrState, PrStackMembership } from "./contracts/github";

export const MAX_PR_STACK_LAYERS = 30;

export interface PrStackCandidate {
  repository: string;
  number: number;
  headBranch: string;
  baseBranch: string;
  headSha?: string | undefined;
  title?: string | undefined;
  state: PrState;
  isDraft?: boolean | undefined;
  isInMergeQueue?: boolean | undefined;
  url?: string | undefined;
  stack?: PrStackMembership | undefined;
}

export interface PrStackLookup {
  stack: PrStackInfo;
  /** 1-based position of the requested PR in `stack.layers` (bottom-to-top). */
  position: number;
  parent?: PrStackLayer | undefined;
  children: PrStackLayer[];
  /** True when the PR's direct parent layer is already merged and the PR should be retargeted. */
  baseMergedNeedsRetarget: boolean;
}

export type PrStackMergeBlocker =
  | "not-in-stack"
  | "no-open-layers"
  | "closed-layers"
  | "draft-layers"
  | "missing-revisions";

export interface PrStackMergeScope {
  position: number;
  layers: PrStackLayer[];
  expectedLayers: PrStackHeadPin[];
  blocker: PrStackMergeBlocker | null;
}

function repoKey(repository: string): string {
  return repository.trim().toLowerCase();
}

function branchKey(repository: string, branch: string): string {
  return `${repoKey(repository)}\0${branch}`;
}

function toLayer(candidate: PrStackCandidate): PrStackLayer {
  return {
    number: candidate.number,
    headBranch: candidate.headBranch,
    baseBranch: candidate.baseBranch,
    ...(candidate.headSha ? { headSha: candidate.headSha } : {}),
    ...(candidate.title !== undefined ? { title: candidate.title } : {}),
    state: candidate.state,
    ...(candidate.isDraft !== undefined ? { isDraft: candidate.isDraft } : {}),
    ...(candidate.isInMergeQueue !== undefined ? { isInMergeQueue: candidate.isInMergeQueue } : {}),
    ...(candidate.url ? { url: candidate.url } : {}),
  };
}

function isOpenLike(state: PrState): boolean {
  return state === "open" || state === "draft";
}

/**
 * Group pull requests into native host-reported stacks and derived linear/branch-chain stacks
 * (`child.baseBranch === parent.headBranch` inside the same repository). Cycle-safe and bounded.
 */
export function resolvePrStacks(entries: readonly PrStackCandidate[]): PrStackInfo[] {
  if (entries.length < 2) return [];
  const stacks: PrStackInfo[] = [];
  const placed = new Set<string>();
  const entryKey = (entry: PrStackCandidate) => `${repoKey(entry.repository)}#${entry.number}`;

  // 1. Group native stacks first using the host's explicit stack number & positions.
  const nativeGroups = new Map<string, PrStackCandidate[]>();
  for (const entry of entries) {
    if (entry.stack?.kind === "native" && entry.stack.number !== undefined) {
      const groupId = `${repoKey(entry.repository)}#stack:${entry.stack.number}`;
      const list = nativeGroups.get(groupId) ?? [];
      list.push(entry);
      nativeGroups.set(groupId, list);
    }
  }
  for (const members of nativeGroups.values()) {
    if (members.length < 2) continue;
    members.sort(
      (a, b) => (a.stack?.position ?? 0) - (b.stack?.position ?? 0) || a.number - b.number,
    );
    const first = members[0]!;
    for (const member of members) placed.add(entryKey(member));
    stacks.push({
      kind: "native",
      ...(first.stack?.number !== undefined ? { number: first.stack.number } : {}),
      base: first.stack?.base ?? first.baseBranch,
      layers: members.slice(0, MAX_PR_STACK_LAYERS).map(toLayer),
    });
  }

  // 2. Derive branch-chain stacks from remaining PRs in each repository.
  const remaining = entries.filter((entry) => !placed.has(entryKey(entry)));
  const candidatesByHead = new Map<string, PrStackCandidate[]>();
  for (const entry of remaining) {
    if (!entry.headBranch) continue;
    const key = branchKey(entry.repository, entry.headBranch);
    const list = candidatesByHead.get(key) ?? [];
    list.push(entry);
    candidatesByHead.set(key, list);
  }

  const uniqueParentByHead = new Map<string, PrStackCandidate | null>();
  for (const [key, list] of candidatesByHead) {
    if (list.length === 1) {
      uniqueParentByHead.set(key, list[0]!);
      continue;
    }
    const open = list.filter((entry) => isOpenLike(entry.state));
    if (open.length === 1) {
      uniqueParentByHead.set(key, open[0]!);
      continue;
    }
    // If no open PR shares the branch, fall back to the most recent merged PR so
    // an open child targeting a just-merged parent can still prompt for restack.
    const merged = list
      .filter((entry) => entry.state === "merged")
      .sort((a, b) => b.number - a.number);
    uniqueParentByHead.set(key, open.length === 0 && merged.length > 0 ? merged[0]! : null);
  }

  const parentOf = (entry: PrStackCandidate): PrStackCandidate | undefined => {
    if (!entry.baseBranch || entry.baseBranch === entry.headBranch) return undefined;
    const parent = uniqueParentByHead.get(branchKey(entry.repository, entry.baseBranch));
    if (!parent || entryKey(parent) === entryKey(entry)) return undefined;
    return parent;
  };

  const childrenMap = new Map<string, PrStackCandidate[]>();
  for (const entry of remaining) {
    const parent = parentOf(entry);
    if (!parent) continue;
    const key = entryKey(parent);
    const list = childrenMap.get(key) ?? [];
    list.push(entry);
    childrenMap.set(key, list);
  }
  for (const list of childrenMap.values()) {
    list.sort((a, b) => a.number - b.number);
  }

  const roots = remaining.filter((entry) => !parentOf(entry));
  for (const root of roots) {
    const rootKey = entryKey(root);
    if (placed.has(rootKey)) continue;
    const visited = new Set<string>();
    const layers: PrStackCandidate[] = [];
    const queue: PrStackCandidate[] = [root];
    while (queue.length > 0 && layers.length < MAX_PR_STACK_LAYERS) {
      const current = queue.shift()!;
      const key = entryKey(current);
      if (visited.has(key) || placed.has(key)) continue;
      visited.add(key);
      layers.push(current);
      const children = childrenMap.get(key);
      if (children) queue.push(...children);
    }
    if (layers.length >= 2) {
      for (const layer of layers) placed.add(entryKey(layer));
      stacks.push({
        kind: "derived",
        base: root.baseBranch,
        layers: layers.map(toLayer),
      });
    }
  }

  return stacks;
}

/** Find the stack containing `prNumber` (preferring an authoritative `nativeStack` when present). */
export function findStackForPr(
  prNumber: number,
  repository: string,
  entries: readonly PrStackCandidate[],
  nativeStack?: PrStackInfo | null,
): PrStackLookup | null {
  const buildLookup = (stack: PrStackInfo): PrStackLookup | null => {
    const index = stack.layers.findIndex((layer) => layer.number === prNumber);
    if (index < 0) return null;
    const current = stack.layers[index]!;
    const parent =
      (current.baseBranch
        ? stack.layers.find((layer) => layer.headBranch === current.baseBranch)
        : undefined) ?? (index > 0 ? stack.layers[index - 1] : undefined);
    const children = stack.layers.filter(
      (layer) =>
        layer.number !== prNumber &&
        (layer.baseBranch
          ? layer.baseBranch === current.headBranch
          : stack.layers.indexOf(layer) === index + 1),
    );
    const baseMergedNeedsRetarget =
      isOpenLike(current.state) && parent !== undefined && parent.state === "merged";
    return {
      stack,
      position: index + 1,
      ...(parent ? { parent } : {}),
      children,
      baseMergedNeedsRetarget,
    };
  };

  if (nativeStack && nativeStack.layers.length >= 2) {
    const lookup = buildLookup(nativeStack);
    if (lookup) return lookup;
  }

  const targetRepo = repoKey(repository);
  const scoped = entries.filter((entry) => repoKey(entry.repository) === targetRepo);
  for (const stack of resolvePrStacks(scoped)) {
    const lookup = buildLookup(stack);
    if (lookup) return lookup;
  }
  return null;
}

function pinLayers(layers: readonly PrStackLayer[]): PrStackHeadPin[] {
  return layers.flatMap(({ number, headBranch, headSha }) =>
    headSha ? [{ number, headBranch, headSha }] : [],
  );
}

/** Compute the bottom-to-top layers included when merging/enqueueing through `targetNumber`. */
export function computeStackMergeScope(
  stack: PrStackInfo,
  targetNumber: number,
): PrStackMergeScope {
  const index = stack.layers.findIndex((layer) => layer.number === targetNumber);
  if (index < 0) {
    return { position: 0, layers: [], expectedLayers: [], blocker: "not-in-stack" };
  }
  const targetLayer = stack.layers[index]!;
  const hasBranchLinks = stack.layers.some((layer) => Boolean(layer.baseBranch));
  let chain: PrStackInfo["layers"];
  if (hasBranchLinks) {
    const byHead = new Map<string, PrStackInfo["layers"][number]>();
    for (const layer of stack.layers) {
      if (layer.headBranch && !byHead.has(layer.headBranch)) {
        byHead.set(layer.headBranch, layer);
      }
    }
    const collected: PrStackInfo["layers"] = [];
    const visited = new Set<number>();
    let cursor: PrStackInfo["layers"][number] | undefined = targetLayer;
    while (cursor && !visited.has(cursor.number)) {
      visited.add(cursor.number);
      collected.push(cursor);
      cursor =
        cursor.baseBranch && cursor.baseBranch !== cursor.headBranch
          ? byHead.get(cursor.baseBranch)
          : undefined;
    }
    chain = collected.reverse();
  } else {
    chain = stack.layers.slice(0, index + 1);
  }
  const layers = chain.filter((layer) => layer.state !== "merged");
  const expectedLayers = pinLayers(layers);
  let blocker: PrStackMergeBlocker | null = null;
  if (stack.layers[index]?.state !== "open" || layers.length === 0) {
    blocker = "no-open-layers";
  } else if (layers.some((layer) => layer.state === "closed")) {
    blocker = "closed-layers";
  } else if (layers.some((layer) => layer.state === "draft" || layer.isDraft === true)) {
    blocker = "draft-layers";
  } else if (expectedLayers.length !== layers.length) {
    blocker = "missing-revisions";
  }
  return { position: index + 1, layers, expectedLayers, blocker };
}

/** True when an open layer still targets the branch of a layer that already merged. */
export function stackNeedsRestack(stack: PrStackInfo): boolean {
  return stack.layers.some((layer) => {
    if (!isOpenLike(layer.state) || !layer.baseBranch) return false;
    const parents = stack.layers.filter(
      (parent) => parent.number !== layer.number && parent.headBranch === layer.baseBranch,
    );
    return (
      parents.some((parent) => parent.state === "merged") &&
      !parents.some((parent) => isOpenLike(parent.state))
    );
  });
}

/** Commit-pinned open layers for a restack; empty when any open layer lacks its head commit. */
export function stackRestackPins(stack: PrStackInfo): PrStackHeadPin[] {
  const open = stack.layers.filter((layer) => isOpenLike(layer.state));
  const pins = pinLayers(open);
  return pins.length === open.length ? pins : [];
}

// Branches many pull requests share. One that merges `develop` into `main` is a
// release, not the layer below every pull request that targets `develop`. The host
// mirrors this in `is_shared_branch` (`forges/stacks.rs`).
const SHARED_BRANCH =
  /^(?:main|master|trunk|dev|develop|development|next|staging|production|releases?(?:[/-].+)?)$/i;

/**
 * The part of a derived stack that `prNumber` really belongs to: layers linked
 * only through a shared branch are dropped. Null when nothing else is left.
 * Stacks reported by the host are returned as they are.
 */
export function isolatePrStack(stack: PrStackInfo, prNumber: number): PrStackInfo | null {
  if (stack.layers.length < 2) return null;
  if (stack.kind === "native" || !stack.layers.some((layer) => layer.baseBranch)) return stack;
  const isChildOf = (child: PrStackLayer, parent: PrStackLayer) =>
    child.baseBranch === parent.headBranch && !SHARED_BRANCH.test(parent.headBranch);
  const linked = stack.layers.filter((layer) => layer.number === prNumber);
  for (const layer of linked) {
    for (const other of stack.layers) {
      if (!linked.includes(other) && (isChildOf(layer, other) || isChildOf(other, layer))) {
        linked.push(other);
      }
    }
  }
  if (linked.length < 2) return null;
  if (linked.length === stack.layers.length) return stack;
  const layers = stack.layers.filter((layer) => linked.includes(layer));
  return { ...stack, base: layers[0]!.baseBranch ?? stack.base, layers };
}
