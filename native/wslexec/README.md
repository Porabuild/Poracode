# poracode-wslexec

Distro-local execution custody for controlled WSL terminal sessions. This is
the W2 binary from `.agents/docs/wsl-plane-plan.md`: a musl-static Linux daemon
spawned inside a WSL distro through `wsl.exe`, owning child processes with
honest retirement custody.

## CLI

- `poracode-wslexec --hello` prints the version line and exits 0.
- `poracode-wslexec --serve-v1` prints the same line as its first stdout line,
  then serves one NDJSON request per stdin line until EOF, unframed garbage,
  or an explicit `shutdown`.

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

stdin EOF, an oversized line, or unframed/non-JSON garbage is host death: the
daemon retires every live execution (SIGKILL subtree and shared escapees, reap,
proof), sweeps any remaining subreaper-family process, flushes briefly, and
exits (0 for EOF, 1 for protocol garbage). The daemon child ignores
SIGHUP/SIGPIPE for its own survival, but children get the default dispositions.
The anchor also ignores them, so it stays alive to mirror the daemon child's
exit unless the relay kills it outright.

There is no durable executor-side state, no re-adoption, no unix socket, and no
output retention in W2. The distro can die at any instant; every design path is
crash-only.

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
  unknown ids, protocol failure, and the stdin-EOF watchdog. Copy a trimmed workspace into the
  distro and run `cargo test`; see the W2 harness recipe in the plan.
