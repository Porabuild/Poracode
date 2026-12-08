# WSL plane implementation plan: distro-local containment and execution custody

This is the implementation plan for the WSL half of rust-migration phase 2
("Workspace and WSL"), subordinate to [rust-migration.md](rust-migration.md)
and following [workspace-plane-plan.md](workspace-plane-plan.md) (the shared
containment crate that phase produced). The binding contract lines:

- "Apply the shared containment boundary and approved workspace scopes to
  supported operations, **including distro-local process identity and path
  handling**. Prove isolation, race resistance, reconnect, and equivalent
  behavior or explicit refusal on each target."
- "Each WSL distro or remote host resolves paths inside its own namespace;
  never treat a translated Windows path as proof of Linux containment."
- "WSL x64 and arm64 — select the Linux binary for the distro architecture
  and qualify each distro path separately from Windows."

## Inventory summary (evidence in tree)

**The bridge.** `src/supervisor/wsl/bridge/bridge.mjs` (~53kB) is a Node
service staged into `<home>/.poracode/` inside each distro and spawned
through `wsl.exe` with an in-distro Node. It serves HTTP+JSON with bearer
auth: `/v1/fs/*` (readdir, stat, find, read, write, write-new, mkdir, rm,
rename, move-no-replace, home), `/v1/git/*` (checkpoint-snapshot, exec,
batch), `/v1/process/exec|batch`, `/v1/watch/*`, `/v1/agent-event` hook
ingress, `/v1/gh/version`. Consumers include agent session fs operations
(`src/supervisor/agents/base/sessionFs.ts`, ACP `fs/read_text_file` /
`fs/write_text_file`) and project tree/editor paths for WSL projects.

**The containment holes the contract forbids, present today:**

- `resolveSafePath` — pure lexical prefix check; symlink-transparent,
  trivially raceable.
- `resolveContainedReadPath` — realpath+prefix on both root and candidate;
  the exact pattern the contract names as forbidden. Reads and
  write-to-existing follow contained symlinks through it.
- `rejectSymlinkPath` — per-component `lstat` walk for mutations; the
  check-then-act gap is admitted in the bridge's own "Phase 0" comment on
  the rename handler.

**Exact mutation semantics to preserve** (captured from the handlers):

- `write`: target must exist and be a file; `expectedMtimeMs` fence within
  ±1ms; truncate-write in place (not temp+rename); returns new mtime+size.
  Resolves through the read path — contained symlinks are followed today.
- `write-new`: exclusive create (`wx`); EEXIST → 409; symlink-rejected
  excluding the final component.
- `mkdir`: `recursive` option; symlink-rejected excluding final.
- `rm`: `recursive`+`force` options; refuses the root itself; symlinks
  rejected including the final component (a symlink itself cannot be
  removed through this endpoint today — pin this).
- `rename`: both endpoints contained, neither the root; symlinks rejected
  including final on both; POSIX rename replace semantics.
- `move-no-replace`: copy tree (`force:false, errorOnExist, preserveTimestamps,
  dereference:false, verbatimSymlinks:true`) then delete source; EEXIST → 409.
  Not an atomic rename — copy+delete by design.

**The execution gap.** `ptyFactory.ts:48-51` throws today: "Controlled WSL
terminal execution cannot yet confirm Linux-child retirement." `wsl.exe`
child retirement does not transitively retire Linux-side descendants; the
distro outlives the launcher. execd custody is Windows-only.

**Staging pipeline (template).** `wslDeploy.ts` + `staging/`: Windows-side
worker writes through `\\wsl.localhost\<distro>` UNC paths, content-addessed
freshness, temp+rename atomic landing, per-distro arch probe (`uname -m` →
x64|arm64 in `runtime/probe.ts`), bundled-version handshake (`boot:<version>`
line vs version constant read from the staged bundle). git-helper already
ships a Linux musl binary per-arch through this pipeline
(`resources/wsl-helpers/git-helper/<target>/`).

**Local qualification capability.** This machine has WSL2 with an Ubuntu
distro: the Linux backend and any in-distro service are behaviorally
testable locally, not just compile-checked. This upgrades the whole plane's
verification story and is binding on the test plan below.

## Phasing

