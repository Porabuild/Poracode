# Multi-repo projects: plan

Status 2026-12-25: phases 1 and 2 are built; phases 3 and 4 are not. Written 2026-12-24 against `ce7de22ef8b`, built on `6d29e7f0d46`.
Repo names below (`acme-workspace`, `api`, `web-app`) are samples.

## Goal

One project can hold several git repositories. A thread works in the ones it needs, in isolation, and
review, commit, rewind, pull requests and cleanup cover all of them. Projects with one repository look and
behave exactly as today.

Layouts covered:

| Layout                               | Example                             | Root is a repo |
| ------------------------------------ | ----------------------------------- | -------------- |
| A. Superproject with submodules      | `acme-workspace/.gitmodules`        | yes            |
| B. Plain folder of repositories      | `~/work/acme/{api,web-app}`         | no             |
| C. Repository plus folders elsewhere | `acme` + `~/work/uploads`           | yes            |
| D. Separate folders, no common root  | `~/work/ui-gpui` + `~/work/ui-rune` | there is none  |

## Core decision: one thread folder

A worktree thread gets one folder that holds every selected repository's worktree. The agent starts in that
folder, so every agent works, with no extra-folder support needed and no proxy between the agent and its files.

```
<worktree root>/fix-login/        root worktree (layout A, C) or plain folder (B)
  api/                            worktree of api, branch fix-login
  web-app/                        worktree of web-app, branch fix-login
  search/                         not selected: stays empty
```

Native extra-folder settings are used only for direct work ("Branch" mode) in a layout C or D project, in phase 4.

**Where the folder goes.** Never inside one of the project's own repositories, except a superproject around its own
submodules. Layouts B, C and D always use the global worktree root, even when the project is set to keep worktrees
inside itself. Build tools search parent folders: with the thread folder under one Cargo workspace, Cargo refused to load
the other repo ("current package believes it's in a workspace when it's not"). Outside it, both loaded.

**Layout D has no root.** Opening the shared parent is not an answer: in the trial that parent held 77 repositories.
The project is created from picked folders. Its `location` is a small folder owned by the app, so existing code that expects
one location keeps working. A repo can belong to this project and also be a project of its own. Two folders with the same
name get a suffix in the thread folder.

## What we take from other apps, and what we avoid

| Taken                                                         | From        |
| ------------------------------------------------------------- | ----------- |
| Automatic discovery, thread folder, changes grouped by repo   | T3 Code     |
| Clear refusal before launch when an agent cannot do something | Synara      |
| One place to set each repo's base branch                      | Antigravity |
| Short description per repo that the agent can read            | OpenCode    |

| Problem seen elsewhere                             | Rule here                                                    |
| -------------------------------------------------- | ------------------------------------------------------------ |
| Rewind snapshots scan every repo; minutes of delay | Snapshot changed repos only; record HEAD for the rest        |
| Submodules cloned again for each worktree          | Use a worktree of the existing local clone; no download      |
| Cleanup skips multi-repo worktrees                 | Host records what it created and removes all of it           |
| Agent silently starts in the main checkout         | Creation is all or nothing; a failure never falls back       |
| Child threads get no repos, or all                 | Child threads inherit the parent's selection                 |
| Commit, push and PR work on one repo at a time     | One action covers the selected repos, with a result per repo |
| No way to add a repo during a thread               | The user or the agent can add one                            |

## Git behaviour that shapes the design

Checked with git 2.98.0 in disposable fixtures on macOS.

| Finding                                                                                                                                                                       | Consequence                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A new superproject worktree has empty submodule folders; a submodule's own worktree can be placed there                                                                       | Root first, then selected repos, from local data                   |
| A root snapshot records a submodule only as a commit id, not its edits                                                                                                        | Each repo needs its own snapshot                                   |
| `git submodule update --init` in the thread folder, unguarded, moves the repo off its branch, clones unselected repos and **breaks `git status` in the user's main checkout** | A guard is mandatory (below)                                       |
| `submodule.<name>.update=none` alone is bypassed by `--checkout`                                                                                                              | Not enough by itself                                               |
| Non-forced `worktree remove` refuses a worktree with submodules; the forced form deletes it                                                                                   | Remove inner repos first after our own checks, then force the root |

