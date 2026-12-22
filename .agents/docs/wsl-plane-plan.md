# WSL plane implementation plan: distro-local containment and execution custody

> Historical record. Paths named below may no longer exist.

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

## Native helper cutover

The supervisor stages static Linux helpers for the distro architecture.
Filesystem requests use wslfs. Commands and watches use the private stdio
protocols of wslexec. The wslexec HTTP bridge handles hook ingress and
browser MCP proxying only.

## Original inventory before cutover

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

# W2: distro-local process custody

W2 unblocks controlled WSL terminal execution: the `ptyFactory` refusal
becomes a capability gate. The binding decisions below rest on three
primitives empirically proven on the local Ubuntu/systemd WSL2 distro:

1. A `setsid`-detached process **survives** the exit of the wsl.exe session
   that launched it (reparented, own session leader).
2. A detached process serving a unix socket **can be re-contacted** by a
   client spawned through a later, separate wsl.exe session (the W3
   re-adoption primitive).
3. A detached process that keeps its inherited stdin pipe open observes
   **stdin EOF when the launching wsl.exe is killed** — a reliable
   disconnect watchdog, validated with a forced `Stop-Process`.

## Binding decisions for W2

### 1. A separate focused binary, not a Linux backend of Windows execd

`poracode-wslexec` — musl static, `x86_64` and `aarch64`, staged exactly
like wslfs. Reusing the Windows execd binary was evaluated and rejected:
its provisioning hard-requires a Windows named-pipe endpoint shape, its
custody store schema carries Windows job-object identity columns, and W2
needs none of the sqlite custody machinery (no re-adoption yet). Because
W2 keeps no durable executor-side state, the binary has **no C
dependencies** — `libc` FFI only — so the rust-lld musl cross-build from
any host (the prepare-wslfs mechanism) keeps working. The protocol and
semantics deliberately mirror the execd architecture (generations,
fencing, bounded disconnect) so W3 can grow toward v4 parity without
reinvention; the code is new.

### 2. Disconnect means retire — never orphan

W2 ships no reconnection. Therefore the executor must never leave a live
execution behind: an orphaned Linux process group with no way back is
exactly the bug the factory refusal exists to prevent. The executor
spawns through `wsl.exe` and must escape the relay session before doing
anything else — but the relay makes its payload a process-group leader,
so a bare `setsid()` fails with EPERM (discovered in review: the
swallowed failure let the daemon die with the session teardown, and a
double-forked grandchild verifiably survived a force-killed `wsl.exe`).
The executor therefore forks before touching stdio or spawning threads:
the parent stays alive as a sacrificial anchor (the session lifetime is
bound to the direct child `wsl.exe` launched — its exit would tear the
session down instantly) while the child calls `setsid()` and hard-fails
if that or the subreaper setup fails, because serving without them is
dishonest custody. The inherited stdin/stdout pipes remain the control
channel throughout. A watchdog thread reading stdin treats EOF — or any
unframed garbage — as host death: it retires every live execution
(SIGKILL subtree + reap + proof) and exits. This is the same
bounded-custody shape as Windows execd's orphan handling, with the bound
set to zero because re-adoption does not exist yet.

### 3. Honest custody: subreaper + process groups + reaping proof

Linux process groups are escapable — a grandchild can `setsid` itself out
of the group — so group identity alone is not custody. The executor calls
`PR_SET_CHILD_SUBREAPER` at startup: every orphaned descendant of any
execution reparents to the executor instead of init, keeping the whole
subtree enumerable and waitable. Custody per execution:

- The child is spawned on its posix pty as a **session leader** of a new
  session (`setsid` in the child pre-exec, `TIOCSCTTY` for the pty), so
  its process group id equals its pid and job-control semantics are real.
- Kill escalation mirrors interactive expectations: `SIGINT`/`SIGTERM` to
  the foreground process group first on polite close, `SIGKILL` to every
  pid in the execution's descendant set (enumerated through
  `/proc` scanning confined to the executor's own subreaper family plus
  the negative process group) on forced retirement.