- **W1 — distro-local fs containment service** (this plan's first slice).
  A Rust static musl binary serving the `/v1/fs/*` operation semantics over
  a versioned NDJSON stdio protocol, with every operation resolving through
  `poracode-paths` inside the distro namespace. The bridge proxies or the
  Windows client splits traffic; either way the deployment is additive and
  the bridge keeps every non-fs verb.
- **W2 — distro-local process custody.** A Linux executor binary owning
  child processes inside the distro: posix pt(y) allocation, session/
  process-group identity, group retirement proof, reaping, and honest
  exit reporting — the custody subset that unblocks controlled WSL
  terminal execution (`ptyFactory`'s refusal becomes a capability gate).
  Reuses the execd custody _architecture_ (generations, fencing, bounded
  disconnect) — not its Windows code.
- **W3 — continuity for WSL executions.** Re-adoption and durable output
  continuity for distro-local executions, mirroring R4/R5 semantics, only
  after W2 custody is proven.

Mutation support in `poracode-paths` is a prerequisite of W1 and lands as
part of it (Linux backend first; Windows backend parity in the same crate
change because the crate's contract is same-semantics-cross-platform).

## Binding decisions for W1

### 1. One focused binary, not a bridge replacement

`poracode-wslfs` — a small NDJSON stdio daemon in the `native/` workspace,
statically linked musl for `x86_64` and `aarch64`. It implements exactly the
`/v1/fs/*` operation family. Rationale: the bridge's non-fs verbs (git exec,
process exec, hook ingress, gh) are out of scope for the containment plane,
and wholesale bridge replacement would force unrelated protocol surface
(agent-event MCP proxying) into the first slice. The git-helper staging
pattern — focused binary, version handshake, per-arch selection — is the
proven template.

### 2. Protocol: versioned NDJSON stdio, mirroring git-helper's shape

Same framing discipline as the other helpers: a `ready`/hello line carrying
`helper`, `helperVersion`, `protocolVersion`, `platform`, `arch`; one
request per line with an id; one response per line. `protocolVersion` 1.
Anything unknown fails closed. The binary never daemonizes itself; the
in-distro lifecycle owner is the spawn, exactly like the bridge today.

Request surface (operation names mirror the bridge verbs):
`readdir, stat, find, read, write, writeNew, mkdir, rm, rename,
moveNoReplace, home`. Payloads use the same field names as the bridge
bodies (`projectRoot`, `path`, `contentBase64`, `expectedMtimeMs`,
`recursive`, `force`, `follow`, `maxBytes`, `from`, `to`) so the Windows
client translation is mechanical and the bridge's own request tests port
directly. Error channels preserve the bridge's `code` vocabulary (`ESCAPE`,
`ELOOP`, `EISDIR`, `EMTIME`, `EEXIST`, `ENOENT`-as-404 semantics…) — this is
a compat-critical surface because callers branch on those codes.

### 3. Containment semantics: the contract, not the holes

Every operation resolves through `poracode-paths` inside the distro. The
bridge's semantic distinctions map onto crate policy as follows:

- **Traversal operations** (`readdir`, `find`, directory `stat` with
  `follow`, child-count probing): `FollowContained` — contained symlinked
  directories stay traversable, escaping ones are listed-but-never-followed
  (the crate already implements exactly this verdict split).
- **Reads** (`read`, file `stat` with `follow`): today's behavior follows
  contained symlinks through realpath. The crate's reject-by-default file
  open is _strictly stronger_; following a contained link for reads is not
  a containment violation under the authorized-link proof. Decision: file
  reads honor `follow` resolution through the same bounded re-entrant
  machinery as directory traversal (the crate gains a `open_file` variant
  with `FollowContained` policy — the authorized-link contract already
  permits it because the proof is equivalent; the spec's reject-default for
  files applies to the default, not the explicitly authorized policy).
  Escaping links refuse with `ESCAPE`/`ELOOP` exactly as today.
- **Mutations** (`write`, `write-new`, `mkdir`, `rm`, `rename`,
  `move-no-replace`): reject policy everywhere, matching today's per-component
  lstat rejection — including the final component for `rm`/`rename` (pin:
  removing or renaming a symlink itself is refused, preserving current
  behavior) and excluding it where the operation creates the final
  component (`write-new`, `mkdir`).
- **write-to-existing** follows the mutation rule (reject), which is
  stricter than today's read-path resolution for `write`. This is an
  intentional tightening: writing through a symlink is not a workflow the
  product intentionally supports (editor mutation paths already reject
  links per-segment in TypeScript), and unifying mutations on one policy is
  what makes the boundary auditable. Documented as a behavior change in the
  migration commit; the compat report must show no consumer depends on it.

### 4. Race-freedom is the point of the slice

The crate walk makes the bridge's admitted "Phase 0" race close: every
component is pinned by handle during resolution; mutations operate on the
resolved handle chain, never on a revalidated string. `rename` uses
`renameat2`-relative-to-dirfds on Linux (fallback `renameat`); the crate's
mutation API takes both source and target as contained resolutions.
Recursive `rm` descends through handles the way Rust std's own
`remove_dir_all` does — never re-walking by name. `move-no-replace` copies
through handle-resolved source enumeration and exclusive-create targets,
then deletes the source tree through handles; symlinks inside copied trees
are copied as symlinks (verbatim), which the copy layer implements by
`readlink`+`symlink` at the contained target rather than by following.

### 5. mtime fencing uses the open handle

`write`'s `expectedMtimeMs` fence compares against `fstat` of the same
handle the write truncates, shrinking the check-then-write window to the
minimum Linux allows without a compare-and-write syscall. The response
returns `mtimeMs`/`size` from the post-write `fstat` on that handle —
never a re-stat by name.

### 6. Staging, selection, and lifecycle reuse the existing pipeline

- Build: `scripts/prepare-wslfs.mjs` modeled on `prepare-git-helper.mjs`,
  cross-compiling `x86_64-unknown-linux-musl` and
  `aarch64-unknown-linux-musl` into `resources/wsl-helpers/wslfs/<target>/`.
  aarch64 musl cross-compile from this Windows host needs the linker story
  checked (the git-helper pipeline already solved this for its targets —
  reuse its exact mechanism).
- Deploy: `deployFilesToWslHome` into `<home>/.poracode/wslfs/`, version
  handshake identical in shape to git-helper's (`--hello` line, staging
  refuses version mismatch).
