# Phase 0: migrating Electron-sealed credential custody

## Decision and scope

While a working, properly signed Electron build is still available, migrate each
owned profile's existing 32-byte secret-storage key into OS-native custody. Keep
the key itself and the existing encrypted values unchanged. A future host or
Rust component can then retrieve the same key without Electron. No Rust UI client is current work; this migration is required independently of UI
timing. `credstore`, `credentialMigration`, and desktop auto-cutover landed in
#1593/#1594; remaining close-out items are existing headless installs and
native-only backup/import.

The host owner coordinates migration under its existing lease and data-custody
fence, before starting credential writers. Electron is a temporary unsealer, not
the authority for another host's files. A Rust custody library can supply the
platform adapters to Electron and the future standalone host; the existing
desktop and standalone compositions must both use the same host policy.
Renderer, web/PWA, iOS, Android, and other remote clients continue to ask their
selected host for actions and never receive the host key. Different host roots
have independent migration records and keys.

## Current inventory

- [`ownedSecretKey.ts`](../../src/backend/ownership/ownedSecretKey.ts) generates
  a random 32-byte key. In `os-sealed` mode it persists the Electron
  `safeStorage` result as base64 in `secret-key.safe` under the owned data
  root. [`nativeCredentialCodec.ts`](../../src/main/backend/nativeCredentialCodec.ts)
  validates the key and generation, and only seals or unseals bytes; the owner
  performs file I/O. [`hostCredentialState.ts`](../../src/backend/ownership/hostCredentialState.ts)
  stores versioned mode, root identity, and a SHA-256 fingerprint of the key in
  `host-credentials.json`. A recorded missing, malformed, mismatched, or
  wrong-mode key is refused instead of being replaced by this owner path.
  That state file is not guaranteed to exist for a desktop-created root: the
  shell has its own initialization path, and a fresh-key promotion may omit
  the state file. A session-only promotion can also record a different mode.
- The desktop shell currently also initializes through
  [`secretStorageKey.ts`](../../src/main/secretStorageKey.ts) and
  [`desktopAppShell.ts`](../../src/main/desktopAppShell.ts), passing the key to
  the backend/supervisor. That shell reader creates `secret-key.safe` when it is
  absent; it does not itself enforce the owned credential-state fingerprint.
  When the OS store is reported unavailable, it also returns a session-only
  key even if a legacy file exists. Some desktop-local credential writers, such
  as [`BrowserCredentialStore`](../../src/main/browser/BrowserCredentialStore.ts),
  write using the configured key directly. Do not assume an older desktop
  release enforces the newer owner's durable-write guard on every surface.
  Startup admission occurs first in
  [`desktopAppAdmission.ts`](../../src/main/desktopAppAdmission.ts). This
  distinction is critical for downgrade safety.
- The standalone owner has separate `headless-file`,
  `headless-environment`, and `session-only` modes. The first uses the
  owner-private `secret-key.headless` file, the second takes
  `PORACODE_SECRET_STORAGE_KEY`, and the third has no durable key and refuses
  new persistent secret ciphertext. These are existing, different custody
  policies; this proposal does not silently convert them. See
  [`ownedSecretKey.ts`](../../src/backend/ownership/ownedSecretKey.ts) and
  [`hostCredentialState.ts`](../../src/backend/ownership/hostCredentialState.ts).
- [`secretStorage.ts`](../../src/shared/secretStorage.ts) uses that key
  directly for AES-256-GCM values with a random IV and authentication tag;
  [`secretFormat.ts`](../../src/shared/secretFormat.ts) identifies their
  `lc-safe:v1:` encoding. They include sensitive settings/profile environment
  values in `settings.json`, MCP client information and tokens in
  `mcp-oauth.json`, captured usage secrets in `cache/provider-secrets.json`,
  and browser passwords in the `browser-credentials-v1` SQLite state entry.
  See [`sharedSettingsFile.ts`](../../src/host/sharedSettingsFile.ts),
  [`McpOAuthService.ts`](../../src/supervisor/mcp/McpOAuthService.ts),
  [`usageSecretStore.ts`](../../src/shared/usageSecretStore.ts), and
  [`BrowserCredentialStore.ts`](../../src/main/browser/BrowserCredentialStore.ts).
  Inventory by store and version, never by printing values. Other providers may
  own credentials outside these stores; do not assume they use this key.
