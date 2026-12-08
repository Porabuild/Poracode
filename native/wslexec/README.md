# poracode-wslexec

Distro-local execution custody for controlled WSL terminal sessions.

- `--serve-v1` is the W2 single-process daemon: honest custody with
  disconnect-means-retire. Its v1 wire behavior is frozen as the
  mismatched-version fallback (one intentional exception: a v2
  `protocolVersion` request is refused with `EPROTOCOL` instead of `EINVAL`,
  as the cross-version contract requires).
- `--serve-v2` is the W3 thin launcher that attaches to a long-lived detached
  daemon over a distro-local unix socket. This document covers both; the v2
  sections below are the continuity surface.

## CLI

- `poracode-wslexec --hello` prints the frozen v1 version line and exits 0.
- `poracode-wslexec --serve-v1` prints the same line as its first stdout line,
  then serves one NDJSON request per stdin line until EOF, unframed garbage,
  or an explicit `shutdown`.
- `poracode-wslexec --serve-v2` connects to the daemon socket, waking the
  detached daemon first when absent, then bridges stdio <-> socket
  byte-transparently. The first line the launcher forwards is the daemon's v2
  hello.
- `poracode-wslexec --daemon-v2` is the internal detached daemon mode. It
  must be started through the launcher; it owns the socket, custody, and
  retention.

```json
{
  "helper": "poracode-wslexec",
  "helperVersion": "0.1.0",
  "protocolVersion": 1,
  "platform": "linux",
  "arch": "x64"
}
```

Requests are `{"id":<number>,"request":{"op":...}}`. Responses are
`{"id":<number>,"ok":true,"result":...}` or
`{"id":<number>,"ok":false,"error":{"code":"ENOEXECUTION|EINVAL|EINTERNAL","detail":"..."}}`.
An optional request `protocolVersion` is accepted for forward safety; a value
other than 1 is refused and the daemon fails closed.

| op         | fields                                                          | reply                           |
| ---------- | --------------------------------------------------------------- | ------------------------------- |
| `spawn`    | `executionId?`, `command`, `argv`, `cwd`, `env`, `cols`, `rows` | `{executionId, pid}`            |
| `input`    | `executionId`, `dataBase64`                                     | ack                             |
| `resize`   | `executionId`, `cols`, `rows`                                   | ack                             |
| `close`    | `executionId`, `mode: "polite"\|"force"`                        | ack (events follow)             |
| `shutdown` | –                                                               | ack, then retirement and exit 0 |

When `executionId` is absent the daemon mints a UUID v4. A supplied id is
preserved exactly. Unknown execution ids answer `ENOEXECUTION`.

Unsolicited events, routed by `executionId`:

```json
{"event":"output","executionId":"...","dataBase64":"..."}
{"event":"exited","executionId":"...","exitCode":0}
{"event":"exited","executionId":"...","signal":9}
{"event":"retired","executionId":"...","proof":{"reapedCount":2,"emptySinceMs":68}}
{"event":"retirement-unresolved","executionId":"...","detail":"..."}
```

The request `env` object is applied on top of the daemon's inherited
environment (the supervisor client sends `{}`). `argv` excludes `argv[0]`.

## Protocol v2 (W3 continuity)

The launcher's first forwarded line is:

```json
{
  "helper": "poracode-wslexec",
  "helperVersion": "0.1.0",
  "protocolVersion": 2,
  "platform": "linux",
  "arch": "x64",
  "executorInstanceId": "<uuid>"
}
```

`executorInstanceId` is minted per daemon birth; only the daemon that owns it
can carry an inventory, so a host distinguishes re-attachment from a
replacement daemon.

Every other mutating v2 frame requires an `attach` first. A non-attach frame on
a connection that never attached is refused with `EPROTOCOL` (the v1 client
shape), not `EFENCED`; a connection that attached and was later fenced answers
`EFENCED`.

```json
{"id":1,"request":{"op":"attach","protocolVersion":2,"epoch":7,"incarnation":"<random>"}}
{"id":1,"ok":true,"result":{"executorInstanceId":"<uuid>","inventory":[...]}}
```

An inventory item has exactly:

```json
{
  "executionId": "...",
  "state": "running|exited|retired|unresolved",
  "pid": 123,
  "streamGenerationId": "<uuid>",
  "retainedFrom": 0,
  "retainedTo": 4096
}
```

