# SQLite Write-Surface Inventory (Slice 5b)

> Historical record. Paths named below may no longer exist.

Measured static inventory of every production (non-test, non-fixture) TypeScript module in `src/` referencing `getSqlite()`, produced to bound Phase 5 (control-plane writer transfer) under `.agents/docs/rust-migration-endgame.md`.

## Summary counts

| Category                                   |       Count | Notes                                                                                                                        |
| ------------------------------------------ | ----------: | ---------------------------------------------------------------------------------------------------------------------------- |
| Production files referencing `getSqlite()` |      **56** | Excludes `*.test.ts(x)`, `*.testFixtures.ts`, `*.processFixture.ts`, `*.crashFixture.ts`, `*Fixture.ts`                      |
| Read-only `getSqlite()` callers            |      **31** | `SELECT` / `PRAGMA` / read-snapshot `BEGIN` / quiesce lifecycle checks                                                       |
| Authoritative SQLite writer modules        |      **25** | 24 under `src/host/db/`, 1 under `src/host/profile/` (`usageLedger.ts`)                                                      |
| Writer modules using explicit transactions | **21 / 25** | 4 single-statement writers (`experimentStore.ts`, `mainCreatedThreads.ts`, `terminalScrollback.ts`, `threadHousekeeping.ts`) |

## Transaction-coupling clusters (25 writer modules)

Writers group into 6 domain clusters by shared tables and cross-table transactions:

### 1. Projects, threads, notes, and `app_state` (core control plane)

Coupled by transactions spanning `projects`, `threads`, `project_notes`, and `app_state`.

| Module                                | Tables written                                                                                 | Explicit tx |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- | :---------: |
| `src/host/db/connection.ts`           | Base DDL + cleanup (`checkpoint_revert_operations`, `remote_command_receipts`, `usage_events`) |     yes     |
| `src/host/db/projectsThreads.ts`      | `projects`, `threads`, `project_notes`, `app_state`                                            |     yes     |
| `src/host/db/sync.ts`                 | `projects`, `threads`, `project_notes`, `app_state`                                            |     yes     |
| `src/host/db/catalogIntents.ts`       | `projects`, `threads`                                                                          |     yes     |
| `src/host/db/notes.ts`                | `project_notes`                                                                                |     yes     |
| `src/host/db/experimentIntents.ts`    | `threads`                                                                                      |     yes     |
| `src/host/db/experimentStore.ts`      | `app_state`                                                                                    |     no      |
| `src/host/db/mainCreatedThreads.ts`   | `main_created_threads`                                                                         |     no      |
| `src/host/db/sessionImportJournal.ts` | `threads`, `app_state`                                                                         |     yes     |
| `src/host/db/threadHousekeeping.ts`   | `threads`                                                                                      |     no      |
| `src/host/db/worktreeLinks.ts`        | `threads`                                                                                      |     yes     |

### 2. Runtime items, turns, context usage, and scrollback (hot write path)

Coupled around `thread_runtime_items`, `thread_completed_turns`, `thread_context_usage`, and `threads` revision bumps.

| Module                              | Tables written                                              | Explicit tx |
| ----------------------------------- | ----------------------------------------------------------- | :---------: |
| `src/host/db/runtimeItems.ts`       | `thread_runtime_items`, `thread_completed_turns`, `threads` |     yes     |
| `src/host/db/runtimeItemsWriter.ts` | `thread_runtime_items`, `thread_context_usage`              |     yes     |
| `src/host/db/terminalScrollback.ts` | `thread_terminal_scrollback`                                |     no      |

### 3. Memory store (self-contained 8-table subsystem)

No cross-table writes outside `memory_*`.

| Module                       | Tables written                                                                                                                                                            | Explicit tx |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------: |
| `src/host/db/memoryStore.ts` | `memory_candidates`, `memory_capture_spool`, `memory_dream_runs`, `memory_entries`, `memory_meta`, `memory_skill_suggestions`, `memory_thread_state`, `memory_tombstones` |     yes     |

### 4. Automation, schedules, and PR watches

Independent operational tables with transactional admission/state transitions.

| Module                        | Tables written        | Explicit tx |
| ----------------------------- | --------------------- | :---------: |
| `src/host/db/schedules.ts`    | `scheduled_tasks`     |     yes     |
| `src/host/db/scheduleRuns.ts` | `scheduled_task_runs` |     yes     |
| `src/host/db/prWatches.ts`    | `pr_watches`          |     yes     |

### 5. Operational journals, search index, forks, and workspace grants

Mostly self-contained tables; `threadWorkspaceGrants.ts` also updates `threads`.

| Module                                      | Tables written                                                 | Explicit tx |
| ------------------------------------------- | -------------------------------------------------------------- | :---------: |
| `src/host/db/checkpointRevertOperations.ts` | `checkpoint_revert_operations`                                 |     yes     |
| `src/host/db/conversationSearch.ts`         | `conversation_search_documents`, `conversation_search_pending` |     yes     |
| `src/host/db/remoteCommandReceipts.ts`      | `remote_command_receipts`                                      |     yes     |
| `src/host/db/threadForks.ts`                | `thread_fork_contexts`, `thread_runtime_item_payload_origins`  |     yes     |
| `src/host/db/threadWorkspaceGrants.ts`      | `thread_workspace_grant_operations`, `threads`                 |     yes     |

### 6. Usage telemetry and token ledger

Independent append/rollup tables.

| Module                            | Tables written                                                    | Explicit tx |
| --------------------------------- | ----------------------------------------------------------------- | :---------: |
| `src/host/db/usageEvents.ts`      | `usage_events`                                                    |     yes     |
| `src/host/profile/usageLedger.ts` | `thread_token_usage`, `usage_token_ledger`, `usage_token_samples` |     yes     |

## Implication for long-term Rust writer architecture

- The write surface is bounded and already well-isolated: **24 of 25** writers live in `src/host/db/` and **1** in `src/host/profile/usageLedger.ts`. No renderer, supervisor provider adapter, or transport module writes to `state.sqlite` directly.
- Because cluster 1 (`projects`, `threads`, `project_notes`, `app_state`) and cluster 2 (`thread_runtime_items`, `threads`) share transactional edges, **no partial per-table Rust writer split is valid** under the single-owner invariant. The child-process Rust writer must own the complete `state.sqlite` connection and migration lifecycle behind a typed host-RPC boundary.
- **Dual-run parity verification** is implemented in `src/host/db/shadow/writeParityHarness.ts`: any candidate Rust writer command is exercised against an isolated clone of the same seed snapshot as the TypeScript oracle, then compared across every user table's canonical row set, sidecar cleanliness, and `compareShadowSnapshot` output.
