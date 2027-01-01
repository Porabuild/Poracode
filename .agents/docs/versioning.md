# Versioned State & Protocols

A compatibility boundary is any shape or behavior that one side writes and
another side reads across a process restart, an app upgrade, a process or machine
hop, or an independently updated component: persisted state, caches and derived
indexes, serialized manifests, wire and IPC protocols, and deployed helpers or
plugins. These boundaries matter because older artifacts outlive the code that
wrote them: a database, cache file, staged helper, paired phone, or long-lived
browser tab from a previous release will meet the new code. Every change to a
boundary needs an explicit decision about what happens to those artifacts.

## Required check for every change

Before finishing work that changes data produced or consumed across restarts, app
versions, processes, machines, or independently updated components:

1. Identify every writer, reader, persisted copy, mirrored cache, and deployed
   copy of the changed shape or behavior. Follow the value end to end, not just
   the file you edited.
2. Decide whether old data or artifacts are still valid. Optional TypeScript
   fields do not make derived data semantically current.
3. Choose one outcome:
   - **Still valid:** keep the version and add backward-compatible parsing where
     needed.
   - **Migratable without loss:** bump the version and add an ordered migration.
   - **Derived or disposable:** bump the version and invalidate it so it is
     recomputed.
4. If the change crosses a wire or deployed-component boundary, update
   compatibility ranges and every producer and consumer together. Preserve older
   versions when practical; when not, reject the old peer with a typed error
   instead of half-working.
5. Add a regression test that starts from the previous released version or shape.
   A clean-profile test is not enough.
6. Search for duplicated or mirrored versions before stopping:

   ```sh
   rg -n --hidden --glob '!node_modules' --glob '!dist' --glob '!out' \
     '(SCHEMA_VERSION|CACHE_VERSION|PROTOCOL_VERSION|STORE_VERSION|MANIFEST_VERSION|FORMAT_VERSION|BRIDGE_VERSION|version: [0-9]+|schemaVersion|formatVersion)'
   ```

Version bumps follow compatibility, not code churn. A change that keeps every old
artifact valid needs no bump, but it still needs the audit.

## Recording decisions

Record the reason for a version, or for deliberately not bumping one, in a comment
beside the version constant or migration and in the PR description, so the next
change can apply the same reasoning without re-deriving it.

Do not append per-change narrative to this file. Update the inventory below only
when a boundary is added, removed, or moved. The pre-2026-10-14 narrative log is
archived in [`docs/versioning-history.md`](../../docs/versioning-history.md); it is
unmaintained and not needed for routine work.

### Bundled plugin versions

When a PR changes a bundled plugin's skills, prompts, or tool catalog, compare
its manifest with the PR's target branch. Choose one semver increment for the
combined change. Reuse that version for subsequent edits in the same PR. If the
PR's scope changes the required semver level, recalculate the version from the
target branch.

## Boundary rules

- **Mirrored layers move together.** Some state has several durable copies, such
  as the agent-status path (provider probe, supervisor cache, IPC, renderer
  persisted store, UI). An old value can survive in any layer, so audit every
  layer's version and test each with a previous-version fixture.
- **Reserved numbers stay reserved.** Some constants document skipped or reserved
  versions in the comment beside them; read it before choosing the next number,
  because a reserved number may already be claimed by an unmerged branch.
- **Unknown future versions are refused, never rewritten.** A reader that meets a
  newer format preserves the bytes and fails closed, because downgrades and mixed
  installs are real.
- **Additive within a version is allowed only when old readers stay correct:** new
  optional fields that old readers ignore, new discriminators that old peers
  reject before any effect, or capabilities that are negotiated before use.
- **Derived values are regenerated, not quoted.** Hashes, fingerprints, and
  generated manifests come from their generators; do not hard-code their current
  values in docs.
- **Credential and custody stores are never invalidated like caches.** Migrate
  them, and delete a legacy slot only after the new one is durably written.
- **External protocol identifiers** (MCP protocol dates, ACP SDK protocol
  versions) are negotiated standards, not Poracode generations. Change them only
  with the dependency upgrade and interoperability tests.

## Inventory

### Controlled CLI request interaction

`HOST_ADMIN_V22_VERSION` in `src/shared/hostAdminProtocol.ts` adds a closed,
opt-in preparation wrapper and run-scoped pending-request read/respond commands.
`HOST_ADMIN_V23_VERSION` requires supervisor request-incarnation custody for new
interactive callers. `HOST_ADMIN_V24_VERSION` adds an opt-in run-preparation
wrapper for JSON tool events. Versions 1-23 retain their exact closed schemas and
echoed versions; accepted v22 callers also use the corrected supervisor custody.
`HOST_ADMIN_V25_VERSION` adds `run-repositories`, which lists what `--repo` can
name, and `run-repositories-prepare`, a wrapper around any preparation of a new
run. The CLI asks for the list first and never falls back, so an older owner
refuses `--repo` instead of ignoring it.
An older owner rejects v24 before preparation effects, and the CLI falls back to
the prior preparation only for the typed unsupported-operation refusal. New
owners emit tool records only for v24 opt-ins; v15-v23 callers keep the legacy
stream. `HOST_RUN_FORMAT_VERSION` 1 remains for legacy streams and options;
`HOST_RUN_TOOL_EVENT_FORMAT_VERSION` 2 identifies the opt-in tool stream. Text
output, outer host-control operations/capabilities and public remote routes stay
unchanged.

`CONTROLLED_THREAD_REQUEST_VERSION` in `src/shared/contracts/threadExecution.ts`
versions the distinct supervisor-only `controlledThreadRequest` qualify/read/respond
procedure. Version 2 binds the displayed request to a supervisor-issued incarnation
token and rechecks it immediately before dispatch. Qualification precedes provider
launch; old supervisors loud-refuse the name or version. Version 1 and future
versions refuse without launch or reply effects. Replies require the execution
operation, thread, live request ID and token;
cancelled/resolved/duplicate requests refuse, and retirement joins outstanding
reply promises after process close. The procedure was additive and changed no
other control, hop or remote version.
Regenerate the local procedure inventory and fingerprint canonically. No database,
settings, credential or deployed-helper format changes are required.

The constants are the source of truth; numbers in brackets were read from them.
Paths are relative to the repository root; a bare file name sits beside the file
named earlier in the same row. "Gap" marks behavior that the Rust host does not
have.

### Persisted state

Scheduled task ids are bare UUIDs, as the client schemas require. Early native
hosts stored `sched_<uuid>`; `normalize_schedule_ids` strips the prefix from
`scheduled_tasks.id` and `scheduled_task_runs.schedule_id` when the host starts
its background services. It is idempotent and needs no schema version bump. A
one-time schedule whose `lastRunAt` is at or after its `runAt` has already fired
and is disabled instead of launched.

Those hosts also stored a run `result` of only `version`, `unread` and
`archivedAt` from the moment the run started. The run reader completes such a
row from its status (a running one reads as no result), so no rows are rewritten.

`automation.action` (`agent`/`shell`) and `automation.endsAt` are optional keys
inside the existing version 1 `automation` JSON, so saved rows need no migration
and protocol 17 stays. Hosts advertise `capabilities.automationOptions` v1 and
clients hide both controls without it, because an older host drops the keys. An
update that omits a key keeps the saved value, which protects automations edited
by an older client. A shell row carries the agent kind `shell`, which no provider
has: after a downgrade its launch fails instead of prompting an agent with the
command.

The shared event stream carries `schedule-upserted`, `schedule-deleted` and
`schedule-run-updated`; the client copy of an upsert holds only the schedule id.
Every shipped client already handles these types and ignores unknown ones, so
they need no capability.

Early native hosts could save a Windows project path with the `\\?\` prefix that
`canonicalize` returns. `repair_project_paths` removes it from drive and UNC
paths in `projects.location_path` at the same point. Ids and threads stay, a row
whose plain folder already belongs to another project is left unchanged, and no
schema version bump is needed. Other stored paths are not rewritten.

Native terminal font selection uses the device-local UserDefaults string slot
`poracode.terminal-font.v1` (`TerminalFontPreference.swift`). Empty or absent names
retain the system monospaced default. Missing or malformed names fall back
without rewriting saved values; existing agent/project text-size keys remain
valid. The preference is not part of host or remote settings.

Native provider usage display uses the device-local UserDefaults data slot
`ios.settings.usageDisplay.v1` (`SettingsUsageDisplayPreferences`). The first
settings document containing usage preferences seeds cost visibility, collapsed
cards, and order once. Earlier device edits take precedence. The remote usage
object remains valid for earlier clients and retains its collection policy.

Browser desktop font access prompt refusal uses the device-local localStorage
slot `poracode.desktop-font-access-prompt.v1`. The only version-1 value is
`dismissed`; absent means the prompt remains eligible. There are no pre-v1
artifacts.

CLI session replay records a provisional thread in the
`host-session-import-pending:v2:` namespace of `app_state`
(`native/hostdb-writer/src/writer/imports.rs`; v1 records are still read). The
writer clears that record after flushing replay. A new writer can discard a marked replay
row that has no later conversation items. Imports saved by older builds have
no marker and keep their existing meaning. Validate-only and read-only opens
preserve the marker. The journal uses the existing SQLite tables and has no
wire representation.

Project icons are cached as portable `data:image/...;base64,...` URLs
(<= 64 KiB) in `app_state` under `project-icon-cache:v1`
(`PROJECT_ICON_CACHE_KEY` in `native/hostdb-writer/src/reader.rs`). The cache is
derived and disposable: the host (`native/hostd/src/project_icons.rs`) fills it
at startup and after catalog changes. Projects carry the resolved value on the additive optional wire
field `Project.iconDataUrl`; older clients ignore it and newer clients fall
back to local probes or deterministic tinted monograms when absent.

- **Client composer drafts**
  - Version constant: `src/renderer/state/composerDraftStorage.ts` format 2; `composerDrafts/clientDraftDb.ts` database/asset/submission format 1; close journal format 1
  - Mirrored copies / consumers: Electron windows and web/PWA use device-local storage; host/native formats stay unchanged
  - Old artifacts: V2 uses a separate metadata namespace for client asset references. Retain v1 payloads with fingerprint-bound migration markers; future records are preserved. Submission snapshots and close journals retain unconfirmed content. Format 1 asset records at or below the single-request limit stay `{...metadata, data: Uint8Array}`. Larger records store `{...metadata, blob: Blob}` at the same format version; older apps abort that shape and fail closed, so the format is not bumped. A draft attachment's optional `prompt` (canvas mode) is additive in format 2: older drafts have none, and an older app drops it but keeps the image. Sent messages store the `Canvas area …` header of `src/shared/canvasAreaPrompt.ts` as plain text; reword it only while the parser still reads the old form.
- **SQLite application database**
  - Version constant: `src/shared/host/db/databaseRegistry.ts` `DATABASE_REGISTRY`, `LATEST_SCHEMA_VERSION` (86); `native/hostdb-writer/src/migrations.rs` `LATEST_SCHEMA_VERSION` (86), `REGISTRY_MIGRATIONS`
  - Mirrored copies / consumers: Desktop, headless and SSH owners; migration SQL and transforms in `native/hostdb-writer/src/migrations/`, and again in `blood-helpers/hostdb-writer/migrations/`
  - Old artifacts: Append ordered migrations; never rewrite published ones. Forward-only migrations make older binaries refuse the DB. Migration 76–77 add Poracode memory tables and cross-environment sync tombstones; older builds refuse that schema version. Migration 86 adds the tables of multi-repository projects and the nullable `scheduled_tasks.repositories`, and changes no existing row. A schedule without a value works as before, and an update without the field keeps the stored one, because older clients send every field they know; `worktree_repositories` has no foreign key on purpose, because its rows are the proof that Poracode made a checkout and must outlive a deleted project. `checkpoint_ref_cleanup` lists checkpoint refs still to be deleted from each repository, written in the transaction that removes the checkpoint rows, so a failed or interrupted deletion is retried at the next start. Refs under `refs/poracode/kept/` hold edits found while a stopped rewind was undone; nothing deletes them automatically.
- **Database registry digest**
  - Version constant: `src/shared/host/db/databaseRegistry.ts` `DATABASE_REGISTRY_DIGEST_FORMAT_VERSION` (1), `DATABASE_REGISTRY_DIGEST_MAGIC`, `BASE_SCHEMA_DDL_SHA256`; canonical text is `registry/v1` + ordered `migration<TAB>version<TAB>name<TAB>rollback` lines + one LF
  - Mirrored copies / consumers: `native/hostdb-writer/src/migrations.rs` `REGISTRY_FORMAT_VERSION` (1), `PINNED_REGISTRY_DIGEST`; `src/shared/hostOwnership/nativeProfile.ts`
  - Old artifacts: Any registry entry, base-DDL text, or format change invalidates the digest and requires a new digest format version. The base DDL lives only in `native/hostdb-writer/src/base_schema.rs`.
- **Writer-handoff transition journal**
  - Version constant: History: `writer-handoff.json` format 1, from the Node-to-Rust writer cutover
  - Mirrored copies / consumers: None
  - Old artifacts: Gap: the Rust host does not read this file, so a leftover journal is ignored, including `validated` and `completed` ones.
- **Execution custody journal**
  - Version constant: `native/hostdb-writer/src/writer/custody.rs` `VERSION` (7), `execution-custody.sqlite`
  - Mirrored copies / consumers: `native/hostd/src/execd_recovery.rs`, `import_database.rs`, `upgrade_backup.rs`; Windows `execd` and WSL `wslexec-v2` records
  - Old artifacts: Unknown/future schema versions refuse before effects. V6 appends nullable WSL `wslexec-v2` identity and per-distro daemon witness columns so existing V5 Windows rows remain valid unchanged; V7 adds the `inventory_v6_*` tables (`writer/custody/inventory_v6.rs`).
- **Runtime durable gap evidence**
  - Version constant: Migrations 48-49; `native/hostd/src/db.rs`, `native/hostd/src/http_v3/threads/runtime_gap.rs`
  - Mirrored copies / consumers: Remote runtime-history notices (wire table)
  - Old artifacts: A pre-49 database fails validate mode until migrated once.
- **Runtime history-gap ack tokens**
  - Version constant: `src/shared/runtimeHistoryNotice.ts` (`gap2:` token prefix); `native/hostd/src/db.rs`
  - Mirrored copies / consumers: Remote notice routes
  - Old artifacts: Unknown prefixes are rejected; a format change mints a new prefix.
- **Runtime payload origin format**
  - Version constant: `src/shared/runtimePayloadOriginProtocol.ts` `RUNTIME_PAYLOAD_ORIGIN_FORMAT_VERSION` (1); `native/hostdb-writer/src/writer/cluster2.rs` `PAYLOAD_ORIGIN_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: `src/shared/agents/codex/persistedRuntimePayload.ts`
  - Old artifacts: Unproved legacy payloads stay unknown; origin is never inferred. Gap: the Rust host passes no origins to the writer, so new rows carry none.
- **Runtime inline image blobs**
  - Version constant: Migration 72 (`forward-only`); `native/hostdb-writer/src/writer/cluster2.rs` `$poracodeInlineImageBlob: 1` stub + `runtime_inline_image_blobs` / `thread_runtime_item_image_refs`
  - Mirrored copies / consumers: `native/hostdb-writer/src/reader/inline_images.rs`, `export_session.rs`, `transfer_import.rs`, `migrations/transforms.rs`; wire `RemoteImageRef`
  - Old artifacts: Canonical >= 8 KiB inline images are externalized losslessly and tracked in `thread_runtime_item_image_refs`; smaller or non-canonical strings remain inline, and untrusted stubs without a ref row stay inert JSON. The native remote server produces `RemoteImageRef` on bounded history pages and item reads (`native/hostdb-writer/src/reader/inline_images.rs`) and serves the bytes from `http_v3/workspace.rs`; live runtime events carry images inline.