- Retirement is **proven**, not assumed: after SIGKILL, the executor
  reaps every reparented descendant through `waitpid` and verifies no
  surviving member of the descendant set exists (`kill(pid, 0)` ESRCH for
  each, bounded recheck loop). Only then does it report `retired`.
  Retirement failure is reported honestly as `retirement-unresolved` —
  never a lie — matching the contract's honesty-over-availability rule.

### 4. posix ptys without C dependencies

`/dev/ptmx` opened with `O_RDWR|O_NOCTTY|O_CLOEXEC`; pty number and
unlock through `TIOCGPTN`/`TIOCSPTLCK` ioctls (musl supports both; no
`grantpt`/`ptsname` libc helpers needed). The slave path is
`/dev/pts/<n>`. Winsize through `TIOCSWINSZ`; initial size comes from the
spawn request. No `fork` — the executor is multi-threaded, so spawning
uses `posix_spawn` with explicit file actions and attributes where they
suffice, falling back to a careful fork/exec only for the setsid +
controlling-terminal sequence if posix_spawn proves insufficient.
(Output streaming detail: terminal output is binary; frames carry it
base64-encoded exactly like wslfs file contents.)

### 5. Protocol v1: versioned NDJSON over stdio, mirroring wslfs

Same framing discipline as wslfs and the bridge: `--hello` prints the
version line (`helper`, `helperVersion`, `protocolVersion` 1, `platform`,
`arch`); then one request/response per line. Requests:
`spawn` (command, argv, cwd, env, cols, rows) → `spawned` with execution
id; `input` (execution id, base64 bytes); `resize` (cols, rows);
`close` (execution id, polite|force); `shutdown`. Events the daemon emits
unsolicited per execution: `output` (base64), `exited` (exit code or
signal), `retired` (proof summary) or `retirement-unresolved`.
Backpressure: if the stdout channel blocks, the executor suspends pty
reads — the child blocks on a full pty exactly as against a slow
terminal; nothing is ever silently dropped. There is no per-execution
output retention beyond kernel buffers in W2: durability is W3, and the
host renders what it receives live.

### 6. TypeScript integration: the three gates grow WSL arms

- A per-distro `WslExecdClient` in `src/supervisor/wsl/wslexec/` modeled
  on `wslfs/client.ts`: lazy spawn, staging through the existing deploy
  pipeline, arch selection, protocol-version pinning, daemon death →
  honest error (never silent retry into a half-state).
- `ptyFactory`'s WSL refusal becomes a capability gate: when a compatible
  in-distro executor is available, controlled WSL terminal execution
  routes to it; otherwise it keeps refusing with the same honesty.
- The journal gate (`SupervisorClient.ts`) and the execution-authority
  surface grow the WSL arm in the same change. Shell tabs stay
  uncontrolled (`startShell` hardcodes `controlled: false`) — W2's
  consumer is the controlled agent-terminal path only; expanding to
  shell tabs is a product decision outside this slice.
- The supervisor-side executor service is a sibling implementation of
  the Windows execd service's interface subset (open/input/resize/close/
  exit), so consumers of controlled execution observe one contract.

### 7. Staging and versioning follow the established invariants

`scripts/prepare-wslexec.mjs` mirrors prepare-wslfs (rust-lld cross-build,
both arches, gitignored resources, chained into the wsl-helpers prepare).
The versioning inventory gains the wslexec row in the same commit; the
protocol version is independent of both wslfs and Windows execd.

## Test and fixture matrix for W2

1. **Rust unit/integration tests** (`#![cfg(target_os = "linux")]`, run
   inside the real Ubuntu distro through the crate-copy harness): pty
   spawn+echo round-trip; resize propagation; exit-code reporting for
   exit 0/exit 42/signal death; polite close of a shell that exits;
   forced kill of `sleep`-style stubborn execution; **the escape matrix**
   — a child that double-forks, setsids, and detaches still gets killed
   and reaped (subreaper proof); retirement proof reported only after the
   descendant set is verifiably empty; stdin-EOF watchdog retires all
   executions then exits.