**Guard.** After creating the root worktree, set in that worktree's own config, for every submodule:
`submodule.<name>.active=false` and `submodule.<name>.update=none`, plus `submodule.recurse=false`.

With it, `submodule update` (plain, `--recursive --checkout`, `--checkout --force <path>`), `submodule sync`,
`foreach`, `checkout --recurse-submodules`, `clean -ffdx` and `reset --hard` in the root all left the repo on its
branch with edits kept, and the main checkout unchanged. `submodule deinit -f --all` still deletes the files, as
an explicit delete does; commits stay on the branch.

- It needs `extensions.worktreeConfig=true` in the superproject's shared config. That is a write to the user's
  repository, so it is documented, and it is made only when the first multi-repo worktree is created. If
  the shared config has `core.worktree` or `core.bare=true`, stop with an explanation; git requires those to be moved first.
- The bundled libgit2 (`git2 = 0.22.0` / `libgit2-sys = 0.19.0` in `native/git-helper/Cargo.toml`) supports this extension. Our helper has not been run against such a repo yet.
- Not tested: Windows, WSL, nested submodules, older git versions, IDE git integrations.
- A drift check still runs with each status refresh: branch differs from the recorded one, or HEAD is detached.

## Trial on two real cases

Run on scratch copies made from local data, macOS. Pushing was disabled and the original checkouts were only read.

|                      | Superproject, 7 submodules                                                         | Two UI component libraries, separate folders            |
| -------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Layout               | A                                                                                  | D                                                       |
| Discovery            | 8 repos in 0.2 s, linked worktrees skipped                                         | 77 repos if the parent is opened, so folders are picked |
| Create thread folder | root 0.2 s, two repos 2.8 s, no download                                           | about 1 s per repo                                      |
| Status, snapshot     | 3 repos 0.3 s, 2 snapshots 1.0 s                                                   | not timed                                               |
| Guard                | branch, edits and main checkout intact after update, sync, foreach, pull and reset | not needed                                              |

What the trial changed in this plan:

- **Workspace scripts that switch branches.** A sync script ran `submodule update --remote --rebase` (skipped by the guard) and
  then `git checkout <base>` in each repo. Git refused both times we tried it: once because the main checkout holds that branch, once
  because of uncommitted edits. A clean repo with a free base branch would still be moved, so the drift check stays necessary.
- **Scripts that start the whole app.** They expect every submodule. In a thread folder the unselected ones are empty.
  Terminals, setup scripts and agents therefore get `PORACODE_PROJECT_ROOT` (the main checkout) so a script can run unchanged
  services from there. The script needs a small change to use it; without that, select every repo it needs.
- **Dependencies.** `node_modules` and build output are not in a new worktree. Per-repo setup scripts are part of phase 2, not an extra.
- **Different default branches** (`main` and `master`) are normal. The control says "from default branches" and names a branch
  only when the user changed it.
- **Opposite instructions.** One library's guide forbids the APIs the other requires. The launch instructions must say that
  each repo's guide applies to that repo only.

**Agent run, layout D.** One Claude Code session started in the thread folder, with launch instructions listing both repos, added the
same small component to both libraries. It read both guides first, kept each library's own APIs apart and gave both versions
the same five calls. After one follow-up the new tests passed: 6 in one library, 3 in the other. Only the new tests were run, and only
this one agent was tried. What got in its way:

- **Toolchain per repo.** One library pins its Rust version, the other expects 1.100 without pinning it. The default 1.98.1 failed with a
  misleading "no matching package" error. An agent also inherits one environment, so an `.envrc` inside a repo is not applied at the
  thread root. The repo's description, which the agent reads at
  launch, is the place to say how to run its commands (for example `direnv exec .`).
