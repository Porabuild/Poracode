# `poracode-execd`

Experimental root-scoped Windows ConPTY executor. Protocol v4 multiplexes
executions over a private inherited stdin/stdout pair and retains lifecycle
evidence in an executor-local SQLite store. It is not wire-compatible with
the single-execution v1 helper or the pre-continuity v2/v3 daemons.

`node scripts/prepare-execd.mjs` builds the Windows host target first and attempts
the other Windows architecture; `--host-only` builds only the host. The host
binary must pass an exact, five-second `--hello` handshake. A cross-compiled
binary is checked for file custody, bounded size, digest, and the expected
Windows GUI PE architecture, but is not executed or natively qualified on the
build host. The manifest's helper and protocol versions declare the expected
contract for all entries; they are not per-target native qualification evidence.
Packaging requires each selected target to be present and structurally valid.
On the selected runtime, the executor's bounded version, capability and identity
`ready` handshake precedes the start request. Native testing on each target is
still required to qualify its behavior.

`--serve <service-nonce> <root-id> <create|open> <store-directory>` explicitly
distinguishes first initialization from opening an existing store. The host
must remember the store identity and admission witness and reject a missing or
rolled-back store. `--hello` reports helper 0.4.0, protocol 4 and its capability
set, including `stream-writeback-v1`.

Re-adoption is enabled: after a supervisor restart the host reconciles the
executor inventory, and live orphaned executions are re-adopted under rotated
leases when process identity, custody evidence, and the unexpired lease all
prove out. Executions record exit-driven retirement internally; when output
remains unacknowledged at exit, the executor retains a final record (byte
range and exit code) that the host collects through `collect-final` and
releases through acknowledgement.

Stream write-back continuity (v4) retains every unacknowledged output byte
from birth, suspending ConPTY reads at budget capacity instead of dropping
data. The host commits its durable high-water with each scrollback write and
acknowledges loss-tolerantly; re-adoption carries that high-water and the
executor replays exactly the bytes the host does not durably have, preserving
the stream generation when retention covers the high-water and replacing it
with the same honest replay otherwise. See
`.agents/docs/execd-r4-protocol.md` and `.agents/docs/execd-r5-protocol.md`.

The store records the Windows session, its logon time, the boot identity,
and durable non-admission rows. Older unreleased stores are rejected because
they cannot establish all required custody evidence. Recovery can retire records from a proven prior boot
or reconcile an accessible job from the same session using captured member
handles and job accounting. A missing job name is not retirement proof: Windows
can remove the name when the last handle closes while members are still
terminating. Same-boot records with a missing job, including `starting` records
and records whose root PID has exited, remain unresolved. Other sessions in the
current boot also remain unresolved without opening or terminating their jobs.
This limitation can leave affected scopes blocked until a later boot provides
proof; repeated same-boot recovery cannot resolve missing-job records.
Inventory is bounded to 4096 retained records and to the protocol frame size;
when either limit is reached, admission fails closed. Records are not pruned
because they are durable absence evidence. An exact non-admission reply follows
the committed row and can be repeated after restart without creating a job.
The saturation flag is durable: once either inventory limit is reached, new
identities receive a generic launch failure before job or process creation while
already-running executions continue. No exact no-admission proof is claimed for
an identity that cannot be recorded.