- **Provider revert anchor**
  - Version constant: envelope `version` (1): `providerRevertAnchorSchema` in `src/shared/contracts/thread.ts`, `native/hostd/src/native_supervisor/providers/codex.rs` with `codex_revert.rs` (the only writer), `native/hostdb-writer/src/writer/checkpoint.rs`; stored in `checkpoint_revert_operations.provider_anchor_json` (schema 46)
  - Mirrored copies / consumers: `native/hostd/src/desktop_ipc/supervisor_launcher.rs` (restore step)
  - Old artifacts: Codex v1 `data` is `variant: "fork"` (with `sourceThreadId`, `lastTurnId`, `numTurns`, the Node host's shape) or `variant: "empty"` (every turn dropped). Both are absolute and can be restored repeatedly. Earlier Rust builds wrote `variant: "rollback"` with `anchorId`, and the Node host wrote it with `reason`; these restore from `numTurns` against the current thread, refuse another `sourceThreadId`, and repeats are only detected by `anchorId` within one session. Another envelope version refuses. An earlier Rust build restores the new variants from `numTurns`.
- **Crossagents provider marker**
  - Version constant: `src/shared/contracts/runtimeEvent.ts` `toolCallPayloadSchema.crossagentProvider` (optional `z.string().min(1)`)
  - Mirrored copies / consumers: Persisted runtime items; remote runtime-event stream; renderer sub-agent tiles
  - Old artifacts: Additive optional inside the existing payload: no remote protocol or storage bump. Older writers omit the key. Rust subagent runs write it on the parent's run row. A reader that re-validates the payload against a pre-upgrade schema strips or ignores the unknown key, while opaque runtime payload storage may carry it harmlessly. Rows written before the field omit it and render the legacy loader/check fallback (`runtimeEvent.test.ts` pre-upgrade case).
- **Thread crew binding**
  - Version constant: `src/shared/crew.ts` `CREW_BINDING_VERSION` (3), `CREW_BINDING_RUNTIME_VERSION` (2), `CREW_BINDING_V2_MAX_ROLES` (6) / `CREW_BINDING_V2_MAX_PARALLEL` (4); mirrored in `native/hostd/src/settings_authority.rs`
  - Mirrored copies / consumers: Thread config, project draft config, remote thread contract
  - Old artifacts: Absent means no crew or retain for an older writer; `null` means explicit none. Future versions are preserved verbatim and inert. V3 carries a crew above the V2 limits (6 roles, 4 parallel per role); `pinCrewRuntimeVersion` stamps the lowest version a binding needs (3 above those limits, else 2 when a role or fallback pins a runtime variant, else 1), so a crew that fits V1/V2 never becomes V3 and a trimmed swarm drops back. Older readers keep a V3 binding verbatim and inert.
- **Shared settings document**
  - Version constant: `native/hostd/src/settings_authority.rs` `SETTINGS_DOCUMENT_VERSION` (6), `SETTINGS_DOCUMENT_SPLIT_DOCKS_VERSION` (5), `SETTINGS_DOCUMENT_CREWS_VERSION` (4), `SETTINGS_DOCUMENT_BASE_VERSION` (3), `settings_document_version_for`, `raw_settings_document_for_disk` (key `$poracodeSettingsVersion`)
  - Mirrored copies / consumers: `src/shared/settings.ts`, `src/shared/host/sharedSettingsFile.ts`, `native/poracode-cli/src/standalone.rs`
  - Old artifacts: Absent marker is legacy; malformed or future markers are refused without rewrite; unknown fields are preserved. The authority stamps V6 only when `threadDocksOrder` places `changes` outside its default slot right before `info`, V5 when `crossagents` or `workflows` are outside their default slots right after `agents`, V4 when saved crews exceed the pre-v16 limits (24 crews per list, 6 roles, parallel 4), and V3 otherwise; V3/V4 documents omit `crossagents`, `workflows`, and `changes` on disk, V5 omits `changes` on disk, and `normalize_thread_docks_order` restores them on read so downgrades keep working for every other document. The default order must keep those slots so it stays V3. `migrateThreadDocksOrder` moves an untouched retired default to the current one on load; the additive `threadDocksOrderCustomized` flag (absent means false, ignored and preserved by older readers) marks an order the user arranged, which is always kept. Profiles saved under a former driver name are still accepted. Gap: the Rust authority does not rewrite old driver names on write. Profile IDs and ciphertext remain stable.
- **TUI run-selection preference**
  - Version constant: `src/shared/tuiBootstrap.ts` `TUI_LAST_MODEL_VERSION` (2)
  - Mirrored copies / consumers: `tui/src/adapter/router/catalog.ts` reads and writes V1 and V2; `blood-helpers/poracode-cli/run_args.blood` reads V1 and V2
  - Old artifacts: V1 remains valid and is written for selections without a named runtime. V2 pins a runtime and requires a reader that carries it through launch. Legacy SDK preferences resolve to the original profile and SDK runtime. Unknown versions are not overwritten. Controlled CLI preserves existing local admin versions. Older strict options or prepare request shapes reject explicit runtime fields before dispatch.
- **Crew bindings**
  - Version constant: `src/shared/crew.ts` `CREW_BINDING_VERSION` (3), `MAX_CREW_ROLES` (64), `MAX_CREW_ROLE_PARALLEL` (64)
  - Mirrored copies / consumers: Thread config, saved Crew settings, generated remote clients, TUI and Crossagents
  - Old artifacts: V1 remains readable. V2 carries role and fallback runtime IDs and stays inert to V1 clients. Legacy SDK selections resolve to the canonical profile with an SDK pin. V3 carries crews beyond the V2 limits (roles 6 -> 64, parallel per role 4 -> 64) and stays inert to V1/V2 readers, which enforce the old maxima; regression test `src/shared/crew.test.ts` replays the v15 reader shape. Unknown versions are preserved.
- **Saved crews**
  - Version constant: `src/shared/crew.ts` `savedCrewSchema`, `MAX_SAVED_CREWS` (500); `src/shared/settings.ts` `crews`/`wslCrews`, `normalizeSavedCrews`
  - Mirrored copies / consumers: Shared settings document, Settings UI, TUI, thread pickers
  - Old artifacts: Unversioned. Limits are 500 saved crews per list, 64 roles per crew and 64 parallel per role; crews written under the old limits (24, 6, 4) stay valid. Settings holding crews over the old limits are stamped document V4, which older apps refuse without rewriting it; otherwise the document stays V3 and downgrades normally. A thread binding is stamped separately (see Crew bindings).
- **Sentry event admission ledgers**
  - Version constant: `src/shared/host/diagnostics/sentryEventLedger.ts` `SENTRY_EVENT_LEDGER_VERSION` (1)
  - Mirrored copies / consumers: Electron main and the provider sidecar (`src/supervisor/diagnostics/sentry.ts`, `<root>/cache/sentry/event-budget.json`). Gap: the Rust host itself sends no Sentry events
  - Old artifacts: Prior releases have no ledger and start empty. Valid v1 preserves hashed signatures and rolling budgets across restarts. Unknown, malformed or unavailable storage is preserved and uses bounded process memory, weakening the restart bound. Unacquired locks, including Windows delete-pending lock EPERM, refuse without fallback. No organization-wide or wire-replay cap; atomic publication does not guarantee power-loss durability.
- **Other unversioned JSON stores**
  - Version constant: None: `native/hostd/src/managed_auth.rs` identity stores, `native_supervisor/usage/secrets.rs`
  - Mirrored copies / consumers: Each store's normalizer
  - Old artifacts: Tolerant parsing; an incompatible change needs a migration or a new version field plus legacy handling.
- **Plugin catalogs and service accounts**
  - Version constant: `native/hostd/src/native_supervisor/skills_plugins.rs` `PLUGIN_CATALOG_STORE_VERSION` (3); `skills_plugins/artwork.rs` `ARTWORK_CACHE_VERSION` (`"v1"`, `plugin-catalogs/artwork-cache/v1`); `skills_plugins/accounts.rs` `STORE_VERSION` (1, `plugin-accounts.json`); `src/shared/contracts/pluginCatalog.ts` receipt `formatVersion` (1)
  - Mirrored copies / consumers: Package swaps use a version-1 `plugin-install-transaction.json` journal
  - Old artifacts: Artwork uses a separate read-only `pluginCatalog` action with inner version 1; older peers reject the unknown action and the UI retains its fallback. Decoded remote/vendor artwork PNGs (<= 24 KiB, 64px) and permanent `.miss` markers are stored in the disposable versioned cache under `plugin-catalogs/artwork-cache/v1` (bounded to 512 files / 16 MiB, 7-day hit TTL / 24h miss TTL; keys include `ARTWORK_CACHE_VERSION` and `ARTWORK_PX`). Bumping `ARTWORK_CACHE_VERSION` starts a clean directory and ignores prior entries. Catalog store v3 adds the authored `category` to catalog entries; v1 and v2 are read in memory and the next mutation persists v3. A missing store or v1 also lists the recommended marketplaces it lacks; a later version keeps the ones the user removed out. A v2 snapshot keeps entries readable without a re-fetch; they stay uncategorized until the source is refreshed. Entries and receipts that kept a marketplace source exactly as authored (no `type`) are normalized in memory on read; `pluginRoot` and policy blocks apply after a refresh. Checkouts of entries from other repositories are a disposable cache under `plugin-catalogs/packages/`. Future catalog versions are refused without overwrite. A damaged or future-version `plugin-accounts.json` fails reads and is not written over; swap recovery preserves the previous package; receipts retain source provenance.
- **MCP OAuth credentials**
  - Version constant: `native/hostd/src/native_supervisor/mcp/oauth_store.rs` `VERSION` (1)
  - Mirrored copies / consumers: Supervisor MCP and plugin-account authorization
  - Old artifacts: Entries are sealed `tokens` and `clientInformation` documents. Legacy unversioned URL slots remain valid; plugin account keys are isolated; future versions are preserved and refused. Early native hosts wrote plaintext entries under version 1; they are read and sealed on first use. Entries that cannot be opened are kept as stored.
- **Custom themes**
  - Version constant: `src/shared/customThemes.ts` `CUSTOM_THEME_VERSION` (1), `themeDocumentSchema`
  - Mirrored copies / consumers: Settings records, renderer shared-settings cache, JSON import/export
  - Old artifacts: Invalid records are discarded individually.
- **Keybindings file (device-local)**
  - Version constant: `src/shared/keybindings.ts` `keybindingsFileSchema`; `src/main/keybindingsFile.ts`
  - Mirrored copies / consumers: `src/renderer/commands/keybindingStore.ts`
  - Old artifacts: Migrate default-binding changes; never moves into shared settings without a new versioned feature.
- **Changelog document**
  - Version constant: None (additive): `src/shared/changelog.ts` `changelogDocumentSchema`, served from `website/public/changelog.json`
  - Mirrored copies / consumers: Website changelog page, renderer cache `poracode-changelog-cache`, news line
  - Old artifacts: New fields stay optional; older parsers strip unknown keys, so they ignore `headline` and `feature`. A parse failure discards the whole document, so never require or tighten a field.
- **News line memory (device-local)**
  - Version constant: None: `src/renderer/state/newsLineStore.ts` keys `poracode-newsline-highlights`, `poracode-newsline-hidden`
  - Mirrored copies / consumers: —
  - Old artifacts: Malformed values start fresh. Highlight ids are version plus a text hash, so reworded notes are featured again. Promotion dismissals live in shared settings `dismissedPromotions` as plain strings, so ids from newer apps survive normalization.
- **Remote news feed**
  - Version constant: `src/shared/newsFeed.ts` `NEWS_FEED_VERSION` (1); built by `website/src/lib/news/feed.ts`
  - Mirrored copies / consumers: App cache `poracode-news-feed-cache`, `website/src/lib/news/items.json`
  - Old artifacts: Apps ignore a feed whose version differs and drop invalid items one by one; unknown fields, kinds, templates, and feature ids are ignored. Add fields compatibly; bump the version only for a breaking change and keep serving the old shape until supported apps age out.
- **Feature discovery ids and signals**
  - Version constant: `src/shared/featureDiscovery.ts` `DISCOVERABLE_FEATURE_IDS`; device-local `poracode-feature-signals`, `poracode-newsline-discovery`
  - Mirrored copies / consumers: `changelog.json` `feature`, news feed `unlessUsed`/`onlyIfUsed`/`feature` actions
  - Old artifacts: Never rename or reuse an id; older apps ignore unknown ids and unknown targeting fails closed. Malformed local values start fresh.
- **Browser credentials**
  - Version constant: `src/main/browser/BrowserCredentialStore.ts` `CREDENTIALS_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Backend state row `browser-credentials-v1`, main projection and local IPC metadata
  - Old artifacts: Version 1 reads legacy sealed arrays; future or malformed envelopes are preserved and refused.
- **Browser download history**
  - Version constant: `src/main/browser/BrowserDownloadManager.ts` `DOWNLOADS_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Backend state row `browser-downloads-v1`, main session handles and renderer metadata
  - Old artifacts: Version 1 reads legacy history; restarted downloads lose resumability; future envelopes are preserved.
- **Browser internal tab addresses**
  - Version constant: `src/main/browser/BrowserPanelManager.ts` `browser-panel-tabs-v1`
  - Mirrored copies / consumers: Native tab snapshots, persisted tab URLs and the renderer address bar
  - Old artifacts: The tab record format remains unchanged. Legacy Chrome internal URLs migrate on read to canonical Poracode URLs; a pre-upgrade restore regression covers both pages.
- **Experiment store**
  - Version constant: `src/shared/contracts/experiment.ts` `EXPERIMENT_STORE_VERSION` (1)
  - Mirrored copies / consumers: Host writer `native/hostdb-writer/src/writer/experiment.rs`; renderer `experimentStore.ts` is memory-only
  - Old artifacts: Migrate in the host authority.
- **PR watch review scope**
  - Version constant: `src/shared/contracts/forge.ts` `forgeReviewScopeSchema.version` (1), `review_scope` column of the PR watch rows
  - Mirrored copies / consumers: `native/hostd/src/db/pr_watches.rs`, `durable/pr_watch.rs` and `durable/pr_watch/check.rs`
  - Old artifacts: A scope of another version is reported as `reviewScopeUnsupported`; the watch neither saves nor runs over it.
- **Durable package-install pins**
  - Version constant: `src/supervisor/runtime/packageInstallPin.ts` `PACKAGE_INSTALL_PIN_FILE_VERSION` (1)
  - Mirrored copies / consumers: `packageInstallPinsPath` in `src/shared/poracodePaths.ts`; provider claims such as `cursor/sdkInstallPin.ts`
  - Old artifacts: Mismatch is discarded, never migrated; one discovery pass recovers it.
- **OpenCode credential journal**
  - Version constant: `native/hostd/src/native_supervisor/detection/providers/opencode/legacy.rs` (`version` 1 in the journal file)
  - Mirrored copies / consumers: `poracode-credential-compatibility-v1.json` in the OpenCode data directory, shared with the journal of earlier releases through the same `.lock` directory
  - Old artifacts: Read and written as earlier releases wrote it: pending imports are retried, pending sign-outs are finished on both databases, and revoked ids are never imported again. A file of another version or shape is left as it is, and then nothing is imported or signed out.
- **Devin profile config**
  - Version constant: `src/shared/agents/devin/profileConfig.ts` `DEVIN_PROFILE_CONFIG_FORMAT` (2), `DEVIN_ACCOUNT_ROOT_FORMAT` (1)
  - Mirrored copies / consumers: Renderer settings and the profile validator
  - Old artifacts: Older formats upgrade on save; future formats are preserved but disabled, and the Rust supervisor refuses to launch them. Gap: the Rust supervisor also refuses cloud-target and organization-selecting profiles, and isolated accounts in WSL.
- **Side-chat ownership**
  - Version constant: `src/main/window/sideChatOwnershipStorage.ts` (`version` literal, `side-chat-ownership.json`)
  - Mirrored copies / consumers: Managed host root and standalone attach profile
  - Old artifacts: Missing file starts empty; unknown versions are refused without overwrite.
- **Native push registrations**
  - Version constant: `native/hostd/src/managed_push.rs` `FORMAT_VERSION` (2), `push-registrations.json`
  - Mirrored copies / consumers: `native/hostd/src/web_push.rs`, `http_v3/workspace.rs`; remote push schema, native clients, `website/src/lib/push/`
  - Old artifacts: Reads unversioned, 1 and 2; refuses newer files and never overwrites them.
- **Remote audit log**
  - Version constant: line field `v: 1` in `native/hostd/src/remote_audit.rs` and `managed_audit.rs` (`remote-audit.jsonl`)
  - Mirrored copies / consumers: `src/shared/remote/auditKinds.ts`; `native/hostd/src/remote_audit_routes.json` (checked by `src/shared/remote/auditRoutes.test.ts`)
  - Old artifacts: Readers tolerate a torn trailing line and unknown kinds or fields.
- **Remote access port memory**
  - Version constant: `native/hostd/src/remote_profile.rs` `remote-access-port.json` `version` (1)
  - Mirrored copies / consumers: Desktop and standalone remote-access startup
  - Old artifacts: Missing or malformed means the default port is preferred; a future version is ignored and never overwritten.
- **Host root layout and activation**
  - Version constant: `src/shared/hostOwnership/` `hostRootPaths.ts` `HOST_ROOT_LAYOUT_VERSION` (1), `HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE` (2); `hostRootManifest.ts` `HOST_ACTIVATION_MANIFEST_VERSION` (1); `host-root.json` (`layoutVersion: 1 | 2`)
  - Mirrored copies / consumers: `activationHostRoot.ts` `HOST_ACTIVATION_RECORD_VERSION` (1); `native/hostd/src/ownership.rs` reads and publishes `host-root.json`
  - Old artifacts: `layoutVersion: 1 | 2`: 2 is the credential-migration old-reader fence published only by the credential-migration cutover (dropped last on rollback), so a v1-only reader rejects it before any key creation or data write. Unknown layouts and future activation versions are refused loudly, never upgraded in place.
- **Host lease and data fence**
  - Version constant: `src/shared/hostOwnership/` `hostOwnerLease.ts`, `hostDataFence.ts` (SQLite `user_version`); `native/hostd/src/ownership.rs` (`user_version` 1)
  - Mirrored copies / consumers: —
  - Old artifacts: Never replace an unknown lease; only the kernel lease grants ownership.
- **Native hostd ownership custody**
  - Version constant: `native/hostd/src/ownership.rs` `OWNER_JSON_FORMAT_VERSION` (1), `.host-owner.json` with additive `fencingEpoch`; durable `.host-fencing-epoch` counter
  - Mirrored copies / consumers: `native/hostd` owner lease/release; operator metadata
  - Old artifacts: Format 1 stays readable and `fencingEpoch` is an additive integer. `.host-fencing-epoch` survives owner release, starts at 1 when absent, and advances before serving; a present but unparsable counter refuses acquisition instead of reusing an epoch. The SQLite owner lease remains the authority, and `.host-owner.json` is removed on release.
- **Host credentials, import, keys**
  - Version constant: `src/shared/hostOwnership/` `HOST_CREDENTIAL_STATE_VERSION`, `HOST_IMPORT_RECEIPT_VERSION`, `HOST_KEY_ADOPTION_OFFER_VERSION`, `HOST_KEY_ADOPTION_PROTOCOL_VERSION` (all 1)
  - Mirrored copies / consumers: `hostCredentialState.ts`, `stageHostImport.ts`, `nativeSecretKey.ts`; `native/hostd/src/secret_keyring.rs` reads `host-credentials.json` and creates `secret-key.headless` only for a root with neither
  - Old artifacts: Malformed, cross-mode, or foreign-version state is refused, never silently converted.
- **Credential migration journal**
  - Version constant: `src/shared/hostOwnership/credentialMigrationJournal.ts` `CREDENTIAL_MIGRATION_FORMAT_VERSION` (1), `CREDENTIAL_MIGRATION_RECORD_FORMAT_VERSION` (1), `credential-migration.json` (`formatVersion: 1`)
  - Mirrored copies / consumers: `credentialMigration.ts` lifecycle; `rustCredStore.ts` / `nativeSecretKey.ts` OS-native custody
  - Old artifacts: Unknown/future versions and malformed records are preserved and refused. The journal drives the `safeStorage`-sealed key to OS-native custody migration and is paired with the `host-root.json` layout 2 credential-migration old-reader fence (dropped last on rollback); a legacy slot is deleted only after the new one is durably written.
- **Host operation journal**
  - Version constant: `src/shared/hostOwnership/hostOperationJournal.ts` `HOST_OPERATION_JOURNAL_VERSION` (1)
  - Mirrored copies / consumers: Excluded from import inventory by `hostImportFiles.ts`; `native/hostd/src/upgrade_backup.rs`
  - Old artifacts: New kinds are additive only if readers treat unknown kinds as absent; semantic changes bump.
- **Server lifecycle files**
  - Version constant: `formatVersion` (1) of `upgrade-journal.json`, `upgrade.lock` and `poracode-backup.json`; reader constant `SERVER_UPGRADE_JOURNAL_VERSION` in `src/server/serverUpgradeJournal.ts`
  - Mirrored copies / consumers: Writers: `journal.blood` and `prefix_lock.blood` in `blood-helpers/poracode-cli/`, `native/hostd/src/upgrade_backup.rs`; `lib/server.cjs` reads the journal to hold admission; `native/poracode-cli/src/standalone.rs` is the reference
  - Old artifacts: Unusable or future journals fail closed; adding a journal phase requires a bump.
- **Server install layout and doctor**
  - Version constant: `src/server/serverInstallLayout.ts` `SERVER_INSTALL_LAYOUT_VERSION` (1)
  - Mirrored copies / consumers: Not persisted. Upgraders of releases before 2.0.0 start `lib/server.cjs doctor --json` of the new release and refuse it unless `migrations` lists every migration of `databaseRegistry.ts` (`releaseMigrations` in `src/server/server.ts`)
  - Old artifacts: Unsupported layouts refuse startup.
- **Managed standalone service**
  - Version constant: `.native-service-v1.json` `version` (1) in `blood-helpers/poracode-cli/service_files.blood`; `service-registration.json` (1, 2) of the retired Node CLI
  - Mirrored copies / consumers: Normal upgrade and recovery; the service modules of `blood-helpers/poracode-cli/`; `native/poracode-cli/src/` is the reference
  - Old artifacts: Absent retains legacy IO; closed format 1 remains unchanged; closed format 2 adds Windows launcher protocol/length/hash custody. Both bind prefix/account/profile/nonce and prepared/installed/removing state. Future bytes refuse without rewrite. Older CLIs cannot qualify registrations. The systemd definition changed (WorkingDirectory unquoted): new registrations carry the new hash, which an older CLI refuses; a prepared registration written with the quoted form stays removable via `service uninstall --recover`. Existing fenced atomic prefix lock format 1/API is reused unchanged, separate from the host kernel lease. The native CLI accepts only its own version-1 registration and refuses changed definitions.
- **CLI install migration**
  - Version constant: `formatVersion` (2) of the migration journal, written by the retired Node CLI
  - Mirrored copies / consumers: `refuse_pending_migration` in `blood-helpers/poracode-cli/release.blood` refuses to change a prefix with an open one
  - Old artifacts: Format 2 pins source and destination profiles and builds. Completed format 1 remains readable; interrupted format 1, unknown and malformed records are preserved and refused. Service registration formats remain unchanged.
- **Host review viewed marks**
  - Version constant: `native/hostd/src/native_supervisor/forges/review_store.rs` `DOCUMENT_VERSION` (1), `review-viewed-files.json`
  - Mirrored copies / consumers: Desktop, PWA and native clients use scoped forge procedures; GitHub owns its native marks
  - Old artifacts: The `{version: 1, reviews}` document that earlier releases wrote, holding path/fingerprint pairs per review. A file without `version`, written by early native hosts, reads as empty. A damaged or other-version file is refused and not written over.
- **Host review guides**
  - Version constant: `native/hostd/src/native_supervisor/forges/review_store.rs` `DOCUMENT_VERSION` (1), `review-guides.json`; `src/shared/contracts/forge.ts` `forgeReviewGuideSchema.version` (1)
  - Mirrored copies / consumers: Authorized clients of the same host/repository; generated remote-v3 bindings. `forges/review_guide.rs` mirrors the limits of `forgeReviewGuideContentSchema`
  - Old artifacts: `{version: 1, guides}` entries of earlier releases are returned as stored. A guide is stale when its fingerprint differs from the current head, base, description, files, diff and open threads; the fingerprint hashes this host's JSON, so guides written by the Node host read as stale until rewritten. A file without `version` reads as empty; a damaged or other-version file is refused and not written over.
- **Offline review snapshots**
  - Version constant: iOS/Android `ForgeReviewDiskCache` version 1; PWA `src/renderer/browser/offlineReviewCache.ts` database/row version 1
  - Mirrored copies / consumers: Native disk caches and browser IndexedDB
  - Old artifacts: First release starts empty. Public owner, endpoint, project, account, repository and PR scope isolate snapshots. Canonical result codecs validate restored data. Unknown future versions are preserved and refused; cached reviews never grant writes. Restart, malformed, future-version and owner-isolation regressions cover each client.
- **Native recent transcript tails**
  - Version constant: iOS `NativeRecentHistoryCache.formatVersion` (1), private `Caches/PoracodeRecentHistory-v1`
  - Mirrored copies / consumers: iOS only; remote-v3 `historyCache=v1` revision proof (`native/hostd/src/http_v3/threads/history.rs`) is unchanged
  - Old artifacts: First native format starts empty. Host identity, endpoint and live child/parent authorization digests isolate tails. Restored durable fields are schema validated; a host must validate their revision before display. Unknown future versions are preserved and refused. Restart, corruption, grant rotation, purge and older-host fallback regressions cover compatibility.
- **Review metadata and actions**
  - Version constant: `src/shared/contracts/prMetadata.ts`, `forge.ts` (optional labels, reviewers, timeline, reactions; capabilities; nine `forge*` procedures)
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, offline review snapshots
  - Old artifacts: Additive only: protocol 14 and generator versions stay. Fields are optional and open strings (`kind`, reaction `content`), so older readers strip them and newer readers skip unknown values. Older peers reject the new procedure names before any effect; clients gate each on its capability. Pre-upgrade snapshots still decode (native decode tests).
- **Host workspace names**
  - Version constant: `src/shared/remote/protocol/resources.ts` (optional `workspaces` on `remoteShellSnapshotSchema`)
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, bounded shell pages
  - Old artifacts: Additive only: protocol 14 stays. Older hosts omit the field and browser clients keep their own filing; older clients and native decoders strip it. The browser's new `explicitProjectWorkspaceIds` record in the remote-server store is additive; older apps ignore it. Fallback covered in `hostWorkspacePlacement.test.ts`. The Rust host sends the field from its settings (`native/hostd/src/http_v3/session.rs`).
- **Worktree base defaults and pins**
  - Version constant: `GitBranchListResult.defaultBranch` (`git.ts`); `Project.worktreeBaseBranch`, `Project.pinnedBranches` (`project.ts`; migration 69 columns)
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, renderer git cache, project catalog and patch wire
  - Old artifacts: Additive only: protocol 14 stays. Older hosts omit the fields and older clients strip them; branch lists without `defaultBranch` fall back to the tracking/checkout base. Pins are separate columns, so older clients editing worktree location cannot drop them; migration 69 is rollback-compatible. Pre-upgrade covered in `git.test.ts` and `native/hostd/src/project_commands/tests.rs`.
- **Remote plugin management**
  - Version constant: `src/shared/remote/procedures.ts` (`listPlugins`, `refreshPlugins`, `pluginCatalog`, `pluginAccounts`); optional `installedPlugins` in `src/shared/remote/protocol/wire.ts` and `src/shared/remote/contract/routeSchemas.ts`; portable validators `plugin.valid-name`/`plugin.valid-url`
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, browser/PWA settings sync
  - Old artifacts: Additive only: protocol 14 stays. Older hosts omit `installedPlugins` and reject the four new procedure names before any effect, so the page shows an update hint without calling plugin procedures and browser sync never pushes `installedPlugins` to older hosts; clients that do not know the field strip it. Local catalog sources require `projects:manage` and remote plugin artwork validates registered project paths. Agent Plugin names and MCP URLs keep their specification refines through the new native semantic validators. Pre-upgrade covered by `src/shared/remote/protocol.test.ts`, `src/renderer/browser/remoteSettingsSync.test.ts`, and `PluginsSettings.remote.test.tsx`.
- **Project plugin overrides**
  - Version constant: `Project.pluginOverrides` (`project.ts`; migration 71 column); `projectPluginOverrides` on the start payload and launch snapshot
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, project catalog/patch wire, supervisor session
  - Old artifacts: Additive only: protocol 14 stays. Absent means every plugin follows global `installedPlugins`; malformed JSON reads as absent. Applied per launch beneath `config.pluginOverrides`, never written into thread config. Older hosts strip the patch key, so the desktop edits it only for local or managed-root projects. Migration 71 is rollback-compatible. Pre-upgrade covered in `native/hostd/src/project_commands/tests.rs`.
- **Remote session import**
  - Version constant: `src/shared/contracts/thread.ts` (`import-session` thread command), `src/shared/remote/procedures.ts` (`listImportableSessions`), capability `sessionImport`
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, native parity ledger, native E2E operation map
  - Old artifacts: Additive only: protocol 14 stays. Older hosts reject the procedure name (403) and the command kind (400) before any effect; clients check `capabilities.sessionImport` v1 before importing and show an update hint when the listing is refused. Native clients do not call either yet (ledger `planned`).
- **Thread transfer**
  - Version constant: `src/shared/threadTransfer.ts` `THREAD_TRANSFER_VERSION` (1; capability `threadTransfer`); package format 1 (magic `PCTXFR01`) in `src/shared/threads/packageFormat.ts`, `native/hostd/src/thread_transfer.rs` and `native/hostdb-writer/src/transfer_import.rs`; optional `forkedFrom.transfer` lineage in `src/shared/contracts/thread.ts`; five supervisor-only `threadTransfer*` Git procedures
  - Mirrored copies / consumers: Remote protocol 14 peers, generated native bindings, native parity ledger (`planned`), packages staged under the host cache
  - Old artifacts: Additive only: protocol 14, hop 19 and the database schema stay. Older hosts neither advertise the capability nor serve the routes, so clients never offer them as a source or target. A package reader refuses another magic, format version or layout before any effect; staged packages are cleared at first use after a restart. The lineage rides the existing `forked_from` JSON column, so older readers strip `transfer` and show the row as an ordinary fork. Payload origins are never imported. The crew binding now rides inside the existing v1 thread config (additive: an older target strips it at commit; no version bump). Pre-upgrade parsing covered in `src/shared/threadTransfer.test.ts`.
- **Model-switch transcript divider**
  - Version constant: `src/shared/contracts/runtimeEvent.ts` (`model_switch` item, `modelSwitchItemPayloadSchema`, optional user-message `model`); optional `previousTurnModel` on `thread.ts` start payload
  - Mirrored copies / consumers: Remote protocol 15 peers, generated native bindings, persisted runtime items, TUI transcript
  - Old artifacts: Protocol bumps 14 -> 15 (closed-enum item decoding); exact-match pairing keeps v14 clients from receiving the new rows. DB item types are open strings, so no migration: newer rows stay inert history for an older binary on the same host. The optional fields are additive; older hosts strip them and never record a divider, and pre-upgrade transcripts have no per-turn model record, so the first post-upgrade switch may start a fresh baseline. Coverage: `src/shared/remote/client.test.ts` (v14 host refused), shared rich fixtures. The Rust supervisor reads `previousTurnModel` as the baseline for a thread it has not run and records the divider (`native/hostd/src/native_supervisor/sessions/user_message.rs`).
- **Chunked attachment uploads**
  - Version constant: `src/shared/attachmentUpload.ts` `CHUNKED_ATTACHMENT_UPLOAD_VERSION` (1), `PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION` (2), `MAX_PARALLEL_ATTACHMENT_CHUNKS` (4), capability `chunkedAttachmentUpload` in `src/shared/remote/protocol/core.ts`, routes `attachment-upload-create`/`-chunk`/`-cancel`
  - Mirrored copies / consumers: `native/hostd/src/managed_upload.rs` (`MAX_PARALLEL_CHUNKS` 4), generated remote-v3 artifacts, iOS and Android clients
  - Old artifacts: Additive within remote protocol 16. The host advertises `chunkedAttachmentUpload` only when uploads are wired; clients use it only when advertised and otherwise keep the 20 MiB single-request route. Older hosts answer 404 for the new routes. Version 2 (same routes, no new wire fields besides the optional capability field `maxParallelChunks`, absent means 1) lets a client keep up to `min(maxParallelChunks, 4)` chunk requests in flight: chunk `offset` must be a multiple of `chunkBytes` and the body exactly `min(chunkBytes, size - offset)` bytes; chunks may arrive in any order, a stored chunk is acknowledged idempotently, a request beyond the host's parallel write limit gets `429 attachment_upload_busy` (clients retry briefly), `received` is the total of completed chunks, and only the response that completes the last missing chunk carries `path`. A host advertises `versions: [1, 2]` and serves sequential v1 clients unchanged; a client that does not see version 2 (older host) uploads sequentially. Staging part files are host-local and swept after the idle TTL. Pre-upgrade regressions: `src/shared/remote/clientApiHost.attachmentUpload.test.ts` (a >20 MiB blob against a host without the capability throws `RemoteAttachmentTooLargeError` with reason `host-outdated`; a version-2 client against a `versions: [1]` host stays sequential) and the tests in `managed_upload.rs` (a sequential v1 client sees the same `received`/`path` results; out-of-order, duplicate, busy, cancel-in-flight and failed-write cases).
- **Browser review owner preference**
  - Version constant: `src/renderer/state/remoteServers/browserBridge.ts` `poracode.browser.review-owner.v1`, tuple version 1
  - Mirrored copies / consumers: Browser local storage only, no credentials
  - Old artifacts: Exact paired connection/desktop/endpoint remains selected offline. Unknown future tuple versions are preserved. Removing/replacing the pairing invalidates the match.
- **Locked Computer Use install state**
  - Version constant: `state.json` `schemaVersion` 1 in `/Library/Application Support/Poracode/LockedComputerUse/`, written by `native/locked-computer-use/locked-computer-use-installer`
  - Mirrored copies / consumers: `native/hostd/src/computer_use/locked_use.rs` status reader; `backups/system.login.screensaver.<UTC>.plist` and `backups/original.plist` (verbatim `security authorizationdb read` output)
  - Old artifacts: Root-owned and outside the app data root. The host reports any other `schemaVersion` as not installed and needing repair; an older installer must never rewrite it. `original.plist` is replaced only while not installed, and uninstall restores it verbatim; backups survive uninstall. Changing the backup format needs a reader for existing verbatim plists.
- **Renderer Git startup cache**
  - Version constant: `src/renderer/state/gitStorePersistence.ts`, `poracode-git-cache-v3:*` records (`v: 3`)
  - Mirrored copies / consumers: Electron, desktop browser, and mobile web/PWA; native clients do not use this cache
  - Old artifacts: V3 migrates valid v2 entries with their original timestamp, retaining branch PRs and large/offline catalogs. The existing whole-cache seven-day expiry and browser storage quota are preserved; confirmed worktree removals clear their caches. Unknown future records are preserved. Migration rollback and restart coverage lives in `gitStorePersistence.test.ts`.

### Caches and derived indexes

- **Saved conversation search**
  - Version constant: `native/hostdb-writer/src/migrations/sql.rs` `CONVERSATION_SEARCH_GENERATION` and `reader.rs` `CONVERSATION_SEARCH_INDEX_GENERATION` (`4.visual2`, includes the visual search version)
  - Mirrored copies / consumers: Host-owned FTS; renderer, app controls and optional remote capability use `src/shared/conversationSearch.ts` `CONVERSATION_SEARCH_VERSION` (1)
  - Old artifacts: Policy4 rebuilds at owning startup; readonly/validate require readiness. Preflight future generations before writes; reject old cursors.
- **Agent-status cache**
  - Version constant: `src/shared/agentStatusCache.ts` `STATUS_CACHE_VERSION` (100); `native/hostd/src/native_supervisor/detection/status_cache.rs` (100, oldest compatible 67)
  - Mirrored copies / consumers: Renderer persisted copy `src/renderer/state/agentStatusesStore.ts` (`version` 95); `native/hostd/src/host_admin/providers.rs` reads the same range; development hosts read the installed app's file through `detection_usage/status_seed.rs`
  - Old artifacts: Provider policies retain compatible rows; raise the minimum for shared changes. Bump both writers; test previous fixtures.
- **Provider usage cache**
  - Version constant: `native/hostd/src/native_supervisor/usage/mod.rs` `USAGE_CACHE_VERSION` (24)
  - Mirrored copies / consumers: Renderer usage store is memory-only
  - Old artifacts: Invalidate on shape or semantic change. 24 drops cached empty-window Muse snapshots from `server_sent_no_usage` so Muse refreshes with 0% bars and plan. 23 dropped cached Antigravity passive-quota error snapshots. 22 dropped readings that could hold the default account's figures for a Grok profile, or the Muse CLI's error text. Muse readings are also scoped to the CLI account.
- **Claude fast-mode cache**
  - Version constant: History: the TypeScript cache was deleted with the Node supervisor
  - Mirrored copies / consumers: None
  - Old artifacts: Nothing reads or writes it. Old files are inert.
- **Shared native helper builds (development only)**
  - Version constant: `scripts/lib/native-artifact-cache.mjs` `FORMAT_VERSION` (1), part of every key and of `entry.json`
  - Mirrored copies / consumers: Prepare scripts of every worktree and smoke session, through `<git common dir>/poracode-native-artifacts`. CI and release builds never open it.
  - Old artifacts: Another format, key or digest is a miss and the helper compiles. Development manifests for wslfs and forge HTTP without `sourceFingerprint` rebuild once.
- **ACP registry icon index**
  - Version constant: `native/hostd/src/native_supervisor/acp_registry.rs` `ICON_INDEX_VERSION` (1)
  - Mirrored copies / consumers: —
  - Old artifacts: Invalidate.
- **ACP registry install layout**
  - Version constant: `native/hostd/src/native_supervisor/acp_registry.rs` `ACP_REGISTRY_INSTALL_LAYOUT_VERSION` (2)
  - Mirrored copies / consumers: `layoutVersion` in installed-agent records
  - Old artifacts: Gap: the Rust host has no repair for older layouts.
- **Managed skill manifest**
  - Version constant: `native/hostd/src/native_supervisor/skills_plugins/manifest.rs` `VERSION` (1), `.poracode-skill.json`
  - Mirrored copies / consumers: `skills_plugins/projection.rs` (only when the provider cannot follow a link) and `marketplace.rs` write it; `skills_plugins.rs` excludes it from package digests
  - Old artifacts: The same file and version the Node host wrote, so its folders stay owned. A folder without a readable version-1 manifest is left as it is.
- **Renderer gallery cache**
  - Version constant: `src/renderer/state/galleryCacheAdmission.ts` `GALLERY_CACHE_FORMAT_VERSION` (3)
  - Mirrored copies / consumers: Volatile
  - Old artifacts: Older formats are rejected and removed on lookup.
- **Host image preview store**
  - Version constant: Directory name `image-previews-v1` under the root's `cache` directory (`native/hostd/src/image_store.rs`)
  - Mirrored copies / consumers: `image_store.rs`, legacy `host.imagePreview` operation
  - Old artifacts: Derived and disposable: unknown/corrupt entries are skipped and regenerated; a format change renames the directory and orphans the old one. Gap: no native remote route reads or writes it.
- **Host image card-variant store**
  - Version constant: `PCV1` binary envelope in `image-card-variants-v1` (`native/hostd/src/image_store.rs`)
  - Mirrored copies / consumers: `image_store.rs`, legacy `host.imageVariant` operation
  - Old artifacts: Derived and disposable: unknown/corrupt envelopes are deleted and regenerated on demand; a format change bumps the header magic and directory name. Gap: the native `?variant=card` routes re-encode per request and do not read or write it.
- **TUI binary download cache**
  - Version constant: `formatVersion` in `blood-helpers/poracode-cli/tui.blood` (1; `.poracode-tui.json` under `<user cache>/poracode/tui/<appVersion>/<target>/`)
  - Mirrored copies / consumers: The same file reads and writes the marker after sha256-verified install
  - Old artifacts: Unknown or mismatched markers and wrong-size binaries are ignored and reinstalled; the directory version scope is the app version.
- **Browser IndexedDB caches**
  - Version constant: `src/renderer/browser/offlineThreadCache.ts` (DB version 2), `recentHistoryCache.ts` (1), `src/renderer/state/browserMetadataCacheRecords.ts` (1)
  - Mirrored copies / consumers: PWA and browser clients
  - Old artifacts: Store or envelope changes need an upgrade handler or a new DB version.
- **PWA service-worker caches**
  - Version constant: `public/service-worker.js` (cache names keyed by `__PORACODE_BUILD_VERSION__`)
  - Mirrored copies / consumers: Renderer asset graph
  - Old artifacts: Build identity invalidates old graphs; no manual bump.
- **WSL managed Node runtime**
  - Version constant: History: the managed runtime and its marker were deleted with the Node host
  - Mirrored copies / consumers: None
  - Old artifacts: Gap: nothing reads `~/.poracode/runtime/` markers now. The Node sidecar uses `PORACODE_NODE_PATH` or `node` on `PATH`.

### Renderer and native client state

- **Main renderer app store**
  - Version constant: `src/renderer/state/appStore.ts` (persist `version` 5)
  - Mirrored copies / consumers: `src/renderer/state/dbStorage.ts` fallback reconstruction
  - Old artifacts: Add a `migrate` step when retaining data.
- **Authored conversation visuals**
  - Version constant: `src/shared/inlineVisuals.ts` `INLINE_VISUAL_FORMAT_VERSION` (HTML v1); `src/shared/nativeVisuals.ts` `NATIVE_VISUAL_FORMAT_VERSION` (native v1), `NATIVE_VISUAL_V2_FORMAT_VERSION` (native v2)
  - Mirrored copies / consumers: Canonical text; desktop/web renderer; iOS/Android HTML splitters pinned by `rich-inline-visuals.json`; app-controls skill
  - Old artifacts: Strict v1 preserved; bounded declarative v2 shares arithmetic budgets. Complete HTML v1, including persisted replies, runs only in the host sandbox proxy; unknown/incomplete/elided retain source.
- **Visual search extraction**
  - Version constant: `src/shared/inlineVisuals.ts` `INLINE_VISUAL_SEARCH_VERSION` (v2)
  - Mirrored copies / consumers: Host-derived conversation search index fingerprint
  - Old artifacts: Rebuild on extraction changes; v2 excludes native bodies and preserves HTML v1 results.
- **Native visual UI state**
  - Version constant: `src/renderer/state/nativeVisualUiStore.ts` `NATIVE_VISUAL_UI_VERSION` (v2)
  - Mirrored copies / consumers: Device-local v2 slot/identity; read-only v1 slot, desktop/web/PWA
  - Old artifacts: Lossless v1 input/zoom hydration without writes; empty v2 authoritative. Both-slot future fence; max128/256KiB; confirmed deletion only.
- **Other renderer stores**
  - Version constant: `src/renderer/state/threadTodoDockStore.ts` (persist `version` 3), `threadHistoryNoticeDockStore.ts`, `sidebarUiStore.ts`, `workspaceStore.ts`, `projectGroups/projectGroupStore.ts` (1); `panelPersist.ts` `PANEL_PERSIST_VERSION` (1)
  - Mirrored copies / consumers: —
  - Old artifacts: Any `partialize` field change needs a version and `migrate`.
- **Remote-server store**
  - Version constant: `src/renderer/state/remoteServersStore.ts` (persist `version` 2, `migrateRemoteServersPersistedState`)
  - Mirrored copies / consumers: Native host catalogs
  - Old artifacts: Older versions migrate; newer versions pass through so unknown fields survive.
- **Refresh-token vault roots**
  - Version constant: `src/renderer/state/remoteServers/refreshTokens.ts` (`RefreshSubject`, `refreshSubjectVaultKey`); `tokenVault.ts`
  - Mirrored copies / consumers: IndexedDB `lightcode-mobile-vault`
  - Old artifacts: Legacy slots migrate only when unambiguous and are deleted after a strict successful write.
- **iOS multi-host catalog**
  - Version constant: `ios/App/App/Models/HostRecord.swift` `HostRegistryDocument.formatVersion` (3); `ios/App/App/Storage/` `HostRegistryStore`, `HostVault`, `HostTransactionJournal.currentVersion` (4), `LegacyHostImport`
  - Mirrored copies / consumers: Android catalog
  - Old artifacts: Review registry, vault, journal, and import as one boundary; older journal versions migrate on decode.
- **Android multi-host catalog**
  - Version constant: `android/app/src/main/kotlin/com/poracode/app/model/HostModels.kt` `HostRegistryDocument.FORMAT_VERSION` (3); `storage/` `HostRegistryStore`, `HostVault`, `HostTransactionJournal` (3), `LegacyHostImport`; `security/AccessTokenCipher.kt`
  - Mirrored copies / consumers: iOS catalog
  - Old artifacts: Same as iOS; future documents are never overwritten.
- **Stored-pairing upgrade lists**
  - Version constant: iOS `ios/App/App/Storage/SessionCredentialTypes.swift` `isEligibleStoredProtocol`; Android `storage/StoredProtocolUpgrade.kt`
  - Mirrored copies / consumers: Both lists must match; review on every remote protocol bump
  - Old artifacts: Only explicitly reviewed stored protocol generations upgrade in place.
- **Native connection documents**
  - Version constant: Android `model/ConnectionProfile.kt` `STORE_VERSION` (1), `storage/SessionCredentialRepository.kt` `DOCUMENT_VERSION` (2); iOS `ios/App/App/Storage/ConnectionStore.swift` `documentVersion` (1)
  - Mirrored copies / consumers: —
  - Old artifacts: Migrate on decode; never overwrite future documents.
- **Push unregister outbox**
  - Version constant: iOS `ios/App/App/Features/Notifications/PushUnregisterOutbox.swift` (`Document.version` 2, `legacyVersion` 1); Android `push/PushUnregisterOutbox.kt` `FORMAT_VERSION` (2)
  - Mirrored copies / consumers: Parent-authority custody
  - Old artifacts: Upgrade durably before use; a failed migration preserves the source; future documents preserved.
- **iOS device-local preferences**
  - Version constant: Versioned `storageKey` or `documentVersion` on each preference type (listed below the table)
  - Mirrored copies / consumers: Notification preferences sync to hosts as optional push metadata
  - Old artifacts: Defaults preserve pre-feature behavior; changing meaning needs a new versioned key or migration.
- **Android device-local preferences**
  - Version constant: `storage/ProjectSyncPreferences.kt` (`DOCUMENT_VERSION` 1), `storage/DeviceSettingsPreferences.kt` (2)
  - Mirrored copies / consumers: —
  - Old artifacts: Migrate on change; never overwrite future documents.
- **Android push channel IDs**
  - Version constant: `website/src/lib/push/fcm.ts` `STATUS_CHANNEL_ID`, `ATTENTION_CHANNEL_ID`
  - Mirrored copies / consumers: Android app channel creation
  - Old artifacts: Never rename or reuse an ID; mint a new versioned ID.

Android paths above are relative to `android/app/src/main/kotlin/com/poracode/app/`. iOS preference types: `ProjectSyncPreferences`, `AIContentLanguagePreference`, `PoracodeChatTextSize` (`AppTheme.swift`), `PoracodeTerminalTextSize` (`TerminalTextSurface.swift`), `NotificationDeliveryPreference` and `NotificationAlertPreference` (`NotificationPermissionController.swift`), `GitHubPullRequestCreationMode`, `GitHubWorkflowPinPreferences`, and `CustomThemeStore` (`Features/CustomThemes/CustomThemeStore.swift`, first device-local envelope version 1; opaque/future records and corrupt/future envelopes are preserved; portable files retain the PWA authoring version 1).

Native keyboard bindings use the device-owned `NativeKeybindingStore.storageKey`
`com.poracode.keyboard-shortcuts.v1` and `NativeKeybindingDocument.version` 1.
The document accepts the released PWA v1 shape, migrates only the legacy
`thread.search.open` identifier, and retains additive fields, platform overrides,
conditions, arguments and ordering. Corrupt or future-version bytes stay unchanged
and disable editing until an explicit reset. Native defaults adapt reserved system Settings, minimization and focus-traversal
chords without rewriting imported documents. This adds no host
setting or wire boundary; compatibility is pinned by
`client-keyboard-shortcuts.json` and the native store/compatibility tests.

### Native public release-feed cache

`ios/App/App/Features/Changelog/ChangelogDiskCache.swift` owns the first native
`formatVersion` 1 cache of the unchanged public changelog document. It stores
validated publisher content under the app's cache directory, independently of
paired hosts and credentials. Older documents without optional release taglines
remain valid; unknown future cache envelopes are preserved and not rewritten.
The PWA's separate localStorage cache and the publisher's feed shape are unchanged.

### Manifests and generated artifacts

- **Remote binding format and generator**
  - Version constant: `src/shared/remote/contract/versions.ts` `REMOTE_BINDING_FORMAT_VERSION` (2), `REMOTE_GENERATOR_VERSION` (9)
  - Mirrored copies / consumers: `protocol/remote/v3/generated/`; `pnpm protocol:remote:v3:generate` and `:check`
  - Old artifacts: Audit even when the wire protocol is unchanged; regenerate derived hashes.
- **Native binding bundle**
  - Version constant: `src/shared/remote/contract/native/generate.ts` `NATIVE_BINDINGS_MANIFEST_FORMAT_VERSION` (5)
  - Mirrored copies / consumers: `protocol/remote/v3/generated/native/native-bindings.json` and Swift/Kotlin trees
  - Old artifacts: Regenerate; stale, missing, or extra members fail the check.
- **Native parity ledger**
  - Version constant: `protocol/remote/v3/native-parity.json` (`formatVersion`, `protocolVersion`)
  - Mirrored copies / consumers: Generated manifest inventory
  - Old artifacts: A protocol change or inventory change invalidates the ledger until reviewed.
- **Native E2E ledger and operation map**
  - Version constant: `tests/native-e2e/harness/versions.ts` `NATIVE_E2E_LEDGER_FORMAT_VERSION` (2), `NATIVE_E2E_OPERATION_MAP_VERSION` (1)
  - Mirrored copies / consumers: `tests/native-e2e/harness/operation-map.json`
  - Old artifacts: Regenerate and review the committed map when inventory or hash derivation changes.
- **SSH runtime build manifest**
  - Version constant: `src/shared/sshRuntimeManifest.ts` `SSH_RUNTIME_MANIFEST_VERSION` (6)
  - Mirrored copies / consumers: Source declaration, resource inventory, archive builders and packaging
  - Old artifacts: V4 adds a closed `pty-job-owner` resource kind. V5 retires the `supervisor` entry (`supervisor.cjs`) in favor of the Class 3 `sidecarEntry` (`sidecarEntry.cjs`). V6 retires `claudeSdkProbeWorker` (`claudeSdkProbeWorker.mjs`). Prior closed readers refuse newer versions; legacy v4/v5 manifests are refused before cache/staging effects. Native source, helper bytes and staged resource hashes must agree. Future declarations refuse before cache/staging effects.
- **Preassembled SSH runtime archive**
  - Version constant: `native/hostd/src/managed_ssh/bundle.rs` (`ArchiveManifest.format_version`) and `scripts/build-ssh-runtime-archive.mjs` `SSH_RUNTIME_ARCHIVE_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: `native/hostd/src/managed_ssh/bundle.rs`, `scripts/build-ssh-runtime-archive.mjs`
  - Old artifacts: Unknown generations fail loudly; a stale `sourceHash` falls back to staging. Desktop packages no longer ship this archive.
- **SSH machine release identity**
  - Version constant: `native/hostd/src/managed_ssh/release.rs` `poracode-ssh-release-v1` (hashed with the release version)
  - Mirrored copies / consumers: The runtime folder name on SSH machines and the `runtime` pin in host environment records
  - Old artifacts: A record pinned to a release keeps running that release after the app updates, until the environment is upgraded. Records pinned to a sent runtime (older apps, development builds) ask for an upgrade first. Machines keep older runtime folders. Change the prefix only when the installed layout changes for the same release version.
- **Server native overlay**
  - Version constant: `scripts/prepare-server-native.mjs` `overlay.json` `formatVersion` (1)
  - Mirrored copies / consumers: Reader `scripts/server-native-overlay.mjs`
  - Old artifacts: The reader accepts a `targets` list or the older single-target shape.
- **Standalone server artifact metadata**
  - Version constant: `scripts/server-artifact-metadata.mjs` `SERVER_ARTIFACT_METADATA_VERSION` (1)
  - Mirrored copies / consumers: `scripts/generate-runtime-manifest.mjs`, `scripts/server-install-qualification.mjs`, release workflows
  - Old artifacts: Unknown formats are refused; a bump needs a migration for published assets.
- **Launcher runtime manifest**
  - Version constant: `packages/poracode-cli/lib/manifest.mjs` `RUNTIME_MANIFEST_VERSION` (2), `LEGACY_RUNTIME_MANIFEST_VERSION` (1)
  - Mirrored copies / consumers: `scripts/generate-runtime-manifest.mjs` (same constants), `packages/poracode-cli/runtime-manifest.json`, release asset `poracode-runtime-manifest.json`
  - Old artifacts: Format 2 pins one self-contained archive per target (`kind: standalone`); releases emit it from the standalone sidecars. The launcher still reads format 1 (host-Node tarball). Each launcher embeds only its own version's manifest. Future formats refuse.
- **TUI binary distribution manifest**
  - Version constant: `formatVersion` in `scripts/build-tui.mjs` (1; `resources/tui/manifest.json`, `dist/tui/manifest.json`)
  - Mirrored copies / consumers: `scripts/build-tui.mjs` generates; `assemble-server-tarball.mjs`/`prepare-desktop-cli.mjs` stage it; `blood-helpers/poracode-cli/tui.blood` reads it
  - Old artifacts: The staged manifest is the download trust root; unknown formats are refused as "TUI not available" before any download. A bump needs every stager and the reader updated together.
- **TUI launch bootstrap**
  - Version constant: `src/shared/tuiBootstrap.ts` `TUI_BOOTSTRAP_VERSION` (3; v2 adds the `auth` discriminator: `pairing` vs `session`; v3 adds optional `server` for a paired remote host)
  - Mirrored copies / consumers: Writer `TUI_BOOTSTRAP` in `blood-helpers/poracode-cli/tui.blood`; reader `tui/src/bootstrap.ts` `readTuiBootstrap`
  - Old artifacts: CLI and TUI ship together; either side parsing the wrong version refuses (`UnsupportedTuiBootstrapVersionError`), never degrades — an unknown or future bootstrap exits code 2 before the TUI starts. `args.repositories` (`--repo`) is optional within v3: the schema is strict, so a TUI without it refuses the launch. Pre-upgrade refusal covered in `bootstrap.test.ts`; `scripts/prepare-blood-helpers.test.mjs` compares the two constants.
- **TUI persisted owner session**
  - Version constant: `src/shared/tuiSession.ts` `TUI_SESSION_VERSION` (1; `<profile>/tui/session.json` for the local host, `<profile>/tui/servers/<id>/session.json` per paired host; 0600; `session.lock` mutex beside each)
  - Mirrored copies / consumers: Writer/reader `tui/src/adapter/connection.ts`; freshness reader `blood-helpers/poracode-cli/tui_files.blood`
  - Old artifacts: Unknown or expired payloads are ignored → CLI falls back to a fresh pairing; never silently rewritten. Exit 77 (`TUI_REPAIR_EXIT_CODE`) triggers one re-pair + relaunch. `sessionId` mirrors the additive optional `remoteAccessTokenResultSchema.sessionId` (remote-v3 exchange response): old clients ignore it, old hosts omit it → the CLI skips the exact-id `clients-revoke`; pre-upgrade covered by the TUI comparisons of `verify_admin_cli.py`.
- **TUI saved servers / server switch**
  - Version constant: `src/shared/tuiServers.ts` `TUI_SERVERS_VERSION` (1; `<profile>/tui/servers.json`, 0600) and `TUI_SERVER_SWITCH_VERSION` (1; `<profile>/tui/server-switch.json`, 0600)
  - Mirrored copies / consumers: Writers: `blood-helpers/poracode-cli/tui_files.blood` (`--pair` saves a server) and the TUI plugin (`tui/src/plugin/servers.ts` writes a switch, exit 78 `TUI_SWITCH_SERVER_EXIT_CODE`); readers: `tui_files.blood`, `tui/src/adapter/index.ts`
  - Old artifacts: An unknown servers version reads as empty and is never overwritten (`saveTuiServer` refuses); the switch file is consumed and deleted on read, and an invalid one ends the relaunch loop. Server ids derive from the normalized endpoint, so re-pairing replaces a slot. Covered in `tuiServers.test.ts`.
- **Launcher cache marker and lock**
  - Version constant: `packages/poracode-cli/lib/cache.mjs` (`.poracode-runtime.json` and lock `formatVersion` 1)
  - Mirrored copies / consumers: —
  - Old artifacts: Unknown or mismatched entries are never replaced; foreign locks are never reclaimed.
- **Standalone runtime archive**
  - Version constant: `scripts/server-release-install.mjs` `STANDALONE_RUNTIME_FORMAT_VERSION` (2; `STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION` = 1, in-archive `standalone.json`); `scripts/standalone-runtime.mjs` `STANDALONE_ARCHIVE_METADATA_VERSION` (`standalone-<target>.json` sidecar, format 1)
  - Mirrored copies / consumers: Shipped installer, launcher `packages/poracode-cli/lib/standalone.mjs`, `scripts/build-standalone-archive.mjs`, `scripts/verify-server-tarball-contents.mjs`, `native/poracode-cli/src/standalone.rs`, `website/public/install.sh`/`install.ps1`, release workflows
  - Old artifacts: Additive to the prefix layout: no marker means an npm-installed release. Format 2 carries the native `poracode-cli` binary (`bin/poracode` / `bin/poracode.exe` + `bin/poracode.cmd`) with `runtime: { kind: "native", executable, sha256 }` and zero bundled Node or `node_modules/`. Format-2 readers (`server-release-install.mjs`, `packages/poracode-cli/lib/standalone.mjs`) retain pre-upgrade compatibility for valid legacy format-1 markers (`node: { version, executable: "runtime/..." }`), while unknown/future markers (`>= 3`), escaping paths, missing executables, or mismatched targets fail closed before effects. Sidecar metadata stays format 1 and accepts both format-2 `runtime.runtime.kind === "native"` and legacy format-1 `runtime.node.version`. Launcher cache markers stay format 1.
- **Frozen stage install closure**
  - Version constant: `scripts/runtime-closure.mjs` (`pinInstalledVersions`, `generateNpmShrinkwrap`)
  - Mirrored copies / consumers: Server tarball and SSH runtime archive
  - Old artifacts: Regenerate both together.
- **Supervisor code capture**
  - Version constant: `src/shared/runtimeCodeManifest.ts` `RUNTIME_CAPTURE_PROTOCOL_VERSION` (1)
  - Mirrored copies / consumers: `native/hostd/src/managed_ssh/environment.rs`, `src/build/runtimeDeclarationPlugin.ts`, `scripts/runtime-closure.mjs`
  - Old artifacts: Bump with any declaration or session change.

### Wire and IPC protocols

Project Notes advertises `guardedWrites: 1` in the read response. A guarded
save uses a distinct body envelope and returns the committed revision or a
conflict. An older host rejects the envelope before writing. Schema 78 adds
the durable Notes protection column. Legacy clients retain read access, and
the host refuses any unguarded replacement of protected notes. Older editor
versions may discard an unsaved draft when that rejection arrives. Schema 78 is
forward-only to preserve that write boundary after restart.

App Controls thread transfer uses the version-1 `appThreadTransferRequestSchema`
and `appThreadTransferReplySchema` over a desktop window's private message port.
Gap (this and the next two paragraphs): the schemas and desktop side exist, but
the Rust app-controls catalog has no tool that sends these requests.
The distinct backend-native operation is additive. Older clients time out
before admitting the request, and the remote transfer contract stays v1.

Desktop Memory Sync uses its own version-1 `appMemorySyncRequestSchema`
and `appMemorySyncReplySchema` on the same private-port admission handshake.
The backend-native operation is additive. An older renderer has no listener
and cannot admit it. The paired memory sync protocol stays unchanged.

App Controls experiment workflows use a version-1 private-port request and
reply on a distinct desktop channel. Admission precedes renderer effects.
The backend stores workflow receipts under separate command IDs, preserving
existing experiment records, HTTP contracts, and older desktop channels.

App Controls port actions add a version-1 backend-native command envelope.
They reuse the desktop Ports panel's listener and process identity schemas.

Provider terminal sign-in uses a version-1 desktop admission request. The
renderer resolves the installed provider's command and opens its private
login overlay. Requests carry provider identifiers and environment only.

App Controls live request replies use the additive supervisor-only
`appThreadRequests` v1 procedure. Tokens are kept with one structured
session handle in memory. Older supervisors reject the new name before
handling any reply. Native and paired request protocols keep their payloads.

Workspace terminal control uses `WORKSPACE_TERMINAL_CONTROL_VERSION` (1) in
`src/shared/contracts/workspaceTerminal.ts`. The scoped request is
supervisor-only. Older supervisors reject its procedure name before accessing
the PTY. The remote allowlist and existing terminal payloads stay compatible.

Local project administration uses closed inner admin v14, with project inventory JSON format1 (`src/shared/contracts/hostProjects.ts`). Prior admin1–13 shapes and echoes remain unchanged; old/future owners refuse before writes. Project pages reuse the existing versioned catalog inventory cursor. No outer operation, public remote protocol, persisted schema or credential format changes.

Selected native provider reads use supervisor-only probeSelectedAgent with closed version1 request/result (src/shared/contracts/agent.ts). Old supervisors reject the distinct procedure name; future versions and unknown fields refuse before probing. Replies echo the exact provider and native environment. This read never writes or publishes discovery cache state or schedules automatic installation; existing cache versions and full discovery behavior are unchanged. The additive local procedure refreshes the hop18 fingerprint only; public remote allowlists and schemas remain unchanged.

Custom native ACP registration uses closed local admin v16 (HOST_ADMIN_V16_VERSION in src/shared/hostAdminProtocol.ts), with closed CUSTOM_ACP_AGENTS_VERSION1 commands and JSON metadata (src/shared/contracts/customAcpAgents.ts). Earlier admin1–15 schemas and echoes remain unchanged; old/future envelopes refuse before effects. Every write is computed from the settings authority’s fresh CAS snapshot; same-target revision changes refuse. Existing generic instances, native command scoping and sealed provider environment storage are reused without a settings/DB/cache migration. No supervisor RPC, procedure-map pin, public remote route, outer capability or credential domain changes.

- **Client/host hop**
  - Version constant: `src/shared/clientHostHop.ts` `CLIENT_HOST_HOP_VERSION` (19), `PREVIOUS_CLIENT_HOST_HOP_VERSION` (18)
  - Mirrored copies / consumers: Aliases `PORACODE_CLIENT_RUNTIME_VERSION` (preload), `IPC_PROCEDURE_MAP_VERSION`, `BACKEND_HOST_PROTOCOL_VERSION`; `native/hostd/src/desktop_ipc/protocol.rs` (19)
  - Old artifacts: Mismatched peers are rejected typed. Additive procedure names only refresh the fingerprint pin in `src/shared/ipc/procedureMapVersion.test.ts`.
- **Host transport interface**
  - Version constant: `src/renderer/hostTransport/types.ts` `HOST_TRANSPORT_VERSION` (2), `PREVIOUS_HOST_TRANSPORT_VERSION` (1)
  - Mirrored copies / consumers: In-process `HostTransport` implementations
  - Old artifacts: Bump when the request or subscribe contract changes.
- **Native hostd ready line and framed IPC**
  - Version constant: `native/hostd/src/framed_ipc.rs` `FRAMED_IPC_PROTOCOL_VERSION` (1) mirrors `src/shared/ipc/transport/framedIpcTransport.ts`; ready stdout JSON adds `custody` (`hostRootId`, `fencingEpoch`) and optional `framedIpc` (`transport: tcp`, host, port)
  - Mirrored copies / consumers: `native/hostd` stdout consumer; framed IPC peers
  - Old artifacts: Ready JSON keys are additive and older readers ignore them; `framedIpc` is absent unless framed IPC is enabled. The hello handshake rejects a mismatched `protocolVersion` before any request reaches the handler.
- **Client engine worker**
  - Version constant: `src/renderer/state/remote/engine/protocol.ts` `CLIENT_ENGINE_PROTOCOL_VERSION` (3)
  - Mirrored copies / consumers: `clientEngineWorker.ts`, `clientEngineHost.ts`
  - Old artifacts: A stale chunk pair answers `protocol-mismatch` and the host falls back.
- **Supervisor flow control**
  - Version constant: `src/shared/ipc/events.ts` `SUPERVISOR_EVENT_BACKPRESSURE_VERSION` (1)
  - Mirrored copies / consumers: None
  - Old artifacts: Controls are sent only to peers that advertised support. Gap: the Rust host neither advertises nor handles them.
- **Canonical admission**
  - Version constant: `src/shared/canonicalAdmissionProtocol.ts` `CANONICAL_ADMISSION_VERSION` (2)
  - Mirrored copies / consumers: `canonicalAdmissionVersions` capability in `src/shared/ipc/events.ts`
  - Old artifacts: Capability-gated; older peers keep earlier semantics. Gap: the Rust host does not advertise the capability.
- **Workspace runtime launch**
  - Version constant: `src/shared/threadWorkspaceRuntimeProtocol.ts` `THREAD_WORKSPACE_RUNTIME_VERSION` (1), `CONTROLLED_WORKSPACE_RUNTIME_VERSION` (3)
  - Mirrored copies / consumers: None
  - Old artifacts: Closed private requests; unsupported or future peers refuse before launch. Gap: nothing in the Rust host or TypeScript sends or handles them.
- **Settings transactions**
  - Version constant: `src/shared/settingsTransactions.ts` `SETTINGS_TRANSACTION_VERSION` (1)
  - Mirrored copies / consumers: `src/shared/ipc/procedures/settings.ts`, `native/hostd/src/settings_authority.rs`, `desktop_ipc/service_rpc.rs`
  - Old artifacts: Revisions are not persisted and are invalid across authority lifetimes.
- **Remote HTTP bridge**
  - Version constant: `src/shared/remote/httpBridgeProtocol.ts` `REMOTE_HTTP_BRIDGE_VERSION` (3); `native/hostd/src/remote_http_bridge.rs` `PROTOCOL_VERSION` (3)
  - Mirrored copies / consumers: `src/shared/remote/httpBridgeValidation.ts`, `src/main/preload.ts`
  - Old artifacts: Exact handshake; mismatch fails closed.
- **SSH environment runtime**
  - Version constant: `src/shared/backendHostProtocol.ts` `DesktopInitConfig.environmentAssets` (carried by the hop version) and `native/hostd/src/managed_ssh/environment.rs` `SSH_ENVIRONMENT_PROTOCOL_VERSION` (1; standalone `--ssh-environment-v1` mode)
  - Mirrored copies / consumers: `src/shared/backendHostProtocol.ts`, `native/hostd/src/desktop_ipc/`, `native/hostd/src/managed_ssh/environment.rs`
  - Old artifacts: Desktop SSH runs natively inside `poracode-hostd` (`ManagedSshService`) over `BackendHostProtocol`; additive optional fields in `environmentAssets` keep older desktop callers working without a protocol bump.
- **Local host control**
  - Version constant: `src/shared/hostControlProtocol.ts` `HOST_CONTROL_PROTOCOL_VERSION` (2), `HOST_CONTROL_DISCOVERY_VERSION` (1), `hostServiceCapabilitiesSchema`
  - Mirrored copies / consumers: Desktop and headless describe builders; `native/poracode-cli/src/status.rs`
  - Old artifacts: Literal version check; capability flags default to false when omitted.
- **Remote protocol**
  - Version constant: `src/shared/remote/protocol/core.ts` `PORACODE_REMOTE_PROTOCOL_VERSION` (17); `native/hostd/src/lib.rs`, `native/poracode-cli/src/doctor.rs` `REMOTE_PROTOCOL_VERSION` (17)
  - Mirrored copies / consumers: Desktop and headless servers, renderer, PWA, iOS, Android, SSH helper, generated contract, stored-pairing lists
  - Old artifacts: Additive optional fields and negotiated capabilities stay within a version; regenerate contract artifacts together. Protocol 16 raises crew limits (roles 6 -> 64, role parallel 4 -> 32, saved crews 24 -> 500) and protocol 17 raises role parallel 32 -> 64, moving `sourceHash` and Kotlin shards 152 -> 154 while `manifestHash` and Swift 182 stay unchanged; generated native validators compile those maxima in, so exact-match pairing keeps a v15 client from receiving larger crews. Terminal-watch ready results and v2 baseline chunks may carry additive optional `repliesFromCursor`; older clients strip it and keep suppressing replies for the whole baseline; older hosts omit it; no protocol or cursor-sync version bump.
- **Thread runtime selection**
  - Version constant: `src/shared/remote/protocol/threadRuntimeSelection.ts` `REMOTE_THREAD_RUNTIME_SELECTION_VERSION` (1)
  - Mirrored copies / consumers: Live descriptor, remote HTTP clients, browser/managed loopback, TUI, native launch transports, generated mirrors
  - Old artifacts: Introduced within remote protocol 15; protocol 16 leaves it unchanged, and crew bindings v2 and v3 both count as explicit selections. Explicit runtime starts require a live v1 advertisement and use dedicated versioned paths that previous hosts cannot dispatch. Ordinary starts, SSH launcher discovery, pairing, and saved native imports stay on the base routes. SQLite migration 81 keeps old SDK references byte-for-byte, marks retired Cursor references and Cursor history without a reference as unavailable, and migrates unsent drafts.
- **Remote capability versions**
  - Version constant: `src/shared/remote/protocol/core.ts` capability constants (`TERMINAL_CURSOR_SYNC_*`, `REMOTE_*_VERSION`)
  - Mirrored copies / consumers: Server support lists such as `native/hostd/src/ws_scoping.rs` (`TERMINAL_CURSOR_SYNC_VERSION` 1, `_V2_VERSION` 2) and `http_v3/session.rs`; `src/shared/remote/terminalCursorSync.ts`
  - Old artifacts: Absent capability means legacy behavior; a changed meaning needs a new version.
- **Device workspace sessions**
  - Version constant: `src/shared/deviceWorkspace.ts` `DEVICE_WORKSPACE_VERSION` (1); `native/hostd/src/device_workspace.rs`
  - Mirrored copies / consumers: Optional descriptor capability, thread-scoped HTTP routes, renderer, generated remote/native contracts
  - Old artifacts: Negotiated versions and host generations fail closed. Leases and captures are ephemeral.
- **Device agent authorization**
  - Version constant: `src/shared/deviceWorkspaceAgentProof.ts` `device-v1` proof prefix
  - Mirrored copies / consumers: Bundled Devices plugin
  - Old artifacts: Gap: nothing in the Rust host mints or checks `device-v1` proofs.
- **Detached device preview window**
  - Version constant: `src/shared/devicePreviewWindow.ts` `DEVICE_PREVIEW_WINDOW_NAME`, `DEVICE_PREVIEW_WINDOW_URL`
  - Mirrored copies / consumers: Main-window admission, renderer-owned same-origin portal
  - Old artifacts: Exact versioned blank URL and frame name only; secondary windows, navigation and nested popups are denied. No device lease or persisted state is transferred.
- **Device live preview**
  - Version constant: `src/shared/devicePreview.ts` `DEVICE_PREVIEW_VERSION` (1), `dwp1_` one-use tickets; `native/hostd/src/device_workspace.rs`, `device_preview.rs`
  - Mirrored copies / consumers: Optional lenient `deviceWorkspace.livePreview`, enumerated `/preview/v1` HTTP routes (including POST `close`), feature-only input/credit WS channels, shared client and generated/native contracts
  - Old artifacts: Snapshot-v1 readers strip the optional field. Each open/reconnect binds host generation, thread, principal, lease, preview ID and channel; a stale close cannot retire a replacement. Remote14/strict host-control2 and global media framing stay unchanged.
- **Device Hub deployed artifact**
  - Version constant: `src/shared/deviceHubArtifact.ts` `DEVICE_HUB_ARTIFACT_VERSION` (3), `DEVICE_HUB_CLIENT_ADAPTER_VERSION` (3); `native/hostd/src/device_workspace/artifact.rs` (checks both, and the platform, arch and ABIs in `DEVICE_HUB_QUALIFIED_TARGETS`)
  - Mirrored copies / consumers: `scripts/prepare-device-hub.mjs`, isolated Hub0.23.2 frozen package lock, public client1.12.2 maintained package patch, native-patch1 module/receipt, bootstrap, package/source/patch/scrcpy hashes and platform/runtime-ABI qualification
  - Old artifacts: Missing, pre-adapter, future, modified or unqualified artifacts cannot advertise live preview. Runtime never installs, downloads or compiles helpers. Native qualification is platform/ABI-specific.
- **Remote bounded reads and notices**
  - Version constant: `src/shared/remote/catalogReadContract.ts` `CATALOG_READS_CAPABILITY` (`bounded-v1`), also in `native/hostdb-writer/src/reader.rs`; `src/shared/remote/protocol/runtimeHistoryNotice.ts`
  - Mirrored copies / consumers: Opaque cursor prefixes in `historyReadContract.ts`
  - Old artifacts: A changed cursor or token meaning needs a new prefix or token, never a silent downgrade.
- **Remote thread command variants**
  - Version constant: `src/shared/contracts/thread.ts` `remoteThreadCommandSchema`
  - Mirrored copies / consumers: `native/hostd/src/http_v3/threads/commands.rs`, generated bindings, native encoders
  - Old artifacts: Older hosts must reject unknown variants before any mutation. They ignore the optional `repositories` of `start`, so send it only with ids that `listProjectRepositories` of the same host returned. The optional `repositoryIds` on file checkpoints names the repositories saved there; without it a client treats only the project folder as saved.
- **Environment auth-authority marker**
  - Version constant: `src/shared/environments.ts` `ENVIRONMENT_AUTH_AUTHORITY_HEADER`
  - Mirrored copies / consumers: Parent environment proxy
  - Old artifacts: A parent without the marker is a supported degraded mode; clients fail closed.
- **Relay framing**
  - Version constant: `src/shared/remote/relayProtocol.ts` `PORACODE_RELAY_PROTOCOL_VERSION` (3)
  - Mirrored copies / consumers: `native/hostd/src/relay_client.rs` and `native/relay-server/src/protocol.rs` (both 3)
  - Old artifacts: Update both sides together.
- **Browser-forward origins and cookies**
  - Version constant: `native/hostd/src/forward_auth.rs` `COOKIE_NAME` (`__Host-poracode-forward`); `relayProtocol.ts` `RELAY_FORWARD_SESSION_COOKIE_NAME` (`lc_forward`), `RELAY_ROUTING_COOKIE_NAME` (`lc_relay`, also in `native/relay-server/src/server.rs`)
  - Mirrored copies / consumers: Browser cookie jars and origin storage outlive deploys
  - Old artifacts: Never rename or reuse; previously served origins stay reserved.
- **CLI hook event protocol**
  - Version constant: `src/shared/contracts/agentEvent.ts` `PROTOCOL_VERSION` (1), `MIN_PROTOCOL_VERSION` (1); same pair in `native/crates/poracode-hook-contract/src/lib.rs`
  - Mirrored copies / consumers: `native/poracode-hook/src/lib.rs` `HOOK_PROTOCOL_VERSION` (1), OpenCode forwarder, `native/hostd/src/lib.rs` `AGENT_EVENT_PROTOCOL_VERSION` (1), `native/hostd/src/managed_supervisor/hook.rs`, WSL bridge
  - Old artifacts: Raise the minimum only when deliberately dropping compatibility.
- **Chrome sidebar bootstrap**
  - Version constant: `src/shared/chromeSidebarProtocol.ts` `CHROME_SIDEBAR_PROTOCOL_VERSION` (2); `chrome-extension/manifest.json` `version`
  - Mirrored copies / consumers: `chrome-extension/background.js`, `src/main/browser-host/external/ChromeBridgeServer.ts`
  - Old artifacts: Old hosts get a localized upgrade hint; unknown sidebar versions receive no credentials. The replaced-connection close code (`CHROME_BRIDGE_REPLACED_CLOSE_CODE`) is additive: an older extension treats it as an ordinary close, and an older host never sends it, so 0.2.3 then reconnects as before. `CHROME_SIDEBAR_EXTENSION_IDS` lists the Chrome Web Store ID first (the manifest `key`) and keeps the development key's ID for unpacked 0.2.x installs; store installs get chat credentials only from apps that list the store ID.
- **Scoped ACP authentication**
  - Version constant: `src/shared/contracts/agent.ts` `ACP_AUTHENTICATION_CONTROL_VERSION` (1); `native/hostd/src/native_supervisor/detection_usage.rs`
  - Mirrored copies / consumers: Host and supervisor use distinct local `controlAcpAuthentication`; signals stay in-process
  - Old artifacts: Closed version-1 start/cancel envelope. Old peers reject the new name before auth; future versions refuse. Legacy auth, remote allowlist and hop stay valid.
- **Controlled integration OAuth**
  - Version constant: `src/shared/contracts/mcpAuthentication.ts` `MCP_AUTHENTICATION_CONTROL_VERSION` (1); `native/hostd/src/native_supervisor/mcp.rs`
  - Mirrored copies / consumers: Supervisor-only `controlMcpAuthentication`; local admin v11 and CLI login JSON
  - Old artifacts: Closed format 1 start/wait/cancel with UUID and exact target echoes. Wait binds account identity; cancel joins actual requests/listeners. Signals and credential keys stay supervisor-owned. Old peers reject the new name before effects; future versions/fields refuse. Legacy MCP/plugin RPCs, remote allowlist, hop18 and credential stores stay unchanged.
- **Controlled thread execution**
  - Version constant: `src/shared/contracts/threadExecution.ts` `THREAD_EXECUTION_CONTROL_VERSION` (2), `THREAD_EXECUTION_RESERVATION_VERSION` (1); same values in `native/hostd/src/native_supervisor/sessions.rs`
  - Mirrored copies / consumers: Supervisor-local `controlThreadExecution`, outside the remote allowlist
  - Old artifacts: Closed prepare/start/cancel with supervisor-minted operation IDs. Reservations exclude conflicting input/replacement until confirmed startup and runtime retirement are joined. Old supervisors reject the distinct name before effects; legacy thread schemas, hop 18, local admin v1–v13 and public routes remain unchanged. Distinct supervisor-local reserveThreadExecution uses closed THREAD_EXECUTION_RESERVATION_VERSION1 with a caller UUID and exact thread ID. Prepare/cancel reuse the execution registry and bounded completed receipts; cancel-before-prepare blocks a late duplicate within retained custody. Legacy control1 requests/results remain unchanged. Old peers reject the new name before effects; it stays outside the remote allowlist and hop18 remains compatible.
- **Local host administration**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_VERSION` (1) and `HOST_ADMIN_V2_VERSION` to `HOST_ADMIN_V25_VERSION`; `native/hostd/src/host_admin.rs` accepts 1-25
  - Mirrored copies / consumers: Local authenticated owner control, CLI and headless administration; `admin_version` in `blood-helpers/poracode-cli/owner_link.blood`, which picks the version of each command for the Blood CLI
  - Old artifacts: Closed v1–v8 schemas remain accepted unchanged. V3 guards interactive profile edits; v4 provides public inventories; v5 checks profile creation before hidden input; v6 changes saved MCP enabled state/removal; v7 adds full saved-user MCP definitions and host-revision-checked replacement; v8 adds persisted-thread metadata and confirmed runtime closure. Separate closed v9 checks MCP creation metadata/storage before hidden input; final definition writes remain v7 and recheck current state. Closed v10 adds plugin account metadata/selection/logout and saved-user MCP OAuth status/revision-checked logout; prior versions remain unchanged. Closed v11 adds controlled integration start/wait/cancel. Closed v12 adds catalog/package operations and plugin enable policy, with reviewed digest checks and public metadata format 1; earlier command schemas stay closed. Closed v13 adds bounded persisted-session snapshot start/read/cancel; v1–v12 stay closed unchanged. Replies echo the requested inner version; old/future versions refuse before effects. Outer operations/capabilities remain unchanged. Closed v14 registers/inspects local projects; v15 owns held CLI runs; v16 manages custom native ACP registration; v17 reads passive provider observations or explicitly refreshes the selected environment; v18 changes saved session metadata using confirmed closure and a fresh owner-guarded narrow write. Closed v19 prepares exact saved-session continuation; earlier v1-v18 schemas/results remain accepted unchanged and echoed by requested version. Closed v20 registers an explicit native directory and prepares run options or a task through the same owner; v1-v19 stay unchanged. Its format-1 directory selection wraps the existing project metadata and options/run result. Closed v21 opts into native run file custody with distinct project/directory/resume preparation actions; older schemas stay closed and reject before effects. Metadata-only preparation and bounded descriptor reads/copies use the existing attachment storage and prompt/history segments; output/directory formats remain 1. No public route, outer capability, settings/DB or credential-store change.
- **Controlled CLI run output**
  - Version constant: `src/shared/contracts/hostRun.ts` `HOST_RUN_FORMAT_VERSION` (1), `HOST_RUN_TOOL_EVENT_FORMAT_VERSION` (2)
  - Mirrored copies / consumers: Local owner, CLI stdout/automation; `blood-helpers/poracode-cli/run.blood`
  - Old artifacts: Closed local-admin v15 prepare/start/read/cancel; a held start request owns cancellation and joined retirement. Printed format 1 uses bounded cursor chunks and explicit replacement/completion records. Earlier admin versions, outer capabilities, public routes and credential domains remain unchanged. Exact saved-session preparation uses distinct closed admin19; start/read/cancel and printed output format1 remain admin15-compatible. It preserves the stored provider-owned session reference, configuration and metadata; unknown/future data, busy or changed selections refuse without fallback.
- **CLI session export**
  - Version constant: `src/shared/contracts/sessionExport.ts` `SESSION_EXPORT_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: `native/hostdb-writer/src/export_session.rs` (`--export-session`), `blood-helpers/poracode-cli/session_export.blood`, local admin v13 and exported JSON
  - Old artifacts: Exported JSON format 1 contains one committed persisted-thread snapshot. The export child reports progress as unversioned JSON lines. CLI verifies bounded chunk identities, offsets and SHA256 before exclusive file publication. No import, DB/settings or public remote change.
- **CLI guided MCP creation preflight**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_INVENTORY_FORMAT_VERSION` (1), `hostAdminMcpCreationCheckSchema`
  - Mirrored copies / consumers: Local admin v9 and guided `mcp add`
  - Old artifacts: Closed format1/saved-user acknowledgement checks only the selected ID/name and storage capability. It carries no transport/secret values and is not a reservation. Mismatched/private/future replies refuse before hidden input. V7 explicit file/stdin writes and format2 commit acknowledgements remain unchanged.
- **CLI persisted session administration**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_SESSION_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Local admin v8, `sessions list/inspect/stop --json`
  - Old artifacts: Format 1 bodies use persisted-profile scope, curated metadata, opaque existing database cursors and explicit confirmed retirement. Private configuration/provider session identities, future bodies and mismatched selected IDs refuse rather than being printed. History and database schemas remain unchanged.
- **CLI resolved launch configuration**
  - Version constant: `formatVersion` in `blood-helpers/poracode-cli/configure.blood` (2; the retired Node CLI printed 1, without the source `settings`)
  - Mirrored copies / consumers: `configure --effective --json`, operator scripts
  - Old artifacts: New format 1 view; scripts check its formatVersion. Saved configuration, existing --show and local-admin request versions remain unchanged.
- **CLI detailed running-owner status**
  - Version constant: `formatVersion` in `blood-helpers/poracode-cli/owner_details.blood` (1)
  - Mirrored copies / consumers: `status --details --json`, operator scripts
  - Old artifacts: New format 1 / running-owner view uses existing authenticated describe/status with captured expectedGeneration. Basic status JSON stays unchanged; unsupported owners refuse the detailed operation. No host-control operation, capability or wire version changes.
- **CLI shell completion**
  - Version constant: `packages/poracode-cli/lib/completion.mjs` `CLI_COMPLETION_VERSION` (1)
  - Mirrored copies / consumers: Launcher and bundled server, generated Bash/Zsh/Fish/PowerShell scripts, `completion --json`
  - Old artifacts: Closed query/catalog version 1 is independent of host administration. Scripts validate the response header; unknown query versions refuse before runtime/profile/owner effects. Query words are data, not CLI operations. Both entrypoints use the same source; script versions derive from the constant.
- **Desktop CLI package manifest**
  - Version constant: `packages/poracode-cli/lib/desktopBundle.mjs` `DESKTOP_CLI_MANIFEST_VERSION` (2), mirrored by `blood-helpers/poracode-cli/desktop.blood` `DESKTOP_MANIFEST` and `desktopBundle.d.mts`
  - Mirrored copies / consumers: Writer `scripts/prepare-desktop-cli.mjs` (packaged `desktop-cli/manifest.json` and launcher, marker `poracode-desktop-cli-v2`); readers are the native program, `src/main/desktopCliRegistration.ts`, `build/after-pack.cjs`, `build/linux-cli.cjs` and `scripts/qualify-desktop-launch.mjs`
  - Old artifacts: Format 2 starts the native program `cli/<target>/poracode-cli[.exe]` (`runtime: "native"`). Format 1 started Electron as Node with `bootstrap.mjs` and `app.asar/dist/cli-runtime`; packages no longer contain these. The manifest, the launcher and the program ship in one package and are replaced together, so there is no migration: the native program, registration and qualification refuse another format. `files` lists only the launcher, because signing changes the program after staging. Command names and profiles are unchanged. Pre-upgrade refusal covered in `prepare-desktop-cli.test.mjs`.
- **AppImage command entry**
  - Version constant: Markers `poracode-appimage-cli-v2` (`src/main/desktopCliAppImage.ts`) and `poracode-appimage-cli-entry-v2` (`build/linux-cli.cjs`)
  - Mirrored copies / consumers: The registered shim sets `PORACODE_APPIMAGE_CLI=1`; AppRun removes it and starts the native program of the fresh mount
  - Old artifacts: AppRun has no general `ELECTRON_RUN_AS_NODE` entry any more. It still accepts the exact shape of the v1 shim (`-e <bootstrap> -- poracode ...`), because the image can be updated before the desktop app starts and replaces that shim. A v2 shim with an older image (a downgrade) opens the desktop app instead of the command. Covered in `desktopCliAppImage.test.ts`.
- **Desktop CLI command registration**
  - Version constant: `src/main/desktopCliRegistration.ts` `DESKTOP_CLI_REGISTRATION_VERSION` (1), `build/desktop-cli.nsh` `PORACODE_CLI_REGISTRATION_VERSION` (1)
  - Mirrored copies / consumers: macOS/Linux OS-local JSON under appData; Windows registry32 `HKCU\Software\Poracode\DesktopCli\<channel>\Registration`; staged NSIS channel/command/hash constants
  - Old artifacts: Separate closed OS format 1 readers record binding custody, installation UUID and native account. macOS and Linux record uid, selected executable, launcher path/hash and symlink. Windows records SID, prepared/installed/removing state, selected prefix/command/hash, whether the PATH entry was added and the original value kind/presence. Future/foreign/partial layouts refuse; removals preserve unrelated bytes. No host-profile/service/credential format changes. Launcher v2 keeps format 1: ownership is the record, never the marker in the launcher. The link (macOS, deb, pacman) and the PATH entry (Windows) point at the same path as before, and the recorded digest is refreshed. An AppImage shim is replaced when its bytes match the record; edited bytes are preserved. Pre-upgrade cases are in `desktopCliRegistration.test.ts` and `scripts/fixtures/desktop-cli-registration.nsi`.
- **CLI public inventories**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_INVENTORY_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Local admin projections, `plugins list/refresh --json`, `mcp list/inspect --json`, `providers drivers --json`
  - Old artifacts: Format 1 bodies carry formatVersion independently of inner admin v4/v5. Existing v4 body schemas stay unchanged. Earlier/future formats and unknown private fields refuse instead of printing raw configuration.
- **CLI integration accounts**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Local admin v10; `plugins accounts` and `mcp auth` metadata/acknowledgements
  - Old artifacts: Closed format 1 separates plugin-service-accounts from saved-user-oauth. Private/future/mismatched replies refuse without retry; no credential-store or outer-protocol change.
- **CLI catalog administration**
  - Version constant: `src/shared/contracts/hostPluginCatalog.ts` `HOST_ADMIN_CATALOG_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Local admin v12, CLI catalog/package/enable commands
  - Old artifacts: Closed format 1 echoes the exact command and global scope. Public package reviews omit executable arguments and MCP transport values. Install/update requires a reviewed digest; receipt/account custody remains in the existing supervisor service, and enable preferences use existing settings CAS. No public remote, outer host-control or persisted-store change.
- **CLI saved MCP changes**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION` (1)
  - Mirrored copies / consumers: Local admin v6, `mcp enable/disable/remove --json`
  - Old artifacts: Format 1 confirms only the saved-user change/ID/enabled flag. Future/private/mismatched result bodies refuse output without retry. Existing settings and inventory formats stay unchanged.
- **CLI saved MCP definitions**
  - Version constant: `src/shared/hostAdminProtocol.ts` `HOST_ADMIN_MCP_DEFINITION_FORMAT_VERSION` (2)
  - Mirrored copies / consumers: Local admin v7, `mcp add/configure --json`
  - Old artifacts: Format 2 confirms only the saved-user add/configure change and ID. Old v6 format 1 remains unchanged. Private/future/mismatched bodies refuse output without retry; MCP configuration/OAuth and settings formats remain unchanged.
- **Locked Computer Use socket**
  - Version constant: `native/locked-computer-use/src/lcu_logic.h` `LCU_PROTOCOL_VERSION` (1: `CONSUME 1`, `ALLOW 1 …`, `DENY 1 …`)
  - Mirrored copies / consumers: Helper `native/computer-use-helper/src/backend/macos/locked_use/socket.rs`; installed plug-in bundles
  - Old artifacts: Closed v1. The plug-in denies any other version, malformed or oversized line; the helper answers unknown requests with a `DENY`. A new version needs a new request verb version and must keep denying on mismatch, because an installed plug-in outlives app updates.
- **WSL bridge**
  - Version constant: `native/wslexec/src/bridge.rs` `BRIDGE_VERSION` (`3.0.0`), `--bridge-v1`
  - Mirrored copies / consumers: Hook `PROTOCOL_VERSION` inside the bridge
  - Old artifacts: Bump on every behavior, endpoint, auth, or wire change so deployed copies are replaced. Gap: the Rust host does not start the bridge.
- **WSL staging worker**
  - Version constant: `native/hostd/src/native_supervisor/wsl.rs` `--wsl-staging-v1` mode (also a `--hello` capability)
  - Mirrored copies / consumers: Content-keyed helper generations
  - Old artifacts: A changed request shape needs a new mode name. Gap: no TypeScript caller uses the mode.
- **Cursor SDK worker**
  - Version constant: `src/supervisor/agents/cursor/sdkWorkerProtocol.ts` `CURSOR_SDK_WORKER_PROTOCOL_VERSION` (9)
  - Mirrored copies / consumers: Staged WSL helper copy
  - Old artifacts: A stale staged copy must fail the handshake.
- **Node sidecar**
  - Version constant: `src/supervisor/sidecar/sidecarEntry.ts` and `native/crates/poracode-supervisor/src/sidecar.rs` `SIDECAR_PROTOCOL_VERSION` (6)
  - Mirrored copies / consumers: `native/hostd/src/native_supervisor/sidecar_host.rs`, `sidecarEntry.cjs`
  - Old artifacts: Exact-match handshake; the host and the bundled sidecar ship together.
- **MCP launch helpers**
  - Version constant: `src/supervisor/mcp/mcpToolFilterConfig.ts` envelope keys (`MCP_FILTER_CONFIG_*_ENV`, `MCP_STDIO_CONFIG_ENV`, `MCP_HTTP_RELAY_CONFIG_VERSION` 1); `native/mcp-relay/src/config.rs`; produced by `native/hostd/src/native_supervisor/user_mcp.rs`
  - Mirrored copies / consumers: the native `poracode-mcp-relay` binary, staged per supervisor into WSL
  - Old artifacts: Envelopes are per launch and ship with their helper. A new shape takes a new key or version; helpers refuse unknown versions before connecting.
- **Native MCP relay**
  - Version constant: `native/mcp-relay` crate (`0.4.0`), `--hello` `relayConfigVersion` (1), `probe`, `scopedLaunch`; shares `MCP_HTTP_RELAY_CONFIG_VERSION` (1), `MCP_STDIO_CONFIG_VERSION` (1), and `MCP_FILTER_CONFIG*` (v1/v2/v3) envelopes
  - Mirrored copies / consumers: `scripts/prepare-mcp-relay.mjs`, `resources/wsl-helpers/mcp-relay/<target>/poracode-mcp-relay` + `manifest.json`, `native/hostd/src/native_supervisor/wsl_mcp.rs`
  - Old artifacts: Staging runs `--hello` and refuses a binary whose `relayConfigVersion` differs from the client constant or whose `probe` or `scopedLaunch` capability is not `true`. Before a WSL launch the host checks `--hello` again (`relayConfigVersion` 1, `scopedLaunch`, `httpRelay`, arch). The binary handles `stdio`, `http`, `https:` and legacy `sse` and fails closed on unknown config versions before connecting.
- **Native Git helper**
  - Version constant: `native/git-helper/src/protocol.rs` `GIT_HELPER_PROTOCOL_VERSION` (6); crate version `0.8.5`
  - Mirrored copies / consumers: `scripts/prepare-git-helper.mjs`, `resources/wsl-helpers/git-helper/<target>/poracode-git-helper`, `native/hostd/src/native_supervisor/git_workspace.rs`, `git_workspace/exec.rs`
  - Old artifacts: v5 added the `checkpoint` request; v6 is the current wire protocol. Staging runs `--hello` and refuses a binary whose `protocolVersion` differs; `--serve-v3`, `--watch-v3` and `--exec-v1` fail closed on unknown flags or mismatched envelopes.
- **Native WSL filesystem service**
  - Version constant: `native/wslfs/src/protocol.rs` `WSLFS_PROTOCOL_VERSION` (2)
  - Mirrored copies / consumers: `scripts/prepare-wslfs.mjs`, `resources/wsl-helpers/wslfs/<target>/poracode-wslfs` + `manifest.json`
  - Old artifacts: The binary fails closed with `EPROTOCOL` on a mismatched envelope `protocolVersion`; verbs absent from a revision return `EUNIMPLEMENTED`. Gap: the Rust host has no client for this protocol.
- **Native WSL execution custody service**
  - Version constant: `native/wslexec/src/protocol.rs` `WSLEXEC_PROTOCOL_VERSION` (1, frozen), `WSLEXEC_PROTOCOL_VERSION_V2` (2, continuity)
  - Mirrored copies / consumers: `scripts/prepare-wslexec.mjs`, `resources/wsl-helpers/wslexec/<target>/poracode-wslexec` + `manifest.json`; `native/hostd` uses the watch mode (`git_workspace/watcher.rs`) and the command mode (`git_workspace/wsl_commands.rs`)
  - Old artifacts: The binary fails closed on a mismatched envelope `protocolVersion`. Re-adoption and output durability do not exist in v1. Gap: the Rust host has no client for the execution envelopes.
- **Optional Blood helpers**
  - `poracode-hostd --helper-plan-v1` checks the same helper protocols under `resources/blood-helpers`, including both executor handshakes: eight programs on every system, plus `wslfs` and `wslexec` on Linux and the service launcher and PTY job owner on Windows. The executor, launcher and job owner keep their v1 manifests. Each other manifest adds per-target sizes and SHA-256 digests of the final binaries.
  - The launcher and job owner have no `--hello`. They are verified by digest and their `--version` line. A Windows package can also carry the Linux `hook`, `wslfs` and `wslexec` images for WSL, verified by digest alone. Without them WSL keeps the Rust helpers. A distribution whose Blood image does not start also returns to Rust until the host ends.
  - Electron and the Node server entry also verify the staged Blood hostd, hostdb writer, computer-use helper and CLI in parallel with the v1 plan. `src/shared/native/bloodPrograms.ts` pins the corresponding Cargo versions and wire protocols. Keep the existing manifests and require canonical paths without links, matching digests and live handshakes. macOS additionally checks code signatures. Windows and Linux accept unsigned helpers. An old or incomplete set falls back to the default host.
  - The standalone Blood writer can serve desktop imports and the host's writer path. It reads and writes the same database, custody journal, search index, session export and transfer package, so a change of one of those formats or a new migration needs the same change in `blood-helpers/hostdb-writer`. The Blood CI job compares both writers.
  - An installed Windows service keeps the launcher recorded by digest in its registration. Pinned service images never include Blood. `PORACODE_PINNED_SERVICE_V2=1` takes precedence over saved choices and environment overrides.
  - Existing settings default to Rust. The remote-v3 settings additions are optional, and the host supplies `experimentalRuntime` only on reads and acknowledged writes. Missing or incompatible resources fall back to Rust before the supervisor starts.
  - The desktop shell key `desktop-frontend-v1` stores `blood` or `electron`. Profiles without the key use the legacy shared choice. The private desktop bridge stays at v1 because the handshake and pairing requirements are unchanged. Electron can add frontend status, app and Electron versions, channel and an initial update status to bootstrap. After ready, Electron sends `updateStatus` and Blood sends `updateAction` for check, download or install. Older peers ignore unknown fields and post-ready lines. New clients accept the previous bootstrap without these fields. No remote protocol or persisted state changes.
  - The v1 bootstrap can carry `desktopControl` `{version: 1, port, token}`, a one-use loopback capability served by `src/main/backend/bloodControl.ts` with the backend-host framing (`BACKEND_HOST_PROTOCOL_VERSION`). It forwards an allowlist of reads and borrowed settings to Electron's owner; consent and owner lifecycle are never forwarded. An older child ignores the field, a child that receives none keeps its previous behaviour, and another grant version is refused. Covered in `bloodControl.test.ts` (parent) and `blood/packages/shell_desktop/managed_desktop_tests.blood` (child: bootstraps with and without the grant, and refused grants).
  - Blood desktop writes `<profile base>.blood-welcome-pending` beside a profile that had no database, and removes it once the welcome overlay is answered. Other clients ignore the file.
  - The v1 desktop pipe advertises optional settings support with `PORACODE_BLOOD_PRIVACY_V1=1`. Only after `ready`, the child can request a consent snapshot or revision-checked edit with `privacy-v1`, or a favorites or commit preference change with `picker-v1`. Replies echo a positive safe integer ID. Only the parent’s unsolicited initial picker snapshot uses ID zero. Settings lines are bounded to 16 KiB on stdin and post-ready stdout. Update actions retain their 1,024-character limit. Older children ignore unknown lines. A child without an enabled parent refuses settings writes and keeps consent locked. Bad or busy requests with usable IDs fail explicitly. Neither extension changes paired-host permissions, the remote protocol or the on-disk settings format.
- **Native executor (`execd`)**
  - Version constant: `native/execd/src/protocol.rs` `PROTOCOL_VERSION` (5), `INVENTORY_PROTOCOL_VERSION` (6); `store.rs` `SCHEMA_VERSION` (4), readoption (5), recovery (6); `native/hostd/src/native_supervisor/execd_client.rs` `EXECD_PROTOCOL_VERSION` (5); `src/shared/contracts/execdArtifact.ts` `EXECD_MANIFEST_VERSION` (1)
  - Mirrored copies / consumers: `scripts/prepare-execd.mjs`, staged `execd-v1.exe` + `manifest.json`, `native/hostd/src/native_supervisor/execd_client.rs`, `execd_recovery.rs`
  - Old artifacts: Independently staged executor (Windows service plus POSIX PTY custody on macOS/Linux). Service protocol 5 requires a fresh authenticated service with stream write-back continuity; older protocol versions are refused, not migrated. The additive `pipe-merged` start mode is sent only to an executor that advertises `pipe-stderr-merge-v1`; an older one receives `pipe` and keeps discarding a command's stderr. The additive `pipe-tail` start mode and its `stderr-take` request (answered by a `stderr` frame) are sent only to an executor that advertises `pipe-stderr-tail-v1`; an older one receives `pipe`, and the host shows its general empty-reply message. The kept stderr is in memory only, so nothing persisted changes. Gap: the host does not verify `manifest.json` hashes before launch.
- **Native host DB writer (`poracode-hostdb-writer`)**
  - Version constant: `native/hostdb-writer` crate version/`--hello` `helperVersion` (`0.2.0`) & `PROTOCOL_VERSION` (1); `--hello` reports `latestSchemaVersion` (`86`) and `registryDigest` · narrow catalog edits use `catalog_intent_v2`, `catalog_thread_edit`, `catalog_thread_patch`, `catalog_archive_threads`, `register_project`, `patch_project`, `catalog_save_thread` (including atomic import staging with an incarnation receipt), `reconcile_worktree_links`, `session_import_pending`, `settle_session_import`, `cross_host_grants`, `experiment_snapshot`, `experiment_intent` and `profile_snapshot` (older helpers refuse before mutation, unchanged schema); `PROJECT_ICON_CACHE_KEY` (`project-icon-cache:v1`)
  - Mirrored copies / consumers: `native/hostdb-writer/src/main.rs` (`--hello`, `--migrate`, `--compact`, `--batch`, `--serve`, `--export-session`, `--import-transfer`, `--chromium-import-stdio`), `writer/`, `reader/` and `migrations/`; `scripts/prepare-hostdb-writer.mjs`, `src/shared/host/db/rustWriter.ts`, `src/main/browser/ChromiumImportService.ts`
  - Old artifacts: The additive `read_terminal_recovery` operation returns one snapshot with UTF-16LE history and its optional raw-byte ledger. The additive `read_terminal_baseline` operation returns an exited terminal’s retained UTF-16LE window, widths and generation boundaries. Unknown operations refuse recovery or return an unavailable watch. The `clear_thread_terminal_scrollback_v2` operation confirms the atomic deletion of the history and all offsets for that thread before accepting replacement output. The terminal append operation `append_thread_terminal_output_v2` returns a committed boolean. A missing thread has no receipt for releasing executor bytes. Older operations and null responses fail closed. Protocol 1 (`0.2.0`) handles all 6 write clusters, all 31 read routes, `--chromium-import-stdio` and `project-icon-cache:v1` hydration. Unknown/future `protocolVersion` or a mismatched registry digest refuses before effects.
- **Native credential store (`poracode-credstore`)**
  - Version constant: `native/credstore` `HELPER_NAME`/`HELPER_VERSION` (`0.1.0`) & `PROTOCOL_VERSION` (1); `src/shared/hostOwnership/rustCredStore.ts` `CREDSTORE_HELPER_NAME`/`CREDSTORE_HELPER_VERSION` (`0.1.0`), `CREDSTORE_PROTOCOL_VERSION` (1); `--hello` reports `backend` (`macos-keychain` / `windows-dpapi` / `linux-secret-service`)
  - Mirrored copies / consumers: `scripts/prepare-credstore.mjs`, staged `resources/credstore/<target>/poracode-credstore` + `manifest.json`, `credentialMigration.ts` / `nativeSecretKey.ts` OS-native custody
  - Old artifacts: Protocol 1 is the first credstore protocol (`0.1.0`, protocol `1`). Staging and the TypeScript client refuse a mismatched helper, protocol version or backend before any custody effect; a missing required helper fails closed rather than falling back silently. Unknown/future `protocolVersion` values refuse.
- **Native host daemon (`poracode-hostd`)**
  - Version constant: `native/hostd` `HELPER_VERSION` (`0.2.0`), `PROTOCOL_VERSION` (`1`), `FRAMED_IPC_PROTOCOL_VERSION` (`1`), `RELAY_PROTOCOL_VERSION` (`3`), `OWNER_JSON_FORMAT_VERSION` (`1`), `REMOTE_PROTOCOL_VERSION` (`17`), `managed_push` `FORMAT_VERSION` (`2`), `managed_upload` `MAX_PARALLEL_CHUNKS` (`4`), additive `--managed-stdio-v2` capability
  - Mirrored copies / consumers: Desktop (`--own-desktop-v2`, `--managed-stdio-v2`, `--shell-listeners-v1`, `--tls-probe-stdio`) and standalone (`--own-headless-v1`, `--serve`) startup require the staged daemon. The namespace owner record remains v1 with an additive `managedHostProtocol` field set to 1. `managed_upload.rs` handles parallel chunked upload v2 (`Arc<File>`, positional I/O, idempotent duplicates, `429 attachment_upload_busy`); `managed_routes.rs` enforces Origin/Host policies before consuming one-use `/ws` tickets.
  - Old artifacts: Older binaries lack the new commands and cannot start. The daemon requires a held namespace lease, matching generation and schema registry, and exclusive inner locks before migration. The database schema is 86. Existing roots upgrade in place. The standalone `--serve` HTTP command still refuses a held namespace lease.
- **Computer-use helper**
  - Version constant: `src/shared/contracts/computerUse.ts` `COMPUTER_USE_HELPER_PROTOCOL_VERSION` (4)
  - Mirrored copies / consumers: `native/computer-use-helper/src/protocol/version.rs` `PROTOCOL_VERSION` (4); `native/hostd/src/computer_use/types.rs` (4); `resources/plugins/computer-use/plugin.json`
  - Old artifacts: Keep all constants equal; bump the plugin semver when helper behavior changes.
- **Chrome native host**
  - Version constant: `src/shared/host/browser/external/chromeNativeHost.ts` `CHROME_NATIVE_HOST_ARTIFACT_VERSION` (1); `native/chrome-native-host` `ARTIFACT_VERSION` (1), `PROTOCOL_VERSION` (1)
  - Mirrored copies / consumers: Installed native-host manifest
  - Old artifacts: Bump when the installed artifact changes.
- **Provider hook plugins**
  - Version constant: `src/supervisor/agents/*/plugin/plugin.json` `version`
  - Mirrored copies / consumers: `native/poracode-hook` and the packaged `hook-spec.json`, attached per terminal launch (`native/hostd/src/native_supervisor/sessions/hook_launch.rs`); the host installs no plugins
  - Old artifacts: Bump the semver whenever installed files or behavior change.
- **Bundled app plugins**
  - Version constant: `resources/plugins/*/plugin.json` `version`
  - Mirrored copies / consumers: Connected MCP clients cache tool catalogs and skills
  - Old artifacts: Follow the [bundled plugin versions](#bundled-plugin-versions) rule. Keep old-host guidance until clients refresh.
- **Patched dependencies**
  - Version constant: `patches/*.patch`
  - Mirrored copies / consumers: Every bundle that inlines the dependency
  - Old artifacts: Requalify patches on upgrade; check capability markers before relying on patched behavior.
- **Windows server launcher**
  - Version constant: `src/shared/contracts/serverServiceLauncher.ts` `SERVICE_LAUNCHER_VERSION`, `SERVICE_LAUNCHER_PROTOCOL_VERSION` (1), `SERVICE_LAUNCHER_MANIFEST_VERSION` (1)
  - Mirrored copies / consumers: `native/server-service-launcher/main.rs` `HELPER_VERSION` (`1.0.0`) and `--run-v1`; builder, tarball staging and local service artifact reader
  - Old artifacts: Future versions, changed hashes and native-target substitutions refuse without repair. Service registration-v1 remains unchanged; registration-v2 pins the Windows launcher at a stable prefix-relative path.
- **Windows PTY job owner**
  - Version constant: `src/shared/contracts/ptyJobOwner.ts` `PTY_JOB_OWNER_VERSION`, `PTY_JOB_OWNER_PROTOCOL_VERSION` (1), `PTY_JOB_OWNER_MANIFEST_VERSION` (1)
  - Mirrored copies / consumers: `native/pty-job-owner/main.rs` `--pty-job-v1`; builder, artifact reader, `src/main/windowsNativeJobObject.ts`
  - Old artifacts: Closed v1; future, changed or foreign artifacts refuse. Cancellation requires kernel retirement and process/pipe joins.
- **Windows PTY broker**
  - Version constant: `src/shared/contracts/ptyBroker.ts` `PTY_BROKER_PROTOCOL_VERSION` (1)
  - Mirrored copies / consumers: None
  - Old artifacts: History: the broker went with the Node supervisor; Windows terminals now run through `execd`.
- **Locked Computer Use plug-in**
  - Version constant: `native/locked-computer-use/Info.plist` `CFBundleShortVersionString` (1.0.0)
  - Mirrored copies / consumers: Installed `/Library/Security/SecurityAgentPlugins/PoracodeLockedUse.bundle`; `state.json` `pluginVersion`; installer `status` JSON
  - Old artifacts: Installed by the root installer and not replaced by app updates. Bump on any plug-in change so the host can offer a reinstall; reinstall over the installed rule keeps `original.plist`. The compiled-in helper team ID and identifier pin must match the shipped helper signature.
- **Native WSL forge HTTP helper (`poracode-forge-http`)**
  - Version constant: `native/crates/poracode-forge-http` (workspace `helperVersion` `0.1.0`, `--forge-http-stdio` on Linux WSL, `MAX_REQUEST_BYTES` 8 MiB, `MAX_RESPONSE_BYTES` 50 MiB, `MAX_HEADER_BYTES` 64 KiB, `MAX_REPLY_BYTES` 68 MiB)
  - Mirrored copies / consumers: `scripts/prepare-forge-http.mjs`, `resources/wsl-helpers/forge-http/linux-{x64,arm64}/poracode-forge-http` + `manifest.json`, and `native/hostd` (shared TLS/HTTP crate)
  - Old artifacts: Bounded no-redirect HTTPS transport: never follows redirects so credentials cannot leak to another host. Staging validates ELF target architectures (`linux-x64`, `linux-arm64`) and embeds the workspace version; Windows desktop builds stage both arches and missing/invalid Linux binaries fail WSL forge HTTP requests closed.
- **Native usage scanner (`poracode-usage-scanner`)**
  - Version constant: `native/usage-scanner/src/lib.rs` `SCANNER_PROTOCOL_VERSION` (2), `native/usage-scanner/src/cache.rs` `CACHE_VERSION` (3), crate `0.1.0`
  - Mirrored copies / consumers: `scripts/prepare-usage-scanner.mjs`, `resources/wsl-helpers/usage-scanner/<target>/poracode-usage-scanner` + `manifest.json`, `native/hostd/src/native_supervisor/usage/claude_cost.rs`
  - Old artifacts: Staging checks `--hello` (`protocolVersion` 2, matching crate `helperVersion`); the host runs `--scan` with no JS fallback.
- **Native relay (`poracode-relay`)**
  - Version constant: `native/relay-server/src/protocol.rs` `PROTOCOL_VERSION` (`3`), `src/shared/remote/relayProtocol.ts` `PORACODE_RELAY_PROTOCOL_VERSION` (`3`), crate `0.1.0`
  - Mirrored copies / consumers: `scripts/prepare-relay.mjs`, `resources/relay/<target>/poracode-relay`
  - Old artifacts: `PORACODE_RELAY_USE_NODE` and `relay.cjs` are deleted; relay startup requires `poracode-relay --serve` and refuses mismatched versions.
- **CLI (`poracode-cli`)**
  - Version constant: `blood-helpers/poracode-cli/usage.blood` `PROTOCOL_VERSION` (1) and `HELPER_VERSION` (0.1.0); `backup.blood` writes manifest version 1; `status.blood` reads owner format 1
  - Mirrored copies / consumers: `scripts/prepare-cli.mjs`, `resources/cli/<target>/poracode-cli`, `packages/poracode-cli`; `native/poracode-cli/src/hello.rs`, the Rust reference that is not packaged. It reads and writes the same upgrade journal, install lock, service records and settings as earlier Rust releases, so a change of one of those formats needs a plan for both directions of an upgrade.
  - Old artifacts: Staging checks `--hello` (`protocolVersion` 1, workspace version). Unknown backup/owner manifest versions refuse before effects. A Rust release updates to a Blood one with its own updater. `serve` passes `--build-version` alone, because earlier releases recognize a directly started owner by its other build fields. A service that the server CLI in Node registered (`service-registration.json`) is not taken over; `doctor` says how to remove it.

### Test and QA formats

Desktop local control delegation uses the private optional initialize grant
`DESKTOP_HOST_CONTROL_VERSION = 1` in `src/shared/desktopHostControl.ts`.
Its closed schema and exact version/generation acknowledgement gate main and
backend together; unsupported or foreign acknowledgements refuse before
supervisor startup. Future grants refuse before key/database/service effects.
Older initialize payloads without the grant retain their previous behavior.
This additive opt-in does not change the hop envelope, existing local-admin
unions, host-control/discovery versions, capabilities, or public remote routes.

The local `logs --json` diagnostic stream uses `formatVersion` 1
in `blood-helpers/poracode-cli/logs.blood`: NDJSON `{formatVersion, view:"local-log", kind,
text}`. It does not alter log-file storage, local host administration, or any
public transport. Completion query v1 retains its existing shape; the new
static command/flag candidates are valid for existing consumers.

- **Blood visual parity budgets and text evidence**
  - `blood/tests/visual-budget.mjs` reads `blood/parity/visual-budget.json` v1 and v2. V1 limits remain unchanged and new typography and per-control color ceilings start at zero. Explicit successful updates persist v2.
  - Desktop and browser captures write disposable `.layout.json` arrays. Paired scenes require normalized run metadata. Stored kit pairs with only CSS shorthand or no layouts retain their original checks until recaptured. Budgeted and live kit captures require both layouts.

- **Interactive debug session**
  - Version constant: `.agents/skills/interactive-testing/scripts/poracode-debug-session.mjs` `DEBUG_SESSION_SCHEMA_VERSION` (2)
  - Mirrored copies / consumers: —
  - Old artifacts: Bump on field or lifecycle changes.
- **Native smoke controls**
  - Version constant: `src/main/testing/smokeNativeControls.ts` `SMOKE_NATIVE_VERSION` (2)
  - Mirrored copies / consumers: Preload and Quick Composer smoke driver
  - Old artifacts: Older drivers are rejected.
- **Measurement samplers**
  - Version constant: `tests/native-e2e/helpers/` `processMemorySampler.ts`, `hostLoadSampler.ts`, `processCpuSampler.ts` (`samplerVersion`)
  - Mirrored copies / consumers: Evidence comparisons
  - Old artifacts: Compare evidence only within the same version.

Passive provider inventory uses closed local admin v17 (HOST_ADMIN_V17_VERSION in src/shared/hostAdminProtocol.ts), with JSON formatVersion1 in `native/hostd/src/host_admin/`. Prior admin1–16 requests/results remain unchanged, including v1 discovery; old/future versions refuse without fallback. The owner reads the saved-status cache (see Agent-status cache). Cached observations never authorize account operations; explicit refresh retains the existing supervisor path and refuses a known future cache before discovery. No outer operation/capability, public remote, supervisor IPC, DB/settings or credential-store change.

### Retired Phase 5 storage shadow and writer probe (history)

The shadow projection and writer probe were deleted in Phase 5 (`#1687`,
`#1689`). Schema 84 and the registry digest are now enforced by the Rust writer
and host.