2. **End-to-end smoke inside Ubuntu**: real binary over real stdio,
   scripted battery mirroring the wslfs smoke.
3. **Real-chain probe from Windows**: spawn through real `wsl.exe`,
   verify spawn/output/exit/kill and the watchdog behavior when wsl.exe
   is force-killed (the probe-3 shape, driven through the real daemon).
4. **TypeScript unit tests** with fake children: client lifecycle
   (lazy spawn, id correlation, death honesty), gate behavior (capable →
   route, incapable → refuse), no regression in the existing WSL suites.

## Explicit non-goals for W2

- No re-adoption, inventory, lease renewal, output retention/ack,
  collect-final, or durable executor-side state — all W3.
- No unix socket listener (W3 re-attach primitive, already validated).
- No migration of ACP shell-tool terminals or `/v1/process/exec` onto
  this custody (they have their own lifecycle honesty; unifying them is
  a later consolidation decision).
- No shell-tab custody (`startShell` stays uncontrolled).
- No macOS/host-Linux application — WSL distros only.

# W3: continuity for WSL executions

W3 gives controlled WSL executions the continuity Windows execd proved in
R4/R5: a host disconnect stops being a death sentence. Re-adoption replays
exactly the output the host does not durably have, custody survives the
transport that carried it, and nothing is ever silently lost or duplicated.
The R4/R5 documents (`execd-r4-protocol.md`, `execd-r5-protocol.md`) are the
semantic contract; this section binds only what differs inside a distro.

## Binding decisions for W3

### 1. What continuity covers — and what it cannot

- **Covered: host disconnect and host restart while the daemon and distro
  survive.** The daemon is long-lived and session-independent; a new
  `wsl.exe`-spawned client re-attaches through the distro-local unix socket
  and re-adopts live executions. This is the common case: app reload,
  supervisor crash, accidental terminal close.
- **Not covered, honestly reported: daemon crash and distro death.** When
  the distro stops (`wsl --shutdown`, Windows logoff, VM idle expiry) every
  process inside it dies; there is nothing to re-adopt and the host records
  the executions as lost. Daemon crash with surviving children leaves
  orphans the restarted daemon cannot yet reconcile — bounded by
  pty-master-close SIGHUP for well-behaved children, admitted as a residual
  gap. Executor-side durable reconciliation (the sqlite custody store
  analogue) is deferred to a later slice; it is additive because the wire
  inventory shape already exists. The docs must never imply continuity
  across distro death.

### 2. Two-process shape: anchor launcher + detached daemon

W2's single daemon owns both custody and the control channel, so its death
retires everything — correct when disconnect meant retire, wrong for
continuity. W3 splits the roles:

- **The daemon** (`--daemon-v2` or equivalent internal mode): fully detached
  (double-fork + setsid; the first child stays only until the grandchild is
  ready, since nothing anchors it to a session any more), stdio redirected
  away from the inherited pipes, SIGHUP immune. It owns all custody state,
  the unix socket listener, retention rings, and the fencing machinery. It
  never exits because a client disconnects.
- **The launcher** (`--serve-v2`, what `wsl.exe` spawns): stays in the
  relay session as a thin stdio↔socket bridge. It connects to the daemon's
  socket — spawning the daemon first when absent (wake-on-connect with a
  pidfile/`O_EXCL` lock against races) — then shuttles bytes both ways.
  Launcher death is meaningless: the daemon and every execution survive;
  the host spawns a fresh launcher to re-attach. One launcher per host
  connection; concurrent launchers are how multi-client attach works.
