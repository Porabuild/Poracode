/**
 * How long a connecting-type feed status (loading, reconnecting, or the
 * host's `not-found` before a remote shell registers) stays hidden. Opening a
 * remote terminal routinely passes through these states for under a second;
 * only one that outlasts this window is worth a banner.
 */
export const TERMINAL_FEED_STATUS_GRACE_MS = 2_000;