- Lifecycle: per-distro single-flight spawn through `wsl.exe` (mirroring
  how the bridge spawns), lazy-start on first fs request for a WSL project,
  killed on request deadline with joined-restart semantics like the staging
  executor's worker. The Windows-side owner is a new
  `src/supervisor/wsl/wslfs/` client module modeled on
  `gitNativeHelperClient.ts`.

### 7. Consumer migration is additive with fallback honesty

`sessionFs.ts`/project-fs call sites gain the native path: when the distro
has a compatible wslfs binary, fs operations route to it; otherwise they
keep today's bridge path **with no weakening claim** — the contract's
fallback clause. The migration is behavior-preserving except the documented
tightenings (write-through-symlink refusal; race closure). The inverse
routing (bridge proxying to wslfs) is rejected: the Windows-side client
owns routing so failure domains and version negotiation stay explicit.

## Test and fixture matrix

1. **Crate mutation fixtures** (extend `poracode-paths` tests): exclusive
   create on existing file/link; mkdir through a swapped parent; recursive
   rm racing a rename storm inside the tree (never escapes); rename across
   contained directories with replace; rename onto/through links refused;
   copy-no-replace semantics. Linux fixtures run **inside the local Ubuntu
   WSL distro** through a small test harness — this machine has WSL2+Ubuntu,
   so Linux behavioral verification is real, not aspirational. Windows
   fixtures run natively for the Windows backend half.
2. **wslfs protocol tests**: Rust integration tests driving the binary over
   stdio inside WSL — every verb, every error code, the symlink matrix
   (contained dir link traversal, escaping link refusal, final-component
   rules per verb), mtime fencing, maxBytes truncation, base64 round-trips.
3. **Bridge-parity fixtures**: port the bridge's own request tests
   (`bridge.test.ts` fs cases) against wslfs responses field-for-field,
   including status codes and error vocabularies.
4. **TypeScript consumer tests**: `sessionFs`-level tests with a staged or
   fake wslfs proving routing, fallback honesty, and version mismatch
   handling; existing WSL test suites (`staging/service.test.ts`,
   `bridge/index.test.ts` etc.) must pass unchanged.
5. **End-to-end smoke inside Ubuntu**: stage the real binary into the local
   distro and run a scripted operation battery through the real
   `wsl.exe`-spawned lifecycle.

## Explicit non-goals for W1

- No changes to `/v1/git/*`, `/v1/process/*`, `/v1/watch/*`, or hook ingress;
  the bridge keeps them.
- No process custody (that is W2); wslfs never executes anything.
- No macOS/Linux-host application of the containment service — WSL distros
  only; host-Linux support is a separate qualification decision.
- No weakening of the bridge for distros where wslfs cannot stage: the
  bridge path remains exactly as today.

## Open questions to resolve during implementation

- Whether `find`'s exact traversal order/filtering (bridge `findHandler`)
  has consumer-visible ordering dependencies — pin with parity fixtures
  before migrating it.
- The `stat` batch endpoint's mixed follow/no-follow semantics per entry —
  confirm whether `follow` is per-batch or per-path in practice.
- aarch64 musl linker availability on this host (copy git-helper's exact
  mechanism; if it cross-compiles in CI only, document and rely on CI for
  the arm64 artifact).
