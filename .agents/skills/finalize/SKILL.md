---
name: finalize
description: Finalize the current Poracode worktree with deep-review, manual QA, issue fixes, verification, commit, push, PR creation or update with screenshots where they help review, and merge after checks pass. Use when the user says Finalize or requests the complete workflow. Creating this skill does not invoke it.
---

# Finalize

The user's invocation authorizes this entire workflow, including readiness and merge. Honor narrower instructions.
Stay in the current worktree and keep its existing non-master branch. Preserve unrelated changes and staged work.
If the target or ownership is genuinely ambiguous, resolve it before publication.

1. Read repository instructions and inspect the full intended diff against `origin/master`, including committed,
   staged, unstaged, and untracked work. Record the starting branch, HEAD, and paths.
   Keep a compact record of completed checks, their commands/results, and the tree or affected files they covered.
   Reuse evidence from this session when its inputs are unchanged; committing alone does not invalidate it.
2. Run `deep-review` in fix mode. Validate findings and fix in-scope issues without unrelated cleanup.
3. Use `interactive-testing` for real manual QA of affected app behavior, with an isolated managed session. Add
   `provider-chat-smoke` or `mobile-apps` when applicable. Record real interactions and outcomes; tests do not replace
   manual QA. A diff that ships no runtime code or assets (docs, agent instructions, CI workflows, tests, or tooling
   that leaves the built app unchanged) has nothing to exercise: launch no app and record QA as not applicable, with
   the reason. Before launching, choose the screenshot level defined in `pull-request` and take its shots in this
   QA session once the UI is final. Only the before/after level needs a baseline worktree, install, and session;
   skip them otherwise. When that pass finishes, delete its smoke session directory, as interactive-testing requires.
   Finish heavy app builds before starting local tests; avoid overlapping baseline/branch builds and test runs.
   Reuse valid captures and managed builds while their relevant source, fixtures, and runtime inputs are unchanged.
4. Fix confirmed QA issues, then verify the final tree at the scope of its diff, plus every applicable conditional gate.
   A focused diff uses the verify skill’s focused gate over the whole branch: lint and format the changed files, run
   `bun run typecheck --force`, and run `bun run test --since origin/master`, which runs the affected Vitest, Node and
   TUI tests. Escalate to the full gate (`bun run verify`) and the verify skill’s local CI procedure for every affected
   OS and shard when the diff crosses shared runtime, IPC, build or test configuration, or native/Rust code, when
   `bun run test` reports that it fell back to the full suite (`Running the full unit suite`), or when the user asks.
   CI still runs the full suite for every non-docs PR, so it backs up a focused gate; do not use it as the test loop,
   and handle what it reports as step 6 describes. On Windows, skip local macOS jobs, report them in the PR
   and verify them in hosted CI before merge. For the full gate, missing required local results block publication.
   Run the gate once, then rerun only failed checks or checks invalidated by subsequent
   changes. A docs-only edit requires its applicable format/skill validation, not another
   app build, UI capture, or product test suite. Diagnose failures before retrying. For test failures, rerun the
   complete failing files after resolving the cause; for host contention, stop owned competing work and use supported
   worker limits without changing test thresholds. Preserve and report the original failures and retry results.
   Unavailable required QA or an unresolved red gate blocks merge.
5. Use `commit`, fetch `origin` and merge the latest `origin/master` into the working branch (re-running affected checks if the merge brings in changes), push the intended branch, and use `pull-request` to create or update its PR against `master`.
   Finalize requests a ready PR. Include final verification/QA evidence and the screenshots the chosen level calls
   for. How verified lists the local checks and whether CI runs the full test suite for this diff
   (`scripts/ci-change-scope.mjs` decides).
6. Monitor checks for the latest pushed SHA. When CI fails, do not use GitHub CI to test speculative fixes or trigger
   repeated reruns: collect all failing job logs, reproduce and fix every in-scope failure locally, verify locally that
   everything passes (for a failed test shard, run its failing files locally with `bun run vitest run <files>` before
   and after the fix; for cross-OS failures, audit sibling targets/tests locally before pushing), then push one
   consolidated follow-up commit and refresh the PR description as needed. Every push requires a fresh CI assessment.
   Confirm suspected unrelated failures on unchanged `origin/master`; do not change unrelated code or bypass checks. Use
   CI status/watch operations between meaningful state changes; do not rerun valid local gates while waiting.
7. Read fresh exact-number PR state. Verify the PR head equals the intended pushed commit, all applicable checks
   passed, required reviews are satisfied, and GitHub permits the merge. Empty/pending/cancelled checks are not green.
   Merge with the configured method, `expectedHeadSha` set to the verified SHA, and without admin override. If the
   internal tool lacks that field, use `gh pr merge <number> --<method> --match-head-commit <verifiedSha>`. Read back
   until GitHub confirms `merged`. Missing screenshots that the chosen level requires also block merge.
8. Refresh Poracode's state with `gh_get_pr` and `git_status` for the same project/worktree. Prefer its internal
   `git_*` and `gh_*` tools throughout. Use CLI only when tools lack an operation, including PR attachment upload
   or title/body edits; follow each with an internal read to synchronize the UI. On older hosts, inspect tool schemas
   and use exact-number CLI readback if the result omits core PR state.

Continue autonomously through ordinary failures. Stop for a concrete external blocker, ambiguous scope, required
human review, or a repair that fails twice without a new diagnosis. State the PR URL, SHA, failing requirement and
next step. Never force-push, weaken tests, skip hooks, or delete the current worktree. Report the confirmed merge
and concise verification/QA evidence; do not claim completion while GitHub only queued the merge.
