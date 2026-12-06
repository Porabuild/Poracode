import { buildRemoteGitTargetInterests } from "@/shared/gitStateInterestPolicy";
import type { GitStateService } from "./GitStateService";

type PrewarmThreads = Parameters<typeof buildRemoteGitTargetInterests>[0];

/**
 * Builds the once-per-process host Git warm-up shared by the desktop and the
 * standalone server. The first call fetches remotes and refreshes the recent
 * remote-client targets so clients get warm state and stale tracking refs are
 * repaired at startup; later calls are no-ops. Fire-and-forget: failures
 * (including a disposed service) never surface to the caller.
 */
export function createGitStatePrewarm(
  gitStateService: Pick<GitStateService, "refreshInterests">,
  getThreads: () => PrewarmThreads,
): () => void {
  let prewarmed = false;
  return () => {
    if (prewarmed) return;
    prewarmed = true;
    try {
      const interests = buildRemoteGitTargetInterests(getThreads(), {
        includeRecentFallback: true,
      });
      if (interests.length === 0) return;
      void gitStateService.refreshInterests(interests, { fetchRemote: true }).catch(() => {});
    } catch {
      // Warm-up is best effort; a disposed service or unreadable store must not
      // fail the server start.
    }
  };
}