- The socket lives at `~/.poracode/wslexec/<instance>.sock` (persistent
  filesystem, never `/mnt/*` — DrvFs `bind` fails with `EOPNOTSUPP`;
  `sun_path` is 108 bytes so the path stays short). `unlink` before
  `bind`, `chmod 0600`, and every accepted connection is verified with
  `SO_PEERCRED` against the distro user uid — a client from another uid
  is refused before any frame is read. Stale socket files from a dead
  daemon are detected by connect failure (`ECONNREFUSED`) and unlinked by
  the spawning launcher.

### 3. Protocol v2: the execd custody vocabulary over NDJSON

v2 extends v1 rather than reinventing — the frames v1 already has keep
their exact shapes so the W2 client surface degrades cleanly. New surface,
mirroring the execd semantics with names adapted to the NDJSON envelope:

- **Connection-scoped hello/auth**: the launcher forwards the daemon hello
  carrying `protocolVersion` 2, an `executorInstanceId` (uuid per daemon
  birth), and the current `(epoch, incarnation)`. Client attaches with an
  `attach` frame; the daemon answers `attached` with an inventory barrier.
- **Inventory barrier**: the first response on any new attachment carries
  the full execution inventory (per execution: id, state, pid, generation,
  retained range `[F, T)`, exit/retirement status). This is how a reattached
  host learns what survived — same role as the Windows inventory barrier.
- **Epoch/incarnation fencing**: the host supplies a monotonically
  increasing epoch (persisted host-side per distro) plus a random
  incarnation per connection; a new attachment with a higher `(epoch,
  incarnation)` fences any older attachment — its frames are dead letters.
  Within a single attachment, input/close frames are accepted; across
  generations, only the newest writes. HMAC authentication is **omitted**
  because the socket is kernel-credentialed (`SO_PEERCRED` + 0600 +
  per-user home) — the Windows pipe needed HMAC because its endpoint is
  system-wide named; here the transport authenticates. Documented as a
  deliberate divergence, not an omission.
- **Retention and output-ack**: the daemon retains all output per execution
  from birth in bounded rings (same budget shape as R5: per-execution and
  per-daemon caps), suspending pty reads under pressure instead of dropping.
  The host acknowledges durable bytes (`output-ack` carrying the ledger
  high-water); the daemon releases only acknowledged prefixes. A full ring
  blocks the child exactly like a slow terminal — never silent loss.
- **readopt/readopted**: carries the host ledger high-water `H`; the daemon
  replies with the retained range and replays exactly `[H, T)` before live
  output. Preservation verdict iff `F <= H` and generation matches;
  replacement otherwise — byte-for-byte the R5 rules, including forced
  replacement when `F > H` proves host rollback.
- **Lease — bounded orphan retirement, Windows parity**: attachments carry
  a lease the host renews. When an execution has no live attachment with a
  current lease it becomes orphaned and a bounded orphan window starts
  (same magnitudes as Windows execd). If no re-attachment claims it within
  the window, the daemon retires it through the proven custody path —
  honest retirement, never silent orphaning. The daemon itself does not
  exit. (An earlier draft of this section diverged from Windows here on
  the theory that the distro's idle timeout bounds daemon lifetime; that
  reasoning was wrong — `instanceIdleTimeout` only fires when the instance
  is idle, and a running orphaned execution keeps the distro alive
  indefinitely, so orphans could accumulate for days. Corrected before
  implementation.)
- **Phasing amendment**: W3 lands in two slices. W3a: the daemon
  continuity machinery (transport split, fencing, retention, inventory,
  readopt, orphan retirement) plus in-session re-adoption in a live
  supervisor. W3b: host-restart recovery orchestration — generalizing
  `BackendHostCore.recoverExecutorSession`, the supervisor executor
  negotiation, and `src/shared/contracts/execd.ts` beyond their current
  hard Windows/WSL exclusions. W3a is safe to land alone precisely because
  bounded orphan retirement makes an unrecovered orphan self-limiting
  rather than a permanent leak.
