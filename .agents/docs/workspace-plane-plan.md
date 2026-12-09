# Workspace plane implementation plan: shared path containment

This is the implementation plan for the first slice of rust-migration phase 2
("Workspace and WSL"). It is subordinate to
[rust-migration.md](rust-migration.md), whose "Shared path containment"
section is the binding contract, and it follows the compatibility audit
inventory taken against this tree (consumers, operations, and contradictions
are cited throughout). The WSL half of phase 2 is a separate later slice by
deliberate goal ordering; nothing here weakens the existing WSL bridge.

## Scope

In scope for this slice:

- the shared, audited, handle-relative containment boundary as one crate in
  the `native/` Cargo workspace, extending `crates/poracode-paths` beyond its
  current lexical-only stub;
- Windows and Linux backends with equivalent semantics, plus explicit refusal
  on any target that cannot establish the guarantee;
- the race-resistance fixture matrix the contract demands: rename races,
  link swaps, case and separator aliases, final-component creation;
- migration of the first consumer: git-helper's workspace tree listing and
  search (`tree.rs`, `search.rs`, and the watch root establishment in
  `watch.rs`), replacing the forbidden canonicalize-plus-prefix pattern with
  the real boundary, with the existing TypeScript parity tests proving no
  behavior regression;
- an explicit authorized link policy for traversal operations, since the
  product follows contained symlinked directories today (pnpm-style
  monorepos depend on it).

Out of scope for this slice:

- WSL distro-local containment (separate plane slice);
- mutations: editor writes, creates, renames, deletes, worktree operations
  (they need the same boundary but are a follow-on slice because mutation
  race semantics deserve their own review);
- moving any TypeScript caller onto the boundary (the contract's end state is
  that TS callers use this boundary rather than second validators; that
  migration follows once the Rust consumers prove it);
- plugin-boundary policy (`plugins/pathContainment.ts`), which is a
  realpath-following policy of a different kind and needs its own
  authorized-link decision;
- any POSIX host other than Linux (macOS qualification follows the Linux
  implementation but is not gated here).

## Binding decisions

### 1. Hand-rolled OS primitives, not cap-std

The two candidate foundations were evaluated:

- `cap-std` (bytecodealliance) is the established capability-security crate
  and its Windows backend already implements the required mechanism
  (`NtCreateFile` with `RootDirectory` handles, post-open reparse detection,
  device-stem rejection, `FILE_SHARE_DELETE` exclusion on directory handles).
  Its default semantics, however, are resolve-symlinks-within-the-root —
  the opposite default from the contract's reject-by-default rule — and its
  dependency tree (`cap-primitives`, `io-lifetimes`/`io-extras`/`rustix`
  lattice) is heavy for a boundary whose entire value is being small enough
  to audit line by line.
- Hand-rolling is small and proven: Rust's own standard library uses
  `NtCreateFile` for race-safe directory removal, and the shape is
  demonstrated compactly in open prior art (a `no_reparse_dir`-style
  wrapper: `NtCreateFile` declared directly against `ntdll`, handle-relative
  component walk, reparse rejection). On Linux, `rustix` — already in the
  workspace dependency tree — provides `openat2` with `RESOLVE_BENEATH` /
  no-magic-link resolution, exactly what the contract names.

Decision: hand-roll both backends inside `poracode-paths`. Windows declares
the few needed NT types and `NtCreateFile` against `ntdll` directly (no new
crate dependency); Linux uses the existing `rustix` dependency. Every
backend operation must fail closed: if the guarantee cannot be established
(e.g. a filesystem that cannot enforce resolution flags), the operation is
refused, never degraded to canonicalize-plus-prefix.

### 2. The boundary is component-wise handle-relative resolution

Both backends implement the same semantic core:

- **Root acquisition.** A `ContainedRoot` is a directory handle opened once
  per operation scope after the caller proves authority for that root. On
  Windows the handle is opened without `FILE_SHARE_DELETE`, so the root
  cannot be renamed or deleted out from under operations that hold it; the
  same exclusion applies to every intermediate directory handle during the
  walk. Root handles are short-lived per operation batch, never cached
  across authorization decisions.
- **Lexical pre-validation.** Only relative paths whose components are all
  normal (no `.`/`..`, no prefixes, no separators or colons inside a
  component, no trailing whitespace or device stems — `CON`, `PRN`, `AUX`,
  `NUL`, `COM0-9`, `LPT0-9` and superscript variants — on Windows) enter the
  walk. Absolute paths, drive/verbatim prefixes, alternate data stream
  syntax (`:` inside any component), and empty paths are refused before any
  filesystem access.
- **The walk.** Each component is opened relative to the current directory
  handle — never by reconstructed string path. Windows: `NtCreateFile` with
  `OBJECT_ATTRIBUTES.RootDirectory`, `FILE_OPEN_REPARSE_POINT` absent and
  post-open verification, so encountering a reparse point either fails the
  open or is detected before use. Linux: `openat2` with `RESOLVE_BENEATH |
  RESOLVE_NO_MAGICLINKS` where available, component-wise with
  `openat`/`O_NOFOLLOW` fallback only where `openat2` is unavailable and the
  fallback still proves the same guarantee, else refusal.
