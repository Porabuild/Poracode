---
name: app-controls-parity
description: Add or update Poracode MCP tools that mirror app actions. Use when comparing MCP with the UI, changing thread launch or worktree options, or updating the app-controls catalog.
---

# App-controls parity

Trace the UI action from its submitted values to the owner that applies the
effect. Check desktop, browser/PWA, iOS, and Android counterparts for host-owned
changes. Separate the command's user inputs from UI navigation, generated
identities, and transport metadata.

- Reuse the shared command schema, defaults, and owning service. The MCP adapter
  may resolve omitted values, translate an existing tool format, or fill in a
  host-owned identity. Keep scope and capability checks at the owner.
- Add the tool to `build_tool_catalog` in
  `native/hostd/src/app_controls/catalog.rs` (project tools are in
  `projects.rs`) and handle it in `dispatch.rs`. Gap: input schemas are
  hand-written JSON, not derived from the shared validator.
- List it in `BUILT_IN_MCP_SERVER_TOOL_NAMES` (`src/shared/contracts/`) for the
  app's permission controls. Only high-frequency hot-path operations set
  `direct`; all other operations are discovered via `poracode_discover` and
  dispatched through `poracode_read` (read-only) or `poracode_run` (mutating).
  Update the shipped `app-controls` skill and follow the
  [bundled plugin versioning rule](../../docs/versioning.md#bundled-plugin-versions)
  when the catalog or guidance changes.
- Set `read_only` on the spec; `transport.rs` derives the MCP hints from it. For
  a multi-action tool, set it false if any action mutates.
- Prove discovery and effects. Check `tools/list`, the actual handler, false
  values and omitted defaults, older requests, and one matching app action.
  Exercise both host compositions when the action is host-owned.
  When a client caches an editable view, verify that it can observe external
  changes and that a stale save cannot overwrite a newer host edit.
- Give agents the relevant scope, supported options, and continuation fields
  in the tool schema and description. Keep shared workflow guidance in the
  shipped skill. For large read results, offer a bounded page and preserve the
  existing response when callers omit the new inputs.

## Rust host

The tools live in `native/hostd/src/app_controls/`, one module per group. The
Node paths and helpers named above are history there: add the spec and handler
to the group's module, its effect to `annotations.rs`, and the module to the
source list in `mcpServer.test.ts`.

Thread and app tools not offered by the Rust host:

- `open_thread`, `notify_user`: no route from the host to the desktop window.
- `thread_transfer`: needs the desktop client's paired connections.
- `handoff_thread`: the handoff strategy and context formatting are not ported.
- `project_action`: the host has no saved-script run service.
- `manage_experiment` offers reads, rename, winner selection and judge
  cancellation. Its workflows belong to the desktop client.
- `thread_context` has no pending-request or transcript actions.

## Thread entry points

Gap: the Rust catalog is smaller than the former TypeScript one, which the rest
of this file describes. Of the names below it has `create_thread`,
`send_to_thread`, `update_thread`, `reopen_thread`, `thread_goal`,
`read_thread_history`, `stop_thread`, `get_project`, the Project Notes tools and
`git_sync`, and `gh_get_pr` (without `waitForChecks`). Memory uses
`memory_list`, `memory_save` and `memory_delete`. Check `catalog.rs` before
relying on any other name; a missing one is a parity gap to restore. Dispatch
also does not retry calls that a busy Git queue refused. `create_thread` passes
its arguments straight to `startThread` and creates no worktree.

| App action                                                    | MCP entry point                                        | Shared boundary                                                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Start in project, new worktree, or existing worktree          | `create_thread`                                        | Thread composer config, worktree creation options, registered checkout validation, supervisor launch, and host worktree preparation |
| Submit a message                                              | `send_to_thread`                                       | Thread input and prompt segments plus host resume when needed                                                                       |
| Rename, group, mark done, pin, archive, or file a Home thread | `update_thread`                                        | Thread metadata commands                                                                                                            |
| Reopen, manage follow-ups or edit a goal                      | `reopen_thread`, `thread_follow_ups`, `thread_goal`    | Host reopen and live provider runtime procedures                                                                                    |
| Inspect or restore file and conversation checkpoints          | `list_thread_checkpoints`, `restore_thread_checkpoint` | Backend compound checkpoint journal                                                                                                 |
| Page structured transcript items, item details, or turns      | `read_thread_history`                                  | Fenced host readers, exact continuation cursors, byte budgets, and durable history notices                                          |
| Fork or delete a conversation                                 | `fork_thread`, `delete_thread`                         | Durable thread commands used by interactive clients                                                                                 |
| Remove a checkout and its linked conversations                | `delete_worktree_group`                                | Complete group membership check, thread custody, cleanup scripts, and Git worktree removal                                          |
| Move a thread into a new worktree                             | `move_thread_to_worktree`                              | Confirmed retirement, Git checkout and optional change transfer, catalog assignment, and host reopen                                |
| Continue in another provider                                  | `handoff_thread`                                       | Shared handoff strategy and context formatting, host provider switch and replacement launch                                         |
| Move a thread to another machine                              | `thread_transfer`                                      | Existing paired desktop client selects and streams to the destination. The source host confirms archive after commit                |
| Reorder projects, threads and thread blocks                   | `reorder_project`, `reorder_thread`                    | Relative catalog transactions and bounded membership publication                                                                    |
| Unload a runtime                                              | `stop_thread`                                          | Supervisor close. Pane dismissal is owned by the interactive client                                                                 |

CLI conversation discovery and import use `list_importable_sessions` and
`import_session` with the app's filters, project selection, and transcript
replay. The owning host checks the provider's store and coalesces overlapping
imports.

`thread_context` uses the host’s usage reads, handoff transcript formatting,
provider extraction and cancellation. Pending request previews reuse the app’s
snapshot recovery parser and report user prompts with the thread’s live status.
Detailed previews use the same form parsers as the thread panel and expose
the visible question and field contracts.
Live replies bind the parent thread and request incarnation before dispatch.
Forwarded prompts reuse the subagent run's owner and request routing.

Project Notes use `get_project_notes` and `update_project_notes`. Desktop,
web/PWA, iOS, and Android share the host revision check. Once a project has a
guarded save, older clients may read it and cannot replace it without a revision.

`manage_memory` uses Memory Settings entry fields and the paired catalog's
host validation. MCP requires a verified calling thread, binds project
operations to its scope, and preserves incognito mode.
The same tool uses the Memory Settings Dream and undo commands, the composer's
thread mode command, and the Skills panel's suggestion actions. Dream runs
coalesce across entry points, and suggestion decisions use exact pending IDs.
Gap: the Rust host has no path to the desktop client that owns the paired grants,
so `sync` is refused and **Sync now** stays client-only. Dream consolidates by rule;
no model is called.

`manage_experiment` uses the owning desktop's experiment authority for reads,
rename, and manual crown selection. Mutations preserve the store-wide revision
check and notify the desktop projection. Stats use the stored candidate checkout
and base commit.
Launch, judge, merge, publication, and cleanup use the desktop's existing
workflows after private-port admission. The host claims an operation receipt
before dispatch. Judge cancellation uses the existing supervisor procedure.

`list_local_ports`, `open_local_port`, and `close_local_port` use the owning
desktop's Ports panel service. Close retains exact process identity validation.

Model routing and account controls use the existing supervisor operations.
`manage_model_providers` forwards revision-checked edits, preserves a stored
endpoint when an edit omits it, and keeps credentials write-only.
`manage_provider_credentials` exposes display accounts and exact removal IDs.
`manage_provider_plugins` uses provider-native package management and requires
an exact package target for changes.
`manage_provider_auth` uses the supervisor's sign-in and sign-out procedures.
Terminal sign-in opens the owning desktop's login overlay for the user.
Provider installation and hooks use the supervisor's existing registry,
updater and hook operations.
Provider profiles use the settings owner's guarded writes, the app's
environment sealing and dependency validation, and atomic removal of
profile-scoped settings. Local provider configs use the same action. Ollama
downloads and context-variant preparation remain UI workflows using the
authorized host terminal, and native profile management is planned.

Project composer settings use `get_project` and `set_project_draft_config`
over the host's narrow catalog command. `list_installed_agents` projects
provider options with the same presentation and project-environment helpers
as the New Thread composer.

Integrated workspace shells use `manage_terminal`. Launch reuses the app's
supervisor shell start. Other actions bind the checkout at the supervisor
before accessing the PTY. Tab focus and layout belong to the client.
`project_action` launches saved scripts through the same supervisor PTY.
Host-started action runs expose their terminal identity, output, exit status
and confirmed close independently of a client window.

The host-only Git tools batch explicit staging paths, read history with
`git_log` and `git_range_diff`, and read job output with `github_actions`
and `get_log`. GitHub PR uploads and automatic merge use the owning
supervisor's forge selection. No renderer or native route is added.

`git_sync` uses the same supervisor fetch, pull, push, and compound sync
operations as the Git panel. `merge_worktree` accepts the panel's
stash preservation and recovery inputs for a registered checkout.
`git_repository` and `git_branch` reuse Git initialization, remote
registration, and branch commands. `create_worktree` reuses the supervisor
checkout and the project's host placement and copy settings.
`git_file_content` reads the Git panel's HEAD, index, or working-tree
comparison through the existing host procedure. Each side pages independently.
`generate_commit_message` and `generate_pr_summary` use the app's one-shot
generators with the same project scope, explicit model selection, language,
and branch-range inputs.
`review_manage` reuses the account-scoped forge commands for labels,
reviewer assignments, viewed files, comment edits, reactions, and inline
reviews. Writes use command receipts through the owning host.
`remove_worktree` checks the selected registration and open threads before
passing the app's force and branch-deletion choices to the Git supervisor.

Agents leave these tools for a shell when a call fails for a reason unrelated
to Git. Keep the client deadline in `src/shared/appControlsMcpTiming.ts` above
every bounded wait and above hook-running commits. Give an agent one call for
a step it would otherwise poll from a shell, as `gh_get_pr` does with
`waitForChecks`. Report an empty state as data: a pull request without checks
returns an empty list. Dispatch retries reads and staging that a busy Git queue
refused, and tells the caller how to continue for other operations.

Thread transfer uses established desktop client grants for both hosts. The
standalone host does not own the browser's paired connections. Native clients
can open transferred threads through their existing paired catalog.
Window placement, pane focus, and local draft editing are client actions.

Telemetry consent (`privacy` in shared settings) is deliberately user-only:
`update_settings` refuses the key so an agent can never grant or revoke
analytics/crash-report consent. There is no MCP counterpart by design; the
controls live in Settings → Privacy and the first-run choice (see
`docs/TELEMETRY.md`).

## Rust host gaps

These tools are not registered until the host command behind them works. A tool
that reports success for an action the host does not perform is worse than none.

- `manage_provider_hooks`: the host cannot install or remove CLI hook plugins;
  the commands report them as unsupported.
- `list_devices`, `open_device`, `inspect_device`, `control_device` and
  `screenshot_device`: the host has no agent-owned device lease.
- `manage_provider_installation` `remove` does not stop the provider's live
  threads.

The other provider account tools are registered, and the host refuses what it
cannot do: model routes are DeepSeek only and packages OpenCode only, neither
inside WSL; sign-in and account listing cover only providers in
`providers/account_support.rs`.