- **Conventions carried across.** Two of three tests in the second library failed at first because they followed the first library's
  element naming. The instructions should tell the agent to run each repo's own tests before finishing.
- **Current folder.** The agent's shell moved between repos and some commands ran in the wrong one. Launch instructions should prefer
  explicit paths (`git -C <repo>`).

## Data

Migration 86 in `native/hostdb-writer`, mirrored in `src/shared/host/db/databaseRegistry.ts` with a new
`PINNED_REGISTRY_DIGEST`. Discovery results are never stored as truth; only user choices and resources we created are.

| Table                     | Key                    | Holds                                                                                                   |
| ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------- |
| `project_repositories`    | project, repo id       | path, source (found or added), description, base branch, hidden, setup script, copied-file patterns     |
| `worktree_repositories`   | worktree path, repo id | checkout path, branch, base ref and commit, created-by-us flag, state (`creating`, `ready`, `removing`) |
| `checkpoint_repositories` | thread, item, repo id  | HEAD commit, snapshot ref or none, safety snapshot ref, restore phase                                   |

- **Repo id:** path relative to the project root, empty for the root; a generated id for added folders. Compare paths with
  the existing `comparable_worktree_path`, which handles macOS and Windows forms. It returns WSL paths unchanged, so WSL
  repos need their own resolving inside the distro.
- **Deleting a layout D project** removes only the small folder the app created, never the folders the user added.
- **Selection belongs to the worktree**, because several threads can share one.
- `state` makes creation and removal recoverable after a crash: startup finishes `removing` rows and rolls back
  `creating` rows, touching only rows created by us.
- One rewind stays one row in the existing `checkpoint_revert_operations` journal. The safety snapshot and progress of
  each repo go in `checkpoint_repositories`, so a crash in the middle can be rolled back.
- `thread_pull_requests` (migration 85) is already keyed by repository, so it needs no change.
- No environment values per repo: they are often secrets, and the database stores plain text. Copied `.env` files cover the need.
- Last-used selection is a project value on the host, so all clients agree.

## Host services

New module `native/hostd/src/repositories/`, used by desktop, standalone, app-controls and remote routes alike.

| Part             | Job                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `discovery`      | `.gitmodules` plus nested `.git`, two levels deep. Skips ignored folders and linked worktrees. Cached by folder and `.gitmodules` change time |
| `worktree_set`   | Create, add to, inspect and remove a thread folder. Wraps the existing `handle_git_add_worktree` and `remove_worktree_internal`               |
| `checkpoint_set` | Runs create, finalize, list and restore per repo behind the existing checkpoint procedures                                                    |
| `ship`           | Commit, push and PR for several repos, with a result per repo                                                                                 |

**Create.** Resolve every base branch first → pick a branch name free in all repos → root worktree → guard → repo
worktrees → copied files → setup scripts → launch. Any failure removes what was created and returns the failing
repo and reason. Checkout permits (2) already bound the parallelism.

**Remove.** Today `ThreadCommands::remove_worktree` and `remove_worktree_internal` expect the project root to be a git repo,
which fails for layouts B and D. Thread folders go through `worktree_set` instead: check every repo for work at risk, run
cleanup scripts, remove the inner repos, then the root worktree or plain folder.

**Prune.** `handle_git_prune_worktrees` force-removes every app-managed worktree that the caller did not list as active, and
the iOS and Android apps offer it as an action. A repo can be a project of its own and also part of a layout D project, so
the host must protect every checkout recorded in `worktree_repositories`, whatever list the client sends.

**Move with changes.** The host already has `move_thread_to_worktree` (`app_controls/thread_lifecycle.rs`), while the app runs
its own version in `moveThreadToWorktreeActions.ts`. Extend the host one and let every client call it for multi-repo
projects: copy all repos with `keepChangesInSource`, check all, then clean the sources. Until then the sources stay untouched.