- **Reparse rejection by default, including the final component.** Symlinks,
  junctions, and other reparse points encountered at any component —
  including the last — refuse the operation under the default policy.
- **No reuse of a validated pathname.** Operations act on the handle chain
  itself: a read opens the final file handle through the walk and reads that
  handle; a directory listing enumerates the final directory handle. There
  is no point at which a validated string path is reopened by name.

### 3. The authorized link policy is bounded re-entrant resolution

Traversal operations (tree listing, search) must preserve current product
behavior: a symlinked directory inside the root whose target is also inside
the root is followed; anything escaping is not. The contract permits this
only with an equivalent proof of containment. The proof mechanism:

- link resolution is performed by reading the link through the handle chain
  and re-entering the contained walk from the root with the link target
  appended to the remaining components, exactly the `openat2`-manual
  resolution model;
- resolution depth is bounded (63 on Windows, 40 on Linux, matching OS
  reparse limits) and crossing the root boundary at any step refuses the
  resolution for traversal purposes (the entry is still listed as a
  non-traversable link, matching today's "not contained, not followed"
  behavior);
- the depth counter and component budget are part of the crate's public
  contract so fuzz fixtures can pin them.

Operations that open files or mutate (reads, writes, metadata) never follow
links: they use the reject-by-default policy even in the final component,
which is strictly safer than today's behavior without regressing a real
workflow (nothing in the product intentionally edits through symlinks; the
editor mutation paths already reject links per-segment in TypeScript).

### 4. First consumer: git-helper tree, search, and watch-root

`git-helper` is the correct first consumer because it already runs in Rust
behind a versioned protocol with TypeScript parity tests
(`PORACODE_GIT_HELPER_BIN` in CI), and it is the offender the contract
motivates: `tree.rs` canonicalizes and prefix-checks, `watch.rs` canonicalizes
watch roots, `search.rs` walks the tree the same way. Migration shape:

- `listTree`/`searchTree`/`searchFiles` resolve the request's relative path
  through the containment boundary from the project root handle and operate
  on handles end to end;
- the watch root is established through the boundary once at subscription
  time (the watch itself is event-driven, not path-resolution, so no
  continuous containment cost);
- symlinked-directory traversal uses the authorized link policy, preserving
  today's contained-follow behavior exactly — the TS parity suites
  (`tests` exercising listTree/search through the client) must pass
  unchanged, plus new fixtures pin the race and refusal cases;
- behavior for escaping links stays as today: the entry is listed but never
  traversed.

### 5. Windows first-class, Linux same-slice, macOS explicitly later

Development and qualification start on Windows x64 (the proven execd plane).
The Linux `openat2` backend lands in the same slice because the crate is
useless as a shared boundary if it is Windows-only, and musl static targets
already exist in CI. macOS has no `openat2` equivalent with the same flags;
its backend (component-wise `openat` with `O_NOFOLLOW` plus per-component
verification) is designed in the crate's structure but may ship as
explicit-unsupported until qualified — the contract permits refusal, never
silent degradation.

## Test and fixture matrix

Rust integration tests (fixtures built in temp dirs at runtime, never in the
repo tree):

1. **Rename race**: a directory swapped with a sibling mid-walk never
   resolves outside the root (harness: controlled rename loop racing
   repeated contained opens; assert every successful open lands inside).
2. **Link swap**: a component replaced by a symlink mid-walk refuses;
   pre-existing symlinks at each depth refuse under the default policy.
3. **Case and separator aliases**: `A\\B`, `a/b`, mixed-case device stems,
   trailing dots/spaces (Windows), and `\\?\`-prefixed inputs refuse or
   normalize exactly as specified; NTFS case-insensitivity is honored
   without weakening component rules.
4. **Final-component creation**: creating `new.txt` in a directory whose
   parent chain is clean cannot be redirected by a same-name link appearing
   mid-operation.
5. **Containment identity**: hard links, junctions, `..` variants, verbatim
   paths, ADS syntax (`file:stream`, `dir\file:stream`), UNC input — all
   refused before filesystem access.
6. **Link policy**: contained symlinked directories are traversed exactly
   like today; escaping links are listed but not traversed; depth bombs
   refuse at the bound.
7. **Parity**: the existing git-helper TypeScript parity tests run against
   the migrated binary unchanged (CI already wires this).

## Versioning and compatibility

- `poracode-paths` is an internal crate with no independent deployment;
  its behavioral contract is pinned through the consumers' versioned
  protocols. The git-helper protocol shape does not change — this is a
  security-semantics repair invisible at the wire level except that
  previously raceable escapes now refuse honestly. Document the helper
  behavior change in its README and the crate in versioning.md's helper
  inventory if the inventory requires it.
- Known stale doc debt found by the audit (fix in passing, do not expand
  scope): `native/execd/README.md` still describes protocol v2 with
  re-adoption disabled; R4/R5 reality is v4/v5-era behavior.

## Exit gate for this slice

- crate lands with both backends, the fixture matrix green on Windows and
  Linux CI lanes, clippy/deny/fmt clean per the workspace policy;
- git-helper consumes it for tree/search/watch-root with TS parity green;
- no TypeScript behavior change outside the honest-refusal cases;
- the plan's follow-on slices (mutations, TS-caller migration, WSL plane)
  are sequenced in this document's successor.
