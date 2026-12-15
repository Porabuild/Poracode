/**
 * Time budgets for the app-controls MCP server.
 *
 * A client drops a tool call once its per-server deadline passes, while the
 * host keeps running the operation. A deadline shorter than the slowest tool
 * therefore reports a failure for work that still completes: a commit whose
 * hooks run for minutes, a push waiting for a Git permit, or a bounded wait.
 * The client deadline below stays above every bounded wait declared here.
 */

/** Default and hard cap of one `wait_for_thread` call. */
export const APP_CONTROLS_THREAD_WAIT_DEFAULT_SECONDS = 600;
export const APP_CONTROLS_THREAD_WAIT_MAX_SECONDS = 1_800;

/** Default and hard cap of one `gh_get_pr` wait for pull request checks. */
export const APP_CONTROLS_PR_CHECKS_WAIT_DEFAULT_SECONDS = 600;
export const APP_CONTROLS_PR_CHECKS_WAIT_MAX_SECONDS = 1_500;

/** Client deadline for one app-controls tool call, with room to deliver the reply. */
export const APP_CONTROLS_MCP_TIMEOUT_MS = (APP_CONTROLS_THREAD_WAIT_MAX_SECONDS + 60) * 1_000;