- Desktop and standalone map a canonical profile namespace to the same
  `.host-v1` sibling, while Electron's client state is separate. Old plain-root
  desktop state can first be promoted, with its source preserved; staged imports
  have their own activation path. See
  [`hostRootPaths.ts`](../../src/backend/ownership/hostRootPaths.ts) and
  [`promoteDesktopRoot.ts`](../../src/backend/ownership/promoteDesktopRoot.ts).
  Chromium's own browser session/cookie database and its OS keys are separate
  from the shared-key stores above and are not migrated by rewrapping this key.
- Existing staged adoption in
  [`nativeSecretKey.ts`](../../src/backend/ownership/nativeSecretKey.ts) is a
  short-lived, authenticated, one-shot desktop unseal protocol; the staged
  activation currently adopts the key as a **headless file** and archives the
  safe blob. Its lease, nonce, peer-proof, timeout, and resume tests are useful
  precedents, but that path is not native keyring custody. See
  [`activationHostRoot.ts`](../../src/backend/ownership/activationHostRoot.ts).

## Threat model and non-goals

Protect a stopped user's disk, backups, and credential files from disclosure
without the appropriate OS user/keychain access. Keep recovery possible after a
crash, failed OS call, version mismatch, or normal upgrade/downgrade. Bind every
operation to the owned root and live owner generation; reject stale callbacks,
copied metadata, duplicate target entries, and unexpected versions before
effects. Paths, labels, diagnostics, and manifests contain no plaintext key or
credential. Minimize the lifetime and number of in-memory key copies; zero
native mutable buffers where possible and do not claim JavaScript strings or OS
buffers can be reliably erased.

This does not defend against an administrator, a compromised running owner, a
malicious process with equivalent OS-user/keychain access, memory dumps, or a
compromised OS/keyring. Same-user isolation varies by platform. It does not
rotate the AES key, re-encrypt user records, migrate provider-owned stores or
Chromium cookies, transfer credentials to another user/machine, or change
existing headless custody without a separate explicit migration. An unavailable
original Electron identity/keychain cannot be reconstructed by this design.

## Target adapters

Each adapter must be callable by the temporary Electron migration process and
by a separately launched, signed/packaged native host without Electron. Qualify
the actual native executable's access before declaring migration complete; an
in-process Electron read alone does not prove that future identity has access.
Native libraries should expose bounded, versioned operations and generic error
codes. If a separate helper is necessary, use a private inherited pipe, peer and
owner-generation binding, deadlines, and no secret-bearing arguments,
environment variables, files, or logs. Do not extend remote client APIs to
move the key.