**Rewind.** Check every repo (snapshot or recorded HEAD exists, no merge or rebase in progress) → take a safety snapshot of
each → restore each → on failure or after a crash, restore the safety snapshots. A repo that was clean at the checkpoint
has no snapshot and goes back to the files of its recorded HEAD. HEAD does not move, as today. Restore runs `git clean -fd`,
which leaves nested worktrees alone; a stronger `-ff` must never be used at the root. Repos added after the checkpoint
stay as they are, and the dialog says so.

**Status cost and watching.** Refresh repos with watcher events or a visible row. Watch only the selected repos of open
threads, with a cap. Batch refreshes within the admission limits (8 short permits, queue of 64) so a 100-repo folder
cannot fill the queue.

**Layout B.** Loose files at the root are copied, not linked, up to a size limit. Before cleanup, changed copies count
as unsaved work.

**Remote access.** `collect_registered_locations` in `http_v3/workspace.rs` authorizes only exact registered paths
today, so nested repos would get a 403. Add repos of registered projects and worktrees, resolved on the host.
Clients send a repo id, never a path, on new procedures. A discovered path that resolves outside the project root
through a link is rejected unless the user added it.

**App-controls.** `checkout_at` (`app_controls/checkout.rs`) looks a worktree up in the project's own git repo, so layouts B
and D would fail. It resolves through `worktree_repositories` instead.

## Agent side

- The working folder is the thread folder. Its permission setting is unchanged.
- The launch instructions list each selected repo: folder, branch, description, and its own `AGENTS.md` or
  `CLAUDE.md` if present. They also list the project's other repos by name, so the agent can ask for one.
- New MCP tools `list_repositories` and `add_repository`. Only repos already in the project can be requested.
  The user approves, except in threads that already have full access.
- `git_status`, `git_diff`, `git_commit`, `git_sync` and the PR tools gain an optional `repository`. Omitted, they act
  on the root as today, and `git_status` also lists the other repos that have changes.
- `create_thread` and schedules gain `repositories`; omitted, a child inherits its parent's.

## Interface

One new control and one grouping rule carry the feature. It must look like the current app, not like a new area in it.

**Visual rules.** Checked against the code and recent screenshots at `ce7de22ef8b`.

- **No divider lines** between panes, headers, rows, cards or footers. Separate with spacing and surface tone.
- Repo rows in settings and dialogs are separate `<ContentSurface variant="row">` items with a small gap, as in the Agents list. Do not use
  `variant="group"`, which draws shared dividers.
- The Git panel stays a floating sheet: branch pill, one row per PR, changes, commit message, then one neutral next-step button at the bottom.
  Repo headers reuse `FileGroup`; file rows are unchanged.
- The repo popover uses `PopoverSurface` with a plain search field on top. Do not copy the ruled search header or footer from `BranchSelector`.
- Main buttons are neutral. Accent is for the send button and checked boxes; red is for deleting.
- Phones use the existing header with a back button and card rows. No new tab bar.

| Surface                      | Change                                                                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Composer row                 | The branch control becomes a repo-and-branch control when the project has 2+ repos: `api, web-app from main`                                                                 |
| Its popover                  | Repo rows: checkbox, name, base branch. Choosing a branch opens the existing branch list in place. "Use one branch" sets it where it exists                                  |
| "Branch" mode                | Same control without checkboxes; shows each repo's current branch                                                                                                            |
| Sidebar                      | The thread's second line shows repo names next to the project tile, which already identifies the project; one combined diff and PR badge. Worktree group headers do the same |
| Chat changes card, Git panel | Files grouped under repo headers; unchanged repos hidden; repo filter                                                                                                        |
| Commit box                   | One message; Generate writes one per repo (the list scrolls beyond two); the button names the repo when there is one, the count when there are more                          |
| Pull requests                | One row per repo with its own state; a retry acts on failed repos only                                                                                                       |
| Project settings             | "Repositories" section; details open per row                                                                                                                                 |

