/**
 * Graceful `dispose` drain budget for callers with no outer deadline (non-quit
 * disposal). Covers the supervisor's own disposal (5s) + IPC flush (1s),
 * `managed_supervisor` exit grace (7s), and backend IPC flush/DB commit (1s).
 */
export const BACKEND_HOST_DISPOSE_TIMEOUT_MS = 8_000;

/**
 * Bound between SIGTERM and SIGKILL for a backend child that cannot run its
 * own SIGTERM handler (a synchronously blocked event loop). Combined with the
 * post-kill join reserve below, it leaves a 6s graceful drain inside
 * `APP_QUIT_CLEANUP_TIMEOUT_MS` (10s) — matching supervisor's 5s+1s drain and
 * pushing `SIGTERM` -> `SIGKILL` past `managed_supervisor`'s 7s exit wait
 * (6s + 2s = 8s) — while keeping `SIGKILL` + reap bounded inside the 10s quit
 * deadline and strictly longer than backend's `LATE_SHUTDOWN_EXIT_MS` (1.5s).
 */
export const BACKEND_HOST_FORCE_KILL_GRACE_MS = 2_000;
export const BACKEND_HOST_DISPOSAL_FORCE_KILL_RESERVE_MS = BACKEND_HOST_FORCE_KILL_GRACE_MS * 2;