- **collect-final**: exited-while-orphaned executions keep final output
  under the same ack discipline; inventory classifies them; the host
  collects, acknowledges, and the daemon releases — same as R5 decision 7.
- v1 clients: the daemon refuses `protocolVersion` 1 attaches with
  `EPROTOCOL`; the v2 client refuses a v1 daemon likewise. Cross-version
  mating is forbidden exactly as in R5 decision 8.

### 4. TypeScript integration: generalize, don't duplicate

The R4/R5 host machinery is platform-shaped but conceptually generic. W3
un-gates it rather than writing a parallel implementation:

- `executionAuthority` attach/collect-final/inventory currently require a
  Windows location (`supervisorRuntime.ts`); the gate becomes
  capability-based (Windows-execd OR wslexec-v2 for the location).
- The terminal stream ledger (`terminalStreamLedgerStore`) is host-local
  and already platform-agnostic — no change beyond admitting WSL execution
  identities.
- The stream authority (UTF-8 boundary scanning, ack derivation) is
  byte-level and platform-agnostic by design; verify no Windows-only
  assumption hides in its composition wiring.
- The wslexec client grows connection lifecycle: epoch persistence per
  distro (host db or journal — reuse wherever Windows persists its epoch,
  keyed by distro), re-attach with backoff, inventory reconciliation on
  attach, and generation-preserving readopt driving the same renderer
  continuity R5 proved on Windows.
- The launcher lifecycle is the W2 spawn path unchanged: same staging,
  same `spawnWslLineChild` shape, just `--serve-v2`. Daemon death of the
  LAUNCHER is now routine and quiet (reconnect), while DAEMON death remains
  the honest total-loss event — distinguishable because only the daemon
  owns the instance id the inventory carries.

### 5. Custody carries over unchanged

Everything W2 proved — subreaper attribution, pidfd pinning, retirement
proof, escape reconciliation — applies identically. The only change: the
daemon no longer exits on client disconnect, so its lifetime extends
indefinitely; the fd-hygiene and registry-drop discipline reworked in W2
becomes load-bearing for a long-lived process and must be re-audited in
the v2 diff.

## Test and fixture matrix for W3

1. **Rust integration (real Ubuntu)**: retention ring + backpressure
   suspension; ack-release; readopt replay exactness `[H, T)` byte-for-byte
   across a fixture matrix including partial UTF-8 sequences at the seam;
   replacement on generation mismatch and on `F > H` rollback; fencing —
   stale-epoch writes are dead letters; inventory barrier correctness after
   mixed live/exited/retiring states; collect-final lifecycle.
2. **End-to-end inside the distro**: kill the launcher mid-stream — output
   continues buffering; re-attach with a new launcher and verify byte-exact
   continuation; kill `wsl.exe` entirely and re-attach from a new session
   (the probe-validated primitive) with the same proof.
3. **TypeScript**: ledger/ack integration through the generalized authority
   with fake children; reconciliation of inventory vs host state; epoch
   persistence; renderer-visible continuity (generation preserved) vs
   replacement.
4. **Soak**: a long-running execution with continuous output surviving
   repeated attach/detach cycles without fd or memory growth — the
   long-lived-daemon audit.

## Explicit non-goals for W3

- No executor-side durable store (daemon-crash reconciliation) — admitted
  residual gap, documented above.
- No migration of shell tabs or ACP tool terminals onto continuity.
- No multi-distro shared state; each distro is an independent continuity
  domain exactly as the contract's per-namespace rule requires.

# W3b: host-restart recovery orchestration for WSL executions

W3a continuity machinery is only reachable while the supervisor session
that spawned the execution stays alive. When the HOST process itself
restarts, every WSL controlled thread is today fenced as
`EXECUTION_CUSTODY_ERROR` and the orphaned daemon execution is
force-retired at the lease window — safe but lossy. W3b generalizes the
Windows host-restart recovery pipeline so WSL executions are re-adopted
with the same byte-exactness R4/R5 proved on Windows. The full inventory
this design is bound to lives in `tmp/w3b-inventory.md`; the exact
Windows restart sequence there is the template.