The root of a superproject is always part of the thread. It is not listed in the control, and appears in the Git panel only when it has
its own changes. Dialogs fill the screen on phones, following the shared rule in `mobileModals.css`.

Copy rules: name repos rather than count them wherever there is room. State problems next to the repo they belong to.
All strings go through Lingui and the 12 catalogs.

## Client coverage

| Client                | Phase 1                                 | Phase 2                                   | Phase 3          |
| --------------------- | --------------------------------------- | ----------------------------------------- | ---------------- |
| Electron, desktop web | full                                    | full                                      | full             |
| Phone web / PWA       | full, controls open as drawers          | full                                      | full             |
| iOS, Android          | grouped review, rewind                  | repo and branch sheet, approve added repo | commit and PR    |
| TUI                   | rewind (host side), repo list in status | `--repo` on launch                        | not planned      |
| App-controls MCP      | read tools                              | `repositories`, `add_repository`          | commit, sync, PR |

An older client keeps working on a newer host: rewind and cleanup cover all repos because the host does the fan-out;
its Git panel shows only the root. New remote-v3 fields are optional.

## Phases

Each phase ships on its own and leaves nothing half-finished.

### 1. See and rewind every repo

Discovery, `project_repositories`, Repositories settings, grouped Git panel and chat changes, repo filter, multi-repo
rewind, capped watching, remote authorization. Works in the main checkout.

Done when: a layout A and a layout B project show changes from every repo on desktop, web and phone; rewind restores two
changed repos (including a repo that was clean at checkpoint time), recovers from a mid-rewind crash, and refuses when
one is mid-merge; a clean 100-repo folder adds no snapshot per clean repo and stays within the watching and admission limits.

### 2. Isolated threads in chosen repos

`worktree_repositories`, thread folder, guard, repo-and-branch control, projects made from separate folders (layout D), add
a repo during a thread, cleanup, prune protection, setup scripts, child and scheduled threads, moving a thread with
changes, layout C in worktrees.

Layout D starts here, not in phase 1: with no common root, a thread can only reach its repos through a thread folder. Until
phase 4 these projects offer worktree threads only.

Done when: creation failure leaves no trace; the guard matrix above passes in CI on macOS, Linux and Windows; removal lists
unpushed work per repo and works for layouts B and D; pruning a repo's own project never deletes its checkout in another
project's thread; crash recovery is tested at each step.

### 3. Ship together

Shared commit, push and PR with a result per repo, linked PR descriptions (never a link from a public repo to a private one), combined PR status, submodule pin updates.

Done when: one rejected push leaves the other repo's PR open and a retry touches only the failed repo; a public PR
never links to a private repo; submodule pin update and push are offered after the PRs merge.

### 4. Direct work in folders elsewhere

Layouts C and D in "Branch" mode through each agent's native setting. Agents without a proven route offer a worktree instead.

Reuse what exists: threads already store host-approved `additional_directories` with a grant revision, and the TypeScript
session contract accepts them. The Rust host does not read them yet. Do not add a second store.

Seen in installed agents and their schemas, not yet tried with a real task: Antigravity, OpenCode, Kimi and Devin advertise ACP
`additionalDirectories`; Codex has `runtimeWorkspaceRoots`; the Claude SDK has `additionalDirectories`; Copilot, Gemini, Grok,
Qwen and Cursor accept a folder flag in ACP mode, but file access through it is not proven; no option was found for Droid.
Qualify each one before it is offered.

## Compatibility and tests

- Audit with `versioning.md`: DB schema, remote-v3, IPC procedure map, app-controls catalog, generated native bindings.
- Prune test: a repo's own project is pruned with an empty active list while a layout D thread uses that repo.
- Pre-upgrade test: a version 85 database with worktree threads opens with unchanged single-repo behaviour.
- Checkpoint refs keep their names in each repo, so existing snapshots still restore.
- Rust fixtures for layouts A, B, C and D, including a thread folder next to and inside a Cargo workspace; the guard matrix; partial-failure and crash tests for create, move, rewind, remove.
- Before and after screenshots next to an existing screen, in both themes, to confirm no new divider lines or button styles.
- Interactive test per user story below; phone stories in a web client and both native apps.
- Benchmarks before and after: status refresh and turn start with 1, 7 and 100 repos.

