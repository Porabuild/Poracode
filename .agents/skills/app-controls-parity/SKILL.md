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
  `projects.rs`) and handle it in `dispatch.rs`. Input schemas are hand-written
  JSON in the Rust specs, not derived from the shared validator; `args.rs`
  holds every call to the advertised schema.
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

What the Rust host does not offer is listed under
[Rust host gaps](#rust-host-gaps).

## Thread entry points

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

Delegation is the separate Crossagents server, not an app-controls tool. The host
advertises every name in `BUILT_IN_MCP_SERVER_TOOL_NAMES.crossagents`. Saved
task-tag routes and remembered choices are written through the settings owner in
the format the settings screen reads. A delegated child gets the parent's saved
and built-in MCP servers under the parent's switches, never Crossagents.
`run_workflow` refuses Windows hosts and WSL parents, and workflows do not
survive a host restart. Gaps: `list_agents` does not add the crew's role list,
and a continued crew session does not check that its context length is still
offered.

Project Notes use `get_project_notes` and `update_project_notes`. Desktop,
web/PWA, iOS, and Android share the host revision check. Once a project has a
guarded save, older clients may read it and cannot replace it without a revision.

`manage_memory` uses Memory Settings entry fields and the paired catalog's
host validation. MCP requires a verified calling thread, binds project
operations to its scope, and preserves incognito mode.
The same tool uses the Memory Settings Dream and undo commands, the composer's
thread mode command, and the Skills panel's suggestion actions. Dream runs
coalesce across entry points, and suggestion decisions use exact pending IDs.
`sync` asks the desktop client that owns the paired grants, as **Sync now** does,
and is refused without one. Dream consolidates by rule; no model is called.

`manage_experiment` reads this host's experiments and applies rename and manual
crown selection under the store-wide revision check. Stats use the stored
candidate checkout and base commit. Judge cancellation uses the existing
supervisor procedure. Launch, judge, merge, publication, and cleanup are
desktop client workflows: the host checks the revision and calling thread,
relays one request per `operationKey` over `experiment-workflow`, and refuses
them without an owning desktop.

`handoff_thread` chooses between transcript access and attached context, then
switches the thread in place or starts a fork or replacement. A chat history is
sized to the target's context window; inline context, used when the attachment
cannot be written, is capped at 50,000 characters.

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
Provider installation uses the supervisor's existing registry and updater
operations.
Provider profiles use the settings owner's guarded writes, the app's
environment sealing and dependency validation, and atomic removal of
profile-scoped settings. Local provider configs use the same action. Ollama
downloads and context-variant preparation remain UI workflows using the
authorized host terminal, and native profile management is planned.

Project composer settings use `get_project` and `set_project_draft_config`
over the host's narrow catalog command. `list_installed_agents` projects
provider options with the same presentation and project-environment helpers
as the New Thread composer.

Saved project actions use `project_action`. The host owns the runs: each is a
shell that ends with the action's own exit status, so no prompt is awaited and
no command is typed. Runs live until the host stops. Clients start their own
action shells, so there is no matching client command.

Integrated workspace shells use `manage_terminal`. Launch reuses the app's
supervisor shell start. Other actions bind the checkout at the supervisor
before accessing the PTY. Tab focus and layout belong to the client.

The host-only Git tools batch explicit staging paths, read history with
`git_log` and `git_range_diff`, and read job output with `github_actions`
and `get_log`. GitHub PR uploads and automatic merge use the owning
supervisor's forge selection. No renderer or native route is added.

`git_sync` uses the same supervisor fetch, pull, push, and compound sync
operations as the Git panel. `merge_worktree` accepts the panel's
stash preservation and recovery inputs for a registered checkout.
`git_repository` and `git_branch` reuse Git initialization, remote
registration, and branch commands. `git_branch` never detaches another
worktree to take its branch; only the app's branch picker does.
`create_worktree` reuses the supervisor checkout and the project's host placement and copy settings.
`git_file_content` reads the Git panel's HEAD, index, or working-tree
comparison through the existing host procedure. Each side pages independently.
`generate_commit_message` and `generate_pr_summary` use the app's one-shot
generators with the same project scope, explicit model selection, language,
and branch-range inputs.
`review_manage` reuses the account-scoped forge commands for labels,
reviewer assignments, viewed files, comment edits, reactions, and inline
reviews. Writes use command receipts through the owning host.
Projects with several repositories use the shared worktree set
(`native/hostd/src/repositories/worktree_set.rs`). `create_thread`,
`move_thread_to_worktree`, `create_schedule` and `update_schedule` take
`repositories`; `move_thread_to_worktree` and the app's
`moveThreadToRepositoryWorktree` run one service in
`thread_commands/moving.rs`. `add_repository` mirrors the app's Add repository
dialog for the calling thread. It asks through the thread's own request surface
(`details.kind` is `add_repository`), or adds at once and leaves a notice when
the thread has full access. Terminal threads cannot show the request, so the
tool refers to the user. The Git tools other than `git_status` and `git_diff`
take no `repository` yet.
`create_worktree` refuses a project without a repository of its own, because
only a thread folder can hold its repositories. The user alone makes a project
from folders, adds, removes or configures its repositories, and restores the
branch of one (`createProjectFromFolders`, `addProjectRepository`,
`removeProjectRepository`, `updateProjectRepository`,
`restoreRepositoryBranch`); these have no tool.
`remove_worktree` checks the selected registration and open threads before
passing the app's force and branch-deletion choices to the Git supervisor.

Agents leave these tools for a shell when a call fails for a reason unrelated
to Git. Keep the client deadline in `src/shared/appControlsMcpTiming.ts` above
every bounded wait and above hook-running commits. Give an agent one call for
a step it would otherwise poll from a shell, as `gh_get_pr` does with
`waitForChecks`. Report an empty state as data: a pull request without checks
returns an empty list. Dispatch retries reads and staging that a busy Git queue
refused, and tells the caller how to continue for other operations.

`thread_transfer` asks the desktop client, which holds the pairing grants for
both hosts, and refuses without it. The source host checks the thread, keys the
move by `operationKey` in the command receipts, only looks up a move whose
outcome it lost, and archives the source once the destination confirms.
`open_thread` and `notify_user` go to the desktop window and report `opened` or
`delivered` as false when no desktop confirms.

The device tools act on the calling thread's own lease in the host's device
workspace (`device_workspace/agent.rs`), so busy, limit and expiry rules match a
client's. They need a session token bound to the thread and the Devices plugin
on. The lease ends with its thread, with the host, or after a lifetime without
use. `control_device` with `fold` moves an iPhone Duo's hinge through the live
preview hub, so it works only on a Mac whose hub is staged and qualified.

Window placement, pane focus, and local draft editing are client actions. So is
the image canvas, with its page captures and comments: it only fills a draft.

Experimental runtime preferences (`bloodHelpersBackend`, `bloodFrontend`) are user-only. Paired clients with write access can change their selected host, while `update_settings` rejects both keys. Only the owning desktop can relaunch itself.

Telemetry consent (`privacy` in shared settings) is deliberately user-only:
`update_settings` refuses the key so an agent can never grant or revoke
analytics/crash-report consent. There is no MCP counterpart by design; the
controls live in Settings → Privacy and the first-run choice (see
`docs/TELEMETRY.md`).

## Rust host gaps

Register a tool only when the host command behind it works. A tool that reports
success for an action the host does not perform is worse than none. Until then
keep it out of the bundled skills and `BUILT_IN_MCP_SERVER_TOOL_NAMES` too.

Registered with less than the app does:

- `manage_provider_hooks` has no Codex hooks (Node ran Codex with a private
  `CODEX_HOME`, which the host does not set up) and none inside WSL.
- Pull request tools on GitLab, Gitea, Forgejo and GitCafe cover only part of
  what they do on GitHub, and those hosts have no automatic fixes
  (`native_supervisor/forges/capabilities.rs`).

The other provider account tools are registered, and the host refuses what it
cannot do: model routes are DeepSeek only and packages OpenCode only, neither
inside WSL; sign-in and account listing cover only providers in
`providers/account_support.rs`.
