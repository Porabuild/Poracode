---
name: finalize
description: Finalize the current Poracode worktree with deep-review, manual QA, issue fixes, verification, commit, push, PR creation or update with screenshots where they help review, and merge after checks pass. Use when the user says Finalize or requests the complete workflow. Creating this skill does not invoke it.
---

# Finalize

The user's invocation authorizes this entire workflow, including readiness and merge. Honor narrower instructions.
Stay in the current worktree and keep its existing non-master branch. Preserve unrelated changes and staged work.
If the target or ownership is genuinely ambiguous, resolve it before publication.

1. Read repository instructions and inspect the full intended diff from the merge base with `origin/master`, including committed,
   staged, unstaged, and untracked work. Record the starting branch, HEAD, and paths.
   Run `bun run ci:local overlaps` up front so overlapping edits in shared contracts or `.po` catalogs with active
   worktrees are known before review and queue entry; when reconciling conflicting locale catalogs after a merge, run
   `node scripts/merge-po-catalogs.mjs` followed by `bun run i18n:extract`.
   Keep a compact record of completed checks, their commands/results, and the tree or affected files they covered.
   Start with the implementation results and any running checks. Wait for the existing job once.
   Follow the integration rule in `AGENTS.md` before QA. Entering Finalize never requires a base update.
2. Run `deep-review` in bounded fix mode over the intended diff. Scale reviewers to the surfaces actually changed
   (two reviewers for single-surface UI diffs; three or four only for multi-surface or elevated-risk diffs).
   Validate findings and fix confirmed **Important** defects and clear low-churn Nits without launching speculative
   multi-file redesigns of already-approved work or unrelated cleanup. When Finalize makes no code edits, reuse
   passing implementation checks (`--reuse-passed`) and valid screenshots instead of re-running them.
3. Use `interactive-testing` for real manual QA of affected app behavior, with an isolated managed session. Add
   `provider-chat-smoke` or `mobile-apps` when applicable. Record real interactions and outcomes; tests do not replace
   manual QA. A diff that ships no runtime code or assets (docs, agent instructions, CI workflows, tests, or tooling
   that leaves the built app unchanged) has nothing to exercise: launch no app and record QA as not applicable, with
   the reason. Before launching, choose the screenshot level defined in `pull-request` and take its shots in this
   QA session once the UI is final. Only the before/after level needs a baseline worktree, install, and session;
   skip them otherwise. When that pass finishes, delete its smoke session directory, as interactive-testing requires.
   Finish heavy app builds before starting local tests; avoid overlapping baseline/branch builds and test runs.
   Reuse valid captures and managed builds while their relevant source, fixtures, and runtime inputs are unchanged.
4. Fix confirmed QA issues. Follow the `verify` skill for the whole branch. For a previous focused pass
   use `bun run test --since origin/master --reuse-passed` under that skill's reuse rules. Carry the
   same evidence through publication. Use the full gate for broad diffs or when the planner falls
   back to the full unit suite. Run applicable conditional checks once. Use local CI for platform-specific
   diagnosis or requested reproduction. Report hosted-only checks in the PR, including macOS jobs
   skipped on Windows, and verify them before merge.
   Repeat failed or invalidated checks. For docs-only edits, run the applicable formatting and skill tests.
   Diagnose failures before retrying. Rerun complete failing files after resolving the cause.
   For host contention, stop owned competing work and use supported
   worker limits without changing test thresholds. Preserve and report the original failures and retry results.
   Unavailable required QA or an unresolved red gate blocks merge.
5. Use `commit` and `pull-request` to publish the verified branch and create or update its PR against `master`.
   Finalize requests a ready PR. Include final verification/QA evidence and the screenshots the chosen level calls
   for. How verified distinguishes local results, PR checks and integration checks.
6. Monitor checks for the latest pushed SHA. When CI fails, do not use GitHub CI to test speculative fixes or trigger
   repeated reruns: collect all failing job logs, reproduce and fix every in-scope failure locally, verify locally that
   everything passes (for a failed test shard, run its failing files locally with `bun run vitest run <files>` before
   and after the fix; for cross-OS failures, audit sibling targets/tests locally before pushing), then push one
   consolidated follow-up commit and refresh the PR description as needed. Every push requires a fresh CI assessment.
   Confirm suspected unrelated failures on unchanged `origin/master`; do not change unrelated code or bypass checks. Wait
   between meaningful state changes with `gh_get_pr` and `waitForChecks: true`, which returns when no check is
   pending or one fails. Coordinate with an active PR Watch repair
   or the owner of a shared failure before starting another fix.
7. Read fresh exact-number PR state. Verify the PR head equals the intended pushed commit, all applicable checks
   passed, required reviews are satisfied, and GitHub permits the merge. Empty/pending/cancelled checks are not green.
   Merge with the configured method, `expectedHeadSha` set to the verified SHA, and without admin override. If the
   internal tool lacks that field, use `gh pr merge <number> --<method> --match-head-commit <verifiedSha>`.
   On a queue-managed base omit the CLI strategy. Submit the verified head once. While queued (`isInMergeQueue: true`),
   wait with `gh_get_pr` and `waitForMergeQueue: true` without pushing base updates (do not use `gh event listen`, which
   does not emit merge-queue removal events, and avoid manual timer polling loops). If removed (`mergeQueueOutcome: "removed"`),
   inspect the merge-group failure or conflict before repairing and re-entering. Recheck the head after any new push.
   Read back until GitHub confirms `merged`.
   Missing screenshots that the chosen level requires also block merge.
8. Refresh Poracode's state with `gh_get_pr` and `git_status` for the same project/worktree. Prefer its internal
   `git_*` and `gh_*` tools throughout, and `review_edit` for title/body edits. Use CLI only when tools lack an
   operation. Use `gh_attach_pr_files` for uploads and `github_actions` with `get_log` for failed steps. Follow each with an internal read to synchronize the UI. On older hosts, inspect tool schemas
   and use exact-number CLI readback if the result omits core PR state.

Continue autonomously through ordinary failures. Stop for a concrete external blocker, ambiguous scope, required
human review, or a repair that fails twice without a new diagnosis. State the PR URL, SHA, failing requirement and
next step. Never force-push, weaken tests, skip hooks, or delete the current worktree. Report the confirmed merge
and concise verification/QA evidence; do not claim completion while GitHub only queued the merge.