`exitCode`, `signal`, and `retired` are present only when applicable.
`state` is `running` before the leader exits, `exited` after exit while
forced retirement runs (or while the final record awaits collection), `retired`
when the retirement proof landed, and `unresolved` when descendants survived
the bounded retirement attempt.
`retainedFrom`/`retainedTo` are execution-absolute byte positions; they are
never reset across attachments.

Attachments are fenced: an `attach` with an epoch lower than the current one
is refused with `EFENCED`, and every write from a replaced connection answers
`EFENCED`. Within the same epoch a newer attach wins (the host mints a fresh
incarnation per connection; incarnations are diagnostic, not ordered). Events
only route to the newest attachment.

Output events carry absolute positions:

```json
{ "event": "output", "executionId": "...", "dataBase64": "...", "from": 4096, "to": 8192 }
```

`output-ack` releases the acknowledged prefix; it never releases unacknowledged
bytes:

```json
{ "id": 2, "request": { "op": "output-ack", "executionId": "...", "highWater": 8192 } }
```

`readopt` continues a stream:

```json
{"id":3,"request":{"op":"readopt","executionId":"...","highWater":4096,"streamGenerationId":"<uuid>"}}
{"id":3,"ok":true,"result":{"executionId":"...","verdict":"preserved|replaced",
 "streamGenerationId":"<uuid>","retainedFrom":0,"retainedTo":8192}}
```

The verdict is `preserved` iff `retainedFrom <= highWater` and the generation
matches, exactly the R5 rules. `F > H` forces `replaced`. In both outcomes the
replay content is the same `[max(H, F), T)` range (the executor cannot
fabricate bytes it already released). **Ordering marker:** the readopt
response is the marker. Its replay output frames follow in order, with
contiguous positions, ending exactly at `retainedTo`; the next output event for
that execution necessarily starts at `retainedTo`. Live output for an
execution is suppressed from attach until that execution has been readopted
(or was spawned by this attachment), so replay can never be duplicated.

`collect-final` collects an exited-with-unacknowledged-output execution:

```json
{ "id": 4, "request": { "op": "collect-final", "executionId": "..." } }
```

The daemon emits the tail the current attachment has not received (from the
connection cursor, or from `retainedFrom` when the attachment never readopted),
then the `exited` and `retired`/`retirement-unresolved` events, then the ack.
The final record is released only when an `output-ack` high-water covers
`retainedTo` (R5 decision 7); a covering ack may also arrive without
`collect-final`.

On a live attachment the same ordering holds for a natural exit: the daemon
drains the final pty bytes into retention and delivery before emitting
`exited`, so an output frame never follows `exited` on the wire.

`renew` answers an ack and extends the R4 lease of every execution claimed by
the current attachment. **Lease parity with Windows execd:** nominal validity
is 30 s, the host renews every 5 s, and renewal extends the deadline from the
renewal time. When an attachment is fenced or disconnects, its executions
become orphaned with their deadlines still running. If no new attachment
claims an execution (`readopt` or `spawn`) before its deadline, the daemon
retires it through the normal forced-custody path; expiry is a retirement
decision, never proof. The daemon itself never exits for an expiry, and a
re-attach after expiry finds the final record (if unacknowledged output
remains) or its absence. Expiry observed by the lease sweep is only a
_decision proposal_: the retirement worker re-validates the lease under the
same serialization as `readopt` claims before killing, so a claim that lands
after the sweep saw an expired deadline wins and the execution survives. The
internal `PORACODE_WSLEXEC_LEASE_MS` environment override exists only for the
in-distro test suite and never changes the shipped 30 s default;
`PORACODE_WSLEXEC_FORCE_DELAY_MS` is a suite-only seam that widens the window
between an expiry observation and its re-validation.

`spawn`, `input`, `resize`, `close`, and `shutdown` keep their v1 request
shapes. The v2 spawn **response** additionally carries
`streamGenerationId` (v1 clients ignore unknown result fields); the v2 client
needs it to seed continuity before the first reconnect.

### Retention and backpressure

Retention starts at execution birth. The per-execution ring is 4 MiB and the
per-daemon cap is 64 MiB of unacknowledged bytes. At either cap the pty reader
suspends, the kernel pty buffer fills, and the child blocks like against a
slow terminal; bytes are never overwritten or dropped. Only acknowledged
prefixes release capacity. The final kernel-buffer drain during retirement
bypasses the caps by at most the pty's own buffered tail so custody proof
never depends on a host acknowledgement.