## User story review

A desk review of the design against the mock, not a test with users. "Changed" means the first design had
the stated problem and was corrected.

| #   | Story                                 | Problem found                                                 | Result                                                                                                                            |
| --- | ------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Open a workspace for the first time   | A setup dialog would block the first thread                   | Changed: no dialog; the composer control shows what was found                                                                     |
| 2   | Open a plain folder of repos          | Git panel offers "Initialize Repository", which is wrong here | Changed: panel shows the repos                                                                                                    |
| 3   | Adjust repositories                   | Five fields per row is unreadable                             | Changed: name and base branch; the rest opens per row                                                                             |
| 4   | Folder with 100 repos                 | Everything preselected; slow start                            | Changed: nothing preselected above 8; search; chosen repos on top                                                                 |
| 5   | Repo missing or not downloaded        | Failure would appear only at launch                           | Changed: row says so and cannot be chosen; download is an explicit action                                                         |
| 6   | Project with one repo                 | Extra controls would be noise                                 | Holds: nothing new appears                                                                                                        |
| 7   | Quick fix in one repo                 | "1 repo" hides which one after a remembered choice            | Changed: the control names repos                                                                                                  |
| 8   | Change across several repos           | Separate repo and branch controls repeat each other           | Changed: one control                                                                                                              |
| 9   | Different or shared base branches     | Per-repo setting is slow for a release branch                 | Changed: "Use one branch" applies where it exists; others keep theirs, visibly                                                    |
| 10  | Base branch missing in one repo       | Silent default would build on the wrong code                  | Holds: start is blocked until another branch is picked                                                                            |
| 11  | Work in the main checkout             | Checkboxes would suggest the others are protected             | Changed: no checkboxes in this mode                                                                                               |
| 12  | Start fails half way                  | Prompt lost, leftovers on disk                                | Holds: rolled back, prompt kept, failing repo named                                                                               |
| 13  | Use a folder elsewhere                | Agent support differs                                         | Holds in worktrees for all agents; direct work offers a worktree when unsupported                                                 |
| 14  | Agent needs another repo              | On a phone the request scrolls out of view in the chat        | Changed: request stays above the composer until answered, with the reason                                                         |
| 15  | User adds a repo mid-thread           | No obvious place                                              | Changed: same control in the running thread's composer; repos in use locked; the button names what is added; closing adds nothing |
| 16  | See which repos changed               | Per-repo badges crowd the sidebar                             | Changed: one total; repo names on the thread's second line; split on hover                                                        |
| 17  | Agent moves a repo off its branch     | User commits onto nothing                                     | Changed: warning on that repo with Restore branch; the other repos can still be committed                                         |
| 18  | Review changes                        | Long flat list; repeated file names look alike                | Holds: repo headers, filter, repo name in the diff title                                                                          |
| 19  | Commit everything                     | One message rarely fits all repos                             | Changed: Generate writes one per repo                                                                                             |
| 20  | Commit part of it                     | Staging in one repo makes "Commit" ambiguous                  | Changed: button names the exact repo or count                                                                                     |
| 21  | Submodule pins                        | A pin to a thread commit may vanish after squash merge        | Changed: left out by default; offered after the PRs merge                                                                         |
| 22  | Push and open PRs, one fails          | A single error hides the one that worked                      | Changed: result per repo; retry only the failed one                                                                               |
| 23  | Follow and merge related PRs          | User must remember the set                                    | Holds: PRs link to each other; merge stays per repo                                                                               |
| 24  | Conflict in one repo                  | Whole thread looks broken                                     | Holds: only that repo is marked; the rest stays usable                                                                            |
| 25  | Rewind                                | User cannot tell what will change                             | Changed: dialog names the repos; later-added repos stay                                                                           |
| 26  | Rewind blocked                        | Half-restored code                                            | Holds: nothing changes; blocking repo named                                                                                       |
| 27  | Delete the thread's worktree          | Unpushed work in a repo nobody looks at                       | Changed: only repos with work at risk are listed                                                                                  |
| 28  | Move a thread and its changes         | A half-finished move loses edits                              | Holds: sources cleaned last                                                                                                       |
| 29  | One project from two separate folders | Opening the parent would pull in every other repo beside them | Changed: New project takes several folders; no common parent needed                                                               |
| 30  | Same component in two libraries       | The two guides contradict each other                          | Changed: guides are scoped per repo; review groups by library                                                                     |
| 31  | Run the whole app from a thread       | Start scripts find empty folders for unselected repos         | Changed: scripts get the main checkout's path                                                                                     |
| 32  | Switch to another agent               | Repo access lost                                              | Holds: same folder                                                                                                                |
| 33  | Child or scheduled thread             | Wrong repos, or silent fallback                               | Holds: inherits; a missing repo fails visibly                                                                                     |
| 34  | On a phone                            | Popover inside popover                                        | Changed: one drawer with a back step; changes open from the header                                                                |
| 35  | Project on another machine            | Client resolves the wrong machine's paths                     | Holds: host resolves by repo id                                                                                                   |
| 36  | Existing hand-made worktree folder    | Cleanup could delete something we did not create              | Holds: usable, never removed by us                                                                                                |

