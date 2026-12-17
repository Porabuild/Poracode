// Rust holds the namespace across backend restarts and probes data custody
// before admitting the shell. Retry only contention with a quitting owner.
import {
  HostOwnerLease,
  HostRootInUseError,
  readHostOwnerRecord,
} from "@/shared/hostOwnership/hostOwnerLease";
import { resolveDesktopHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";

/** Bounded wait-and-reprobe for a concurrently releasing owner (3 x 500ms). */
const REPROBE_ATTEMPTS = 3;
const REPROBE_DELAY_MS = 500;

export interface ReprobeOptions {
  attempts?: number;
  delayMs?: number;
}

/**
 * Acquire the desktop owner lease, re-probing a bounded three times (500ms
 * apart) while a concurrently quitting owner still holds it, so the common
 * launch race ends in success and only a genuinely held root fails loudly.
 */
export async function acquireDesktopOwnerLeaseWithReprobe(
  baseDir: string,
  options: ReprobeOptions = {},
): Promise<HostOwnerLease> {
  const attempts = options.attempts ?? REPROBE_ATTEMPTS;
  const delayMs = options.delayMs ?? REPROBE_DELAY_MS;
  const paths = resolveDesktopHostRootPaths(baseDir);
  for (let attempt = 0; ; attempt++) {
    try {
      return await HostOwnerLease.acquireNative(paths, "desktop");
    } catch (error) {
      if (!(error instanceof HostRootInUseError) || attempt >= attempts) throw error;
      const owner = readHostOwnerRecord(paths);
      console.info(
        `[poracode] this profile is still owned by a ${owner?.kind ?? "previous"} owner ` +
          `(pid ${owner?.pid ?? "unknown"}); re-probing (${attempt + 1}/${attempts})…`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export const admitDesktopManagedOwner = acquireDesktopOwnerLeaseWithReprobe;