### Socket and authentication

The daemon socket is `~/.poracode/wslexec/daemon.sock` (never under `/mnt`;
`sun_path` stays short). The daemon unlinks before `bind`, sets mode `0600`,
and verifies `SO_PEERCRED` uid against its own uid **before reading any frame**
from a peer. No HMAC layer exists: the kernel credential plus the per-user
home is the authentication, a deliberate divergence from the Windows
named-pipe executor whose endpoint is system-wide. Launchers serialize a
missing-daemon wake with an advisory `flock` on `daemon.pid` and re-probe the
socket under the lock; a stale socket fails connect with `ECONNREFUSED` and is
unlinked before spawning. The lock covers only that spawn decision (decide,
spawn, socket-ready) and is released before the launcher starts bridging, so a
cold-start loser bridges as soon as the socket is ready instead of waiting for
the winner's session to end.

The launcher double-forks, `setsid`s, redirects stdio to `/dev/null`, and
execs `--daemon-v2`; the daemon never exits because a client disconnected.
Explicit `shutdown` retires everything and exits.

### Cross-version refusal

The v2 daemon refuses a non-v2 attach or a top-level `protocolVersion` other
than 2 with `EPROTOCOL` and closes that connection. The v1 daemon refuses a
v2 envelope with `EPROTOCOL` and fails closed. Cross-version re-adoption is
forbidden in both directions.

## Custody

- **Two-process startup.** `--serve-v1` forks once, before any stdio read or
  thread spawn. The original process is a silent anchor: it never reads or
  writes stdio and only waits for the daemon child, exiting with the child's
  code. `wsl.exe` binds its relay session to that direct child; if the relay
  dies, the anchor dies with it while the daemon child survives in its own
  session to observe stdin EOF. The child calls `setsid()` and
  `PR_SET_CHILD_SUBREAPER`; either failure is fatal and reported on stderr
  before serving. Serving without both would be dishonest custody.
- `PR_SET_CHILD_SUBREAPER` in the daemon child: every orphaned descendant
  reparents to the daemon instead of init, so the whole subtree stays
  enumerable and waitable. Because no outside process can choose the daemon as
  its parent, a direct daemon child that no execution claims is provably an
  escaped descendant of some execution.
- Each execution is a session leader on its own pty (`open("/dev/ptmx")`,
  `TIOCGPTN`/`TIOCSPTLCK`, slave at `/dev/pts/<n>`, initial `TIOCSWINSZ`).
  The child's `pre_exec` resets SIGHUP/SIGPIPE to default, calls `setsid()`,
  then `TIOCSCTTY` on fd 0, so its pgid equals its pid and shell job control is
  real.
- Polite close sends SIGHUP and then SIGTERM to the execution's process group
  only while the named leader still exists with the expected `/proc` start
  time. Force close (and retirement after the leader exits) SIGKILLs every
  pidfd-pinned descendant and every shared escapee this execution is
  responsible for; numeric `kill(-pgid)` is not used.
- The subreaper family is reconciled continuously: on every SIGCHLD/reap and
  before every kill decision, not only at force-retire time. Reparented
  daemon children are attributed by strong evidence (live parent identity,
  session, process group inside the family, pty fd), otherwise by the boot
  start-time window. One matching live execution owns the escapee; multiple
  candidates share custody, and the process dies only when the last candidate
  retires. Shutdown/watchdog additionally sweeps every remaining process in
  the daemon's subreaper family before exiting.
- Retirement is proven: `waitpid` reaps every tracked/shared descendant, then
  each responsible pid is liveness-checked until the set is empty for two
  observations 50 ms apart (bounded ~2 s), and `retired` is emitted only then.
  A failure to empty the set is reported as `retirement-unresolved` with the
  surviving pids. `reapedCount` counts every pid ever attributed to the
  execution (leader included) with a recorded wait status; `emptySinceMs` is
  the measured empty verification window.
- After either terminal retirement event, the execution's pty master, wake
  pipe, pidfds and registry entries are dropped. Late `input`/`resize`/`close`
  requests against that id answer `ENOEXECUTION`, which the host client already
  treats as a stale id.
- Descendant attribution is confined to the daemon's own subreaper family:
  known `ppid` (with a start-time identity check), the execution's process
  group/session within that family, or a direct child of the daemon that still
  holds the execution's pty. The scan reads `/proc/<pid>/stat` broadly to find
  family members but only attributed pids are ever tracked or signaled; the
  daemon never signals `-1` or its own group.

