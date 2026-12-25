import { pollBranchPr } from "@/renderer/state/githubPolling";
import { useEffect, useRef, useState } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { GitBranchInfo, ProjectLocation } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { getProjectPosixPath } from "@/shared/wsl";
import { readBridge } from "@/renderer/bridge";
import { isMergedPrRegression, useGitStore } from "@/renderer/state/gitStore";

export function useSourceBranchData(params: {
  project: { id: string; location: ProjectLocation };
  effectiveBranch: string | undefined;
  effectivePrKey: string | undefined;
  supportsReviews: boolean;
  ghAvailable: boolean;
  /** When set (e.g. PR base), overrides the inferred source branch. */
  preferredSourceBranch?: string | undefined;
  /** Whether to also list local/remote branches (needed for branch pickers). Defaults to true. */
  fetchBranches?: boolean | undefined;
  /** Whether to poll branch PR metadata on mount/refresh. Defaults to true. */
  pollPr?: boolean | undefined;
  refreshKey: number;
  /** Checked-out commit; a new one refreshes the ahead counts in place. */
  headSha: string | undefined;
}) {
  const { t } = useLingui();
  const {
    project,
    effectiveBranch,
    effectivePrKey,
    supportsReviews,
    ghAvailable,
    preferredSourceBranch,
    fetchBranches = true,
    pollPr = true,
    refreshKey,
    headSha,
  } = params;

  const projectLocationKind = project.location.kind;
  const projectLocationPath = getProjectPosixPath(project.location);
  const projectLocationDistro = project.location.kind === "wsl" ? project.location.distro : null;
  const projectLocationUncPath = project.location.kind === "wsl" ? project.location.uncPath : null;
  const projectRemoteServerId = project.location.remoteServerId;

  const [sourceBranchLoading, setSourceBranchLoading] = useState(false);
  const [sourceBranches, setSourceBranches] = useState<readonly GitBranchInfo[] | null>(null);
  const [sourceBranchesRetryKey, setSourceBranchesRetryKey] = useState(0);

  // What the branch lookup is about, folded into one key; a change starts it over.
  const sourceBranchesKey = `${effectiveBranch ?? ""}\0${effectivePrKey ?? ""}\0${supportsReviews ? "1" : "0"}\0${ghAvailable ? "1" : "0"}\0${preferredSourceBranch ?? ""}\0${projectLocationKind}\0${projectLocationPath}\0${projectLocationDistro ?? ""}\0${projectLocationUncPath ?? ""}\0${projectRemoteServerId ?? ""}`;
  // A refresh, a retry or a new commit asks again about the same branch. It refetches
  // without the reset below, so the panel's next step does not flicker away.
  const requestKey = `${sourceBranchesKey}\0${refreshKey}\0${sourceBranchesRetryKey}\0${headSha ?? ""}`;
  const activeRequestKeyRef = useRef(requestKey);
  // Reset-on-request-change during render (mirrors the synchronous resets the
  // effect used to do on entry). Starts as null so the mount pass applies it
  // too — the old effect ran on mount and set the same values.
  const [prevSourceBranchesKey, setPrevSourceBranchesKey] = useState<string | null>(null);
  const hasSourceBranchBridge = typeof readBridge().gitGetWorktreeSourceBranch === "function";
  if (prevSourceBranchesKey !== sourceBranchesKey) {
    setPrevSourceBranchesKey(sourceBranchesKey);
    if (!effectiveBranch || !effectivePrKey || !hasSourceBranchBridge) {
      setSourceBranchLoading(false);
      setSourceBranches(null);
    } else {
      setSourceBranchLoading(true);
      setSourceBranches(null);
    }
  }

  useEffect(() => {
    activeRequestKeyRef.current = requestKey;
    if (!effectiveBranch || !effectivePrKey) {
      return;
    }
    let isActive = true;
    const capturedKey = requestKey;
    const sourceProjectLocation: ProjectLocation =
      projectLocationKind === "wsl"
        ? {
            kind: "wsl",
            distro: projectLocationDistro!,
            linuxPath: projectLocationPath,
            uncPath: projectLocationUncPath!,
            ...(projectRemoteServerId ? { remoteServerId: projectRemoteServerId } : {}),
          }
        : projectLocationKind === "posix"
          ? {
              kind: "posix",
              path: projectLocationPath,
              ...(projectRemoteServerId ? { remoteServerId: projectRemoteServerId } : {}),
            }
          : {
              kind: "windows",
              path: projectLocationPath,
              ...(projectRemoteServerId ? { remoteServerId: projectRemoteServerId } : {}),
            };
    const bridge = readBridge();
    if (typeof bridge.gitGetWorktreeSourceBranch !== "function") {
      return;
    }
    const sourceBranchesRequest =
      fetchBranches &&
      supportsReviews &&
      ghAvailable &&
      typeof bridge.gitListBranches === "function"
        ? bridge
            .gitListBranches({
              projectLocation: sourceProjectLocation,
              includeRemote: true,
            })
            .then((result) => result.branches)
            .catch((error) => {
              if (isActive) {
                toast.danger(friendlyError(error), {
                  actionProps: {
                    children: t`Retry`,
                    onPress: () => {
                      if (isActive) setSourceBranchesRetryKey((key) => key + 1);
                    },
                  },
                });
              }
              return null;
            })
        : Promise.resolve(null);
    bridge
      .gitGetWorktreeSourceBranch({
        projectLocation: sourceProjectLocation,
        branch: effectiveBranch,
        ...(preferredSourceBranch ? { sourceBranchOverride: preferredSourceBranch } : {}),
      })
      .then(async (result) => {
        const branches = await sourceBranchesRequest;
        if (!isActive || activeRequestKeyRef.current !== capturedKey) return;
        setSourceBranches(branches);
        useGitStore.getState().setWorktreeSourceInfo(effectivePrKey, {
          sourceBranch: result.sourceBranch,
          commitsAhead: result.commitsAhead,
          sourceAhead: result.sourceAhead,
        });
      })
      .catch(() => {
        if (!isActive || activeRequestKeyRef.current !== capturedKey) return;
        setSourceBranches(null);
        useGitStore.getState().setWorktreeSourceInfo(effectivePrKey, {
          sourceBranch: null,
          commitsAhead: 0,
          sourceAhead: 0,
        });
      })
      .finally(() => {
        if (isActive && activeRequestKeyRef.current === capturedKey) {
          setSourceBranchLoading(false);
        }
      });
    return () => {
      isActive = false;
    };
  }, [
    effectiveBranch,
    effectivePrKey,
    fetchBranches,
    ghAvailable,
    supportsReviews,
    preferredSourceBranch,
    projectLocationDistro,
    projectLocationKind,
    projectLocationPath,
    projectRemoteServerId,
    projectLocationUncPath,
    requestKey,
    t,
  ]);

  // Fetch PR data on mount / refreshKey change for both worktree and
  // non-worktree modes.  Worktree PR data is also polled by the periodic
  // refreshGitProject cycle, but that cycle may not have run yet when the
  // panel is first opened — leaving the PR section blank after a "commit &
  // create PR" action or when reopening the panel.
  const prDataRequestKey = `${effectiveBranch ?? ""}\0${effectivePrKey ?? ""}\0${projectLocationKind}\0${projectLocationPath}\0${projectLocationDistro ?? ""}\0${projectLocationUncPath ?? ""}\0${projectRemoteServerId ?? ""}\0${refreshKey}`;
  const activePrDataKeyRef = useRef(prDataRequestKey);
  useEffect(() => {
    activePrDataKeyRef.current = prDataRequestKey;
    if (!pollPr || !supportsReviews || !ghAvailable || !effectiveBranch || !effectivePrKey) return;
    let isActive = true;
    const capturedKey = prDataRequestKey;
    const pollLocation: ProjectLocation =
      projectLocationKind === "wsl"
        ? {
            kind: "wsl",
            distro: projectLocationDistro!,
            linuxPath: projectLocationPath,
            uncPath: projectLocationUncPath!,
            ...(projectRemoteServerId ? { remoteServerId: projectRemoteServerId } : {}),
          }
        : projectLocationKind === "posix"
          ? {
              kind: "posix",
              path: projectLocationPath,
              ...(projectRemoteServerId ? { remoteServerId: projectRemoteServerId } : {}),
            }
          : {
              kind: "windows",
              path: projectLocationPath,
              ...(projectRemoteServerId ? { remoteServerId: projectRemoteServerId } : {}),
            };
    const previousPr = useGitStore.getState().prData[effectivePrKey];
    pollBranchPr({ projectLocation: pollLocation, branch: effectiveBranch }, project.id)
      .then((pr) => {
        if (!isActive || activePrDataKeyRef.current !== capturedKey) return;
        if (isMergedPrRegression(useGitStore.getState().prData[effectivePrKey], pr, previousPr))
          return;
        useGitStore.getState().setPrData(effectivePrKey, pr);
      })
      .catch(() => {});
    return () => {
      isActive = false;
    };
  }, [
    pollPr,
    supportsReviews,
    ghAvailable,
    effectiveBranch,
    effectivePrKey,
    projectLocationKind,
    projectLocationPath,
    projectLocationDistro,
    projectLocationUncPath,
    projectRemoteServerId,
    project.id,
    prDataRequestKey,
  ]);

  return { sourceBranchLoading, sourceBranches };
}