## Binding decisions for W3b

### 1. The recovery sequence mirrors Windows step-for-step

Windows restart: journal takeover (rootEpoch bump, in-flight claims to
reconciling) → executor negotiation with incarnation fencing → inventory
barrier reconciliation → per-item collect-final or readopt+attach →
reconciled settlement. The WSL analogue replaces the transport and
identity steps only: staged-helper trigger → wslexec attach (inventory
barrier over the unix socket) → per-claim `readopt` with ledger
high-water and generation → adopted `WslexecPty` →
`attachRecoveredExecution` — whose body is already platform-agnostic.
Finals use `readopt` then `collect-final` exactly as Windows orders them.
Nothing about the ordering, fencing, or honesty rules differs; only the
identity evidence and the executor endpoint shape change.

### 2. Seam points, minimal and named

- `BackendHostCore.recoverExecutorSession` drops the WSL exclusion and
  the `kind === "windows"` requirement, gated instead on staged-helper
  capability for the distro. Host-internal; no version impact.
- Executor negotiation in `SupervisorClient` gains a WSL flavor: the
  trigger (`getRecoveryExecutorBinding`) must admit a wslexec binding
  keyed per-distro rather than the Windows pipe endpoint. The Windows
  pipe/HMAC handshake has no analogue — the daemon socket is
  kernel-credentialed, so negotiation is inventory-with-epoch-fencing
  directly (documented simplification, same as the v2 divergence on
  HMAC).
- `supervisorRuntime.hasRecoveredExecutionAuthority` becomes capability-
  based (`windows-execd` OR `wslexec-v2` for the location); `attach` and
  `collect-final` route to the wslexec adoption path for WSL claims
  instead of refusing.
- `threadSessionManager.attachRecoveredExecution` drops its
  `kind !== "windows"` rejection; the body needs no other change.
- `WslexecPty` gains an adoption constructor (attach to an existing
  execution rather than always spawning) and `WslexecV2Client` exposes
  the readopt path publicly for recovery claims — today it is internal
  to `reconcileInventory` only.
- Custody journal claim identity is Windows-job-shaped
  (jobName/creationTicks/operationSeq). WSL claims carry distro + pid +
  `/proc` start-time evidence instead. Per the inventory's caution: do
  not weaken the Windows evidence checks — add a WSL-specific
  reconciliation method and claim shape rather than loosening shared
  ones. Schema additions follow the versioning rules for the custody
  journal; check whether existing rows need migration or the new shape
  is additive-only.

### 3. Honesty rules that must survive generalization

- A missing ledger row never means continuity — forced replacement.
- Retirement evidence comes from the daemon inventory/proof only, never
  fabricated host-side.
- Identity contradiction (pid reuse ambiguity, generation mismatch)
  quarantines rather than guessing.
- The 30-second orphan lease is the recovery window: host restart +
  re-adoption must complete within it or the daemon honestly retires.
  This deadline is the W3b performance budget and must appear in tests.

### 4. Test matrix additions beyond the W3a suite

- Host-restart end-to-end: execution running in daemon, kill host-side
  state, restart recovery path, re-adopted with byte-exact continuation
  inside the lease window.
- Lease-expiry honesty: recovery arriving after the window finds the
  execution retired with final records — collect-final path, no
  resurrection.
- Mixed inventory: some live, some exited-with-unacked, some retired —
  each reconciled by its own rule in one pass.
- Windows regression: the Windows restart sequence and its test suite
  must pass unchanged — the generalization is additive.

### 5. Explicit non-goals for W3b

- No daemon-crash reconciliation (still needs the executor-side durable
  store; unchanged from W3a).
- No shell-tab or ACP-terminal recovery; controlled agent terminals only.
- No change to the lease magnitudes in this slice.