## Risks

| Risk                                      | Handling                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Guard relies on per-worktree config       | CI matrix; drift check; no multi-repo worktree on git without support                                      |
| Removal deletes user work                 | Checks per repo before anything is removed; created-by-us flag; inner repos first                          |
| Agent gains access to more code           | Only repos already in the project; approval; recorded in the thread                                        |
| A public PR reveals a private repo's name | Links are added only when the target is at least as public as the PR; unknown visibility counts as private |
| Secrets in copied files                   | Same patterns the user already sets per project, now per repo; never copied from an unselected repo        |
| Setup scripts of many repos               | Run only scripts saved in Poracode settings, never ones found in a repo                                    |

## Left out

Live shared folders inside worktree threads, linked files between threads, custom layout scripts, automatic downloads of
remote repos, automatic merge order, cloud environments and network secrets.

## Decisions made

1. **Agent adds a repo in a full-access thread:** added without asking and shown in the chat. Every other thread asks.
2. **First selection in a new project:** all repos up to 8, none above. Later threads use the last choice, including the root alone.
3. **`extensions.worktreeConfig` in the user's superproject:** set when the first multi-repo worktree is created.
4. **Ship order:** phases 1 and 2 together.

## Changed while building

- **Root with added repos only:** the root is listed first, always checked, with its own base branch. A superproject's root stays out of the control.
- **Removal confirmation** is the list of repos and counts the user saw. The host refuses when there is more to lose by then.
- **Worktrees in a custom location** carry a mark in their Git folder. Without it the folder and branch stay, and clients say so.
- **Per-repo environment values** were dropped: they would be secrets in plain text. Copied files and setup scripts cover the need.

## Known gaps in phases 1 and 2

- Commit acts on one repo at a time (phase 3).
- Moving a multi-repo thread to another machine is not supported; experiments refuse multi-repo projects.
- Android cannot remove a thread folder in layouts B and D; iOS and Android cannot add or remove project repos or create a project from folders.
- A repo that cannot be checked blocks removal of its thread folder.
- The guard matrix has not run on Windows, WSL or Linux.
- In the main checkout, the "All repos" view does not mention a branch that was never pushed; a thread's own branches are covered.
- A launch that fails and is then retried leaves its failed thread in the sidebar.
- The desktop terminal panel does not show the setup terminals of repos below the root when the host started them (agents, schedules, CLI, mobile). The scripts run.