| Platform | Recommended native custody                                                                                                                                                                                                                                                                                    | Availability and identity constraints                                                                                                                                                                                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows  | Protect the key with per-user DPAPI (`CryptProtectData` / `CryptUnprotectData`), store only its sealed blob in an owner-restricted native record, and use the same documented parameters from Rust. Bind optional entropy to the opaque record ID if used; it is not a secret. Do not use machine-wide scope. | Normally requires the same Windows account and machine; a service running as another account is a different custody domain. Fail if DPAPI or the user profile is unavailable. [Microsoft DPAPI documentation](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) describes the scope and exceptions.                                          |
| macOS    | Store the key as a generic-password item in the user's login Keychain, under an application service and opaque record ID. Use a stable, restricted access policy that the shipped, signed native host can actually satisfy; verify upgrades and team/bundle/signing identity.                                 | Permit the normal Keychain authorization/unlock flow in an interactive session; noninteractive callers return a typed locked/interaction-required result. Never broaden access to all applications merely to make the probe pass. [Apple Keychain Services](https://developer.apple.com/documentation/security/keychain-services) provides the underlying API.                  |
| Linux    | Store the key in an available Secret Service/keyring collection, using an application attribute and opaque record ID; look up by attributes, not a transient D-Bus object path. Qualify that the selected service provides the intended at-rest protection.                                                   | A user session bus and usable, unlocked collection may be absent, especially on SSH, containers, WSL, and servers. Handle unlock prompts and denial; support a KDE-specific adapter later only after separate qualification. [Secret Service collections and items](https://specifications.freedesktop.org/secret-service/latest/ch03.html) describes lookup and lock behavior. |

An unavailable target does not trigger a plaintext key file, machine-wide
DPAPI, an unprotected keyring, Electron's Linux `basic_text`, or a new key.
The existing [`safeStorageHealth.ts`](../../src/main/safeStorageHealth.ts)
already rejects `basic_text` for persistent Electron storage. Preserve the
legacy state and report that migration is pending. A genuinely new profile may
use the existing explicitly disclosed session-only behavior, with persistent
secret writes disabled; an existing profile must never replace unreadable
credentials with an ephemeral key. Existing headless-file/environment modes
remain available only as their current explicit policies, not as migration
fallbacks.

## Versioned records and ownership

Add a bounded, owner-private `credential-migration.json` sidecar in the owned
root, with a closed `formatVersion` and strict parsing. Its proposed v1 fields
are: operation ID, profile namespace and canonical root binding, phase,
monotonic revision, opaque random native record ID, platform/backend and native
record-format version, source sealed-file digest, and the minimum timestamps
needed for recovery. The ID is random per owned profile and is not a username,
path, or credential. Do not add a second key fingerprint to this sidecar; the
existing credential-state fingerprint is the comparison anchor. Unknown
versions, invalid paths, symlinks, hard links, duplicate records, changed source
digest, and foreign identities refuse without overwrite. A preflight for a
root lacking trusted v1 state uses the journaled baseline procedure below before
the existing fingerprint can be its comparison anchor.

On Windows the v1 native record is a bounded, versioned DPAPI-sealed blob in an
owner-private file whose name does **not** start `secret-key.`; on macOS/Linux
the record ID identifies exactly one OS item whose protected value is the key.
The sidecar stores an identifier, not key bytes. Validate native response sizes
and exact key length. Scope OS labels to the application and opaque ID. Treat
all metadata as untrusted; verify the recovered key against the existing
credential-state fingerprint and the source key, not just item existence.

During coexistence leave `host-credentials.json` at its existing v1
`os-sealed` mode and retain `secret-key.safe` unchanged. Old
[`ownedSecretKey.ts`](../../src/backend/ownership/ownedSecretKey.ts),
[`stageHostImport.ts`](../../src/backend/ownership/stageHostImport.ts), and
[`serverBackup.ts`](../../src/server/serverBackup.ts) scan `secret-key.*` and
reject or misclassify additional filenames. A sidecar avoids that particular
collision, but old backup/import code does not understand native custody and
must not be treated as a native backup protocol. Update and version the native
record, journal, import/activation/backup receipts, and any changed bridge
protocol together when implemented; apply the pre-upgrade fixture rules in
[`versioning.md`](versioning.md). Keep `lc-safe:v1:` and its ciphertext bytes
unchanged.

A new standalone owner must explicitly support reading this v1 `os-sealed`
state through a verified native sidecar; merely calling the current
`headless` initialization would refuse the mode change. An unmodified old
standalone owner likewise cannot own this profile as headless just because the
sidecar exists. It may attach as a compatible client to the active new owner;
its separately owned headless profiles retain their existing policy.

## Electron-assisted transition

1. Complete any existing desktop promotion or explicit staged activation first;
   migrate only an admitted, verified `os-sealed` owned root, establishing a
   baseline first when necessary as described below. Hold its lease and fence,
   quiesce all credential writers, and recheck the owner generation before and
   after each awaited native call. A fresh lease resumes a prior operation
   using its operation ID and verified root, never by trusting the old generation.
2. Read the bounded legacy blob and v1 credential state. In the original
   Electron app identity, unseal via the existing byte-only codec, validate the
   32-byte key and compare its fingerprint with the state. Preserve the legacy
   blob and state on any failure. Never infer provenance merely from the
   existence of a database or mint a substitute key.
3. Durably record the target ID and intent before any OS write. Create the
   native record with that exact key, using create-if-absent semantics; an
   already present item is accepted only after readback and equality checks.
   A collision or different value is a refusal, not an overwrite. Reopen it
   through the actual separately launched native-host identity, compare the
   two keys in memory and against the stored fingerprint, then publish the
   verified dual-custody phase only after satisfying the old-owner admission
   gate below. Never write plaintext to a staging file.
4. Restart or initialize both desktop and standalone through the native
   adapter under the same owner policy. The legacy wrapper remains a recovery
   copy. Verify a representative synthetic encrypted value end to end and
   leave all existing credential ciphertext untouched. Keep runtime key
   handoff restricted to existing trusted processes; remove or replace the
   existing supervisor environment handoff only in a separately qualified
   implementation change.

The current adoption service has its own one-shot protocol and is not a
general-purpose native key API. Prefer Electron plus an in-process native
binding for the initial transfer. If an owner-to-Electron cooperation path is
needed, design a new versioned, purpose-scoped protocol with the existing
adoption service's authentication, live-generation checks, one-shot admission,
bounded input, and sanitized failures; never accept arbitrary remote unseal
requests or pass a filesystem path as authority.

For an already-owned desktop root with no credential state, or with
`session-only` state and an existing safe blob, first add a new explicit,
journaled **baseline activation**; existing staged-import activation alone
does not cover this case. Under the lease and fence, require a healthy original
Electron identity, unseal the existing blob, and scan the complete set of
known credential-bearing stores and versions read-only. Authenticate every
discovered `lc-safe:v1:` value with that key in memory without logging values;
strictly reject malformed stores, unknown formats, authentication failures,
missing files that contradict metadata, and changing inventory. The inventory
must be updated whenever a new encrypted store is added. If there are no sealed
values, that is not proof of key provenance: require explicit operator
activation after the complete empty scan. Durably journal the source and
inventory digests and baseline intent, then write v1 `os-sealed` credential
state with the existing key fingerprint. Recheck the same evidence on resume;
any contradiction refuses without touching existing data or target custody.
Only then enter `prepared`. Never silently replace a failed session key or
discard ciphertext that did not authenticate.

## Journal, crash recovery, and dual operation

Only the live owner changes the journal or custody. Use create-exclusive
temporary files, owner-only permissions/ACLs, atomic replacement, and an
explicitly durable flush of file and parent directory where supported, with an
equivalent documented Windows protocol. A failed durability operation does not
advance a phase. The existing
[`writeFileAtomic`](../../src/shared/atomicFile.ts) guarantees atomic
visibility but explicitly does **not** guarantee power-loss durability; it is
not sufficient by itself. OS keyring calls and filesystem publication are not
one transaction, so each phase describes evidence, not an assumed atomic pair:

| Phase               | Durable evidence and resume rule                                                                                                                                                                                                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Legacy / no journal | Original safe blob and any recorded v1 state remain authoritative. Missing or session-only state needs baseline activation; do not create a replacement if recorded custody is missing.                                                                                                                                                                     |
| `baseline-prepared` | When v1 state is absent or records session-only, source and complete inventory are frozen after explicit baseline admission. Resume only if source/inventory still match and the existing key authenticates all discovered ciphertext; then finish the v1 state write. Empty inventory requires the recorded operator decision.                             |
| `prepared`          | Intent, ID, root, and source digest are durable. If the target is absent, retry creation with the same ID; if it exists, read and compare it. If legacy access is denied, stop and retain it.                                                                                                                                                               |
| `dual-ready`        | Target was independently reopened and matched to the legacy key and state fingerprint, and the old-owner admission gate is satisfied. Both wrappers remain. Each new owner validates the native key and source digest before writes. An unexpected source change requires Electron-assisted comparison, not an assumption that a re-seal kept the same key. |
| `cutover-prepared`  | Optional native-only transition has a verified durable legacy archive and records the intended admission fence. Until the fence is durable, keep the old root files and continue dual operation.                                                                                                                                                            |
| `native-only`       | The old-owner admission fence is durable, native custody is reverified, and the active legacy file may be retired. Resume any unfinished archive/metadata steps idempotently; keep the archive for rollback.                                                                                                                                                |

If the native write lands but the phase update does not, the deterministic ID
finds that entry on retry. If metadata lands but an OS write did not, retry from
the preserved legacy key. A missing, locked, foreign, duplicated, or mismatching
target, changed source, malformed journal, lost lease, or ambiguous partial
write stops automatic progress without deleting either copy. Never infer that a
timeout means the OS write failed: inspect the named record on retry. A denied
or locked target after `dual-ready` is a typed unavailable result, not a silent
bypass of the keychain; a user may explicitly choose the verified rollback
procedure while the legacy copy is available.

Dual read means new owners prefer the verified native record and retain an
explicitly invoked legacy recovery path; qualified Electron owners read their
unchanged safe blob. Dual write means both custody wrappers contain the **same
key**, initially and for any future separately designed rotation; it does not
mean writing every credential twice. During this design's transition there is
no key rotation: admitted owners write the same existing `lc-safe:v1:` records
once. The exclusive lease/fence serializes those owners, so newer secrets and
deletions remain visible on either version. Recheck the sealed source digest
and fingerprint on every new-owner startup; if an older owner changed custody,
refuse until both copies can be compared. Renderer clients attach to the live
owner and do not become independent writers on reconnect.

Before publishing `dual-ready`, qualify every older owner release permitted to
run against this root: it must verify the legacy key and refuse durable secret
writes when that key is unavailable, across **all** of its writers. The current
desktop shell's session-only fallback means this cannot be assumed from the
presence of the safe blob or the owner lease. If any permitted release lacks
that guard, publish the tested old-reader admission fence described below
before enabling the native owner, and allow only a compatibility Electron
release that understands the fence and enforces the guard. The sidecar must
make an already-published fence recoverable even if a crash precedes the
`dual-ready` update. If the fence cannot be proved, leave migration pending;
do not promise safe alternating ownership.
Older clients may still attach to a compatible current host when their existing
wire versions negotiate successfully. They never access custody themselves.

## Rollback, old binaries, and cleanup

During `dual-ready`, a qualified Electron desktop can start with the unchanged
legacy files and same AES key; an older unqualified owner remains fenced.
Rollback drains the new owner, acquires the lease and fence, checks the legacy
blob/key and current fingerprint, preserves all current data, then records an
explicit return to legacy custody using the qualified Electron release. Do not
restore an old database snapshot: it would lose credential changes made since
the migration. A subsequent retry must revalidate the existing native item
rather than assuming it is current.

Do **not** remove `secret-key.safe` merely because native readback succeeded.
The old desktop shell's create-if-missing path can silently mint another key
before it checks owned state. Where the old-owner admission gate requires a
fence, and always before native-only cleanup, implement and test a durable
admission fence that every unqualified older desktop and standalone entry point
rejects **before** any key creation or data write. The candidate is a
deliberately newer, in-place `host-root.json` layout version: old
[`hostRootManifest.ts`](../../src/backend/ownership/hostRootManifest.ts)
readers reject unknown versions, and desktop promotion admission reads that
manifest before shell initialization. This is a proposal, not proof: test each
released entry point and any recovery/backup tool, including early startup and
direct CLI paths. If any bypasses the fence, do not advance to native-only;
enable or retain dual custody only if every bypassing release passes the
old-owner guard above. A newer `host-credentials.json` alone is not sufficient.

For native-only cutover, while holding the lease and fence: verify both copies;
write and durably verify an owner-private archive of the original safe blob;
durably publish `cutover-prepared`; publish the proven old-reader fence; reopen
and verify native custody again; then retire the active safe blob, publish the
new credential-state format and `native-only`, and clean owned temporary files.
The new reader must recover each intermediate combination, including a newer
root marker with old credential-state bytes, before starting writers. Archive
the sealed blob, never a plaintext key. Retain the archive through the downgrade
support period and by default until an explicit, separately authorized end to
legacy rollback. Delete neither an OS item nor its last usable wrapper as
routine cleanup. After archive deletion, downgrade to Electron is no longer
promised; native access continues only while its OS custody is available.

An explicit rollback from fenced native-only state uses the newer owner to
verify native custody and the archived blob with a compatible Electron identity,
restore and verify the legacy file, and restore the old credential state while
the old-reader fence is still closed. Reopen old-owner admission by publishing
the old-readable root marker **last**, and only if every newly admitted owner
release has passed the unavailable-key write-guard qualification above, or an
independently enforced restriction prevents unqualified binaries from opening
the root. Otherwise keep the fence and use the qualified Electron release. A
crash at any earlier step keeps old owners fenced and is resumable. If the
archive or original OS identity is unavailable, do not claim a downgrade is
safe or delete the native copy; report recovery requirements. A copied backup
is not an OS-keyring backup:
macOS/Linux keyring items are external to the file tree, and DPAPI blobs are
account/machine scoped. Backup and import must preserve this distinction,
validate source and destination bindings, and require explicit re-adoption under
the destination lease; a copied sidecar must never authorize the source's native
item for another profile. Test same-host restore and foreign-host refusal.

## Verification and release gates

The existing `secretKeyFingerprint` is SHA-256 over a high-entropy random key and
already appears in private credential/activation state. Reuse it only for local
equality validation; compare decoded digests in constant time and compare the
two unsealed keys in memory. Treat the stable digest and the source sealed-blob
digest as private correlation data: never print them, send them to telemetry,
include them in crash reports, or use hashes of user passwords/tokens as proof.
Expose only phase, backend type, a generic result, and actionable error class.
Never log key bytes, sealed blobs, secret-bearing exceptions, item attributes
containing user data, or adoption payloads.

Before implementation ships, add pre-upgrade fixtures and run at least this
matrix with synthetic secrets and real OS integration where noted:

| Area                     | Required cases                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing compatibility   | Prior Electron and standalone state; plain-root promotion; staged OS-sealed adoption; existing `headless-file`, injected, and session-only modes; already-owned desktop with missing/session-only state, populated or empty inventory, explicit baseline approval, interrupted baseline, mismatched ciphertext; empty root; wrong fingerprint, malformed/missing key, and future versions. Preserve bytes on every refusal.                  |
| Platforms                | Packaged Electron unseals and a separately signed/packaged native host reads on Windows DPAPI, macOS Keychain, and Linux Secret Service; app identity upgrade, separate OS users, keychain/session relock, absent session bus, unsupported store, and Linux `basic_text`. Include noninteractive service behavior.                                                                                                                           |
| Recovery                 | Kill or inject failures before and after every journal flush, OS write/readback, archive copy, manifest fence, credential-state write, and legacy-file retirement; simulate lost lease, late callback, duplicate item, partial file, disk-full, denied permissions, timeout with a completed OS write, and power-loss ordering. Resume repeatedly or refuse without key rotation or ciphertext loss.                                         |
| Coexistence and rollback | Qualified Electron and new native desktop/standalone owners in alternating order, with credential additions, updates, and deletions; verify unmodified standalone refusal, old-client attach, competing owners, reconnect, interrupted downgrade, and retained-archive restoration. Exercise every old owner's unavailable-key path and prove unqualified owners cannot write after the fence or create a fresh key after legacy retirement. |
| Fidelity and privacy     | Compare old/native keys and state fingerprint privately; round-trip synthetic settings, OAuth, usage, and browser records across both owner compositions without rewriting old ciphertext. Assert diagnostics, telemetry, crash handling, process arguments, temporary files, and journal never expose secrets or fingerprints.                                                                                                              |
| Backup and restoration   | Legacy and new-version backup/import/activation, interrupted migration backup, same-machine restore, stale snapshot, copied sidecar, wrong namespace, different user/machine, unavailable source keyring, and explicit re-adoption. Old tools must not report native custody as portable.                                                                                                                                                    |

The existing [`ownedSecretKey.test.ts`](../../src/backend/ownership/ownedSecretKey.test.ts),
[`nativeSecretKey.test.ts`](../../src/backend/ownership/nativeSecretKey.test.ts),
[`activationHostRoot.test.ts`](../../src/backend/ownership/activationHostRoot.test.ts),
and [`nativeCredentialCodec.test.ts`](../../src/main/backend/nativeCredentialCodec.test.ts)
cover current refusal, lease, adoption, and interrupted-activation behavior; they
are starting points, not proof that the proposed migration has been tested.
