---
name: subagent-delegation
description: Coordinate explicitly requested delegation through research, scoped execution and verification with minimal parent overhead.
---

# Crossagents

Delegate only on an explicit user request in this thread; it persists. Honor chosen provider/model/reasoning/scope — child permissions never expand it.

## Start once

Use the skill path/ID in context; don't rediscover it. Resolve server-qualified names and only next-needed schemas in one pass; reuse loaded instructions, bindings and results. Batch setup in one code execution if supported, printing only key fields/evidence.

Known selections go straight to `spawn_agent`; `get_agent` for models, `list_agents` for providers. On a crew thread, `crew_instructions` lists the roles; spawn with `role`.

## Coordinate complete assignments

Delegate research, implementation and verification; you own architecture, dependencies, evidence and integration. For shared unknowns, collect read-only research first, settle decisions, then launch dependent work. Parallelize independent, non-overlapping tasks; never duplicate a worker's investigation or do its task while waiting.

Each brief: objective, settled decisions/references, exact write ownership (or read-only scope), constraints, acceptance checks, outcome format. Workers choose routine details, run focused checks, report once. No nested delegation unless assigned. Review candidates and consolidate corrections; reuse passing checks with unchanged inputs. Lane owners load their specialized instructions.

## Run and collect

Set a descriptive `name`. Launch independent tasks together via `tasks`; for known dependencies, wait for the earlier result and put what matters into the next brief. `fallbacks` name other agents to try when one fails to start (`retry_on="any-failure"` also after it started). A worker never gets more permission than this thread.

Spawn/steer wait by default; `background=true` only with useful independent work, then join all required results before ending the turn. Work survives turn completion, stops only on explicit parent Stop/close, and completion injects no parent message.

Waits default to 480 seconds (also the cap), returning early when done or input is needed; skip routine overrides. Keep joins in the same pending execution; resume a yielded harness call with its longest allowed wait. Elapsed time never justifies steering, cancelling or abandoning.

Treat reports as claims; verify key evidence. Use `get_status` or `full_output=true` only for a specific missing fact. Carry cursors; after `wait_mode="any"` join only remaining runs. Keep evidence in assigned ownership; runs are memory-only.

## Correct and reuse

After a complete result, send one consolidated correction via `steer_agent`. A completed worker resumes its provider session under the returned `run_id` (`continued_from` names the earlier run), once per run; old reports stay unchanged. Failed or cancelled runs are not resumed — spawn a new worker.

Active steering is rare: only a changed requirement, verified invalid assumption or unwaitable ownership conflict. Batch corrections, wait for the full result; further steers need a new material fact. Never send reminders or speculative suggestions. `accepted` means delivered, not processed — wait, don't resend.

Startup retries are default; replaying dispatched work needs explicit justification and authority. Use only options the live schema lists.