### Residual scan race

A descendant chain that forks and exits faster than one `/proc` scan can leave
a leaf whose parent link is already gone. The leaf is still reparented to the
daemon and is caught by the next scan (every SIGCHLD/reap and before every kill
decision); only a leaf that also exits before that scan is missed, and it is
then already dead. No scan-based design can prove a live process invisible to
`/proc`, so the window is shrunk by scanning at reap time rather than claimed
to be zero.

### PID-reuse safety

Tracked pids carry a `pidfd_open` descriptor (WSL2 ships a 6.x kernel) and all
signals, including liveness probes (`signal 0`), go through
`pidfd_send_signal`, which stays bound to the original task rather than the
numeric pid. Where `pidfd_open` is unavailable the `/proc/<pid>/stat`
starttime is recorded and re-checked before every signal; a reused pid has a
different starttime and is treated as gone. Parent-chain attribution also
re-checks the live parent's start time against the tracked task, so a reused
historical pid cannot adopt a new process. Process-group signals are only sent
while the named leader's start time still matches; otherwise retirement uses
the pidfd-pinned set.

## Backpressure and host death

Terminal output is read from the pty and queued to a single stdout writer
thread. A 1 MiB in-flight byte budget gates readers: when the host stops
draining stdout the reader suspends, the pty buffer fills, and the child blocks
exactly as against a slow terminal. Output frames are only dropped after an
execution is retired (or when stdout is already dead). Control acks bypass the
budget so the command channel stays live.

stdin EOF, an oversized line, or unframed/non-JSON garbage is host death for
`--serve-v1`: the daemon retires every live execution (SIGKILL subtree and
shared escapees, reap, proof), sweeps any remaining subreaper-family process,
flushes briefly, and exits (0 for EOF, 1 for protocol garbage). The daemon
child ignores SIGHUP/SIGPIPE for its own survival, but children get the default
dispositions. The anchor also ignores them, so it stays alive to mirror the
daemon child's exit unless the relay kills it outright.

In v2, a launcher/stdio disconnect only detaches an attachment: the daemon and
every execution survive and output keeps buffering until the ring fills. Only
an explicit `shutdown` retires everything and exits. Daemon crash and distro
death are **not** covered: a restarted daemon has no durable custody store and
cannot re-adopt surviving orphans (bounded by pty-master-close SIGHUP for
well-behaved children); a distro stop kills every process inside it. The docs
never imply continuity across distro death. Executor-side durable
reconciliation remains an admitted residual gap; the wire inventory shape is
already additive for it.

## Build and tests

On Windows (or any host) with the pinned toolchain:

```sh
CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
  cargo build -p poracode-wslexec --target x86_64-unknown-linux-musl
```

The pure-Rust dependency tree (`serde`, `serde_json`, `base64`, `libc` only)
links statically through rust-lld for both `x86_64-unknown-linux-musl` and
`aarch64-unknown-linux-musl`; no musl-gcc or other C toolchain is needed.

`tests/linux.rs` runs inside a real Linux distro (it is empty on other hosts)
and covers the pty echo round-trip, TIOCGWINSZ resize propagation, exit
0/42/signal reporting, polite close, forced kill of a signal-stubborn sleep, the
pty-holding double-fork + setsid escape, the **closed-fd redirected** double-fork

- setsid escape (no pty fd, reparented to the daemon), a 20-generation
  fork-and-exit chain, cross-execution confinement, anchor death/session
  independence, retired-id `ENOEXECUTION`/fd hygiene, retirement-proof ordering,
  unknown ids, protocol failure, and the stdin-EOF watchdog. The v2 additions
  cover attach fencing, inventory across running/retired states, positional
  output, acknowledgement release, readopt replays with a partial UTF-8 sequence
  at the seam, replacement on generation mismatch and `F > H`, retention
  suspension and resume, final-record collection, launcher death with byte-exact
  re-attachment, an attach/detach fd and memory soak, R4 lease expiry retirement
  with a collectable final record, re-attach-within-window preservation under a
  live renewed lease, a stale expiry decision losing to a later claim, live-exit
  output ordering ahead of `exited`, concurrent cold-start launchers bridging
  independently, and cross-version refusal. Copy a trimmed workspace into the
  distro and run `cargo test`; see the W3 harness recipe in the plan.
