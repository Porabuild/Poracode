# `poracode-execd`

Experimental root-scoped Windows ConPTY executor. Protocol v2 multiplexes
executions over a private inherited stdin/stdout pair and retains lifecycle
evidence in an executor-local SQLite store. It is not wire-compatible with the
single-execution v1 helper.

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
rolled-back store. `--hello` reports helper 0.2.0, protocol 2 and its capability
set. On supervisor disconnect, the executor attempts to retire all executions;
unproven outcomes remain unresolved. Re-adoption is not enabled.
Store schema 4 records the Windows session, its logon time, the boot identity,
and durable non-admission rows. Older unreleased stores are rejected because
they cannot establish all required custody evidence. Recovery can retire records from a proven prior boot
or reconcile an accessible job from the same session using captured member
handles and job accounting. A missing job name is not retirement proof: Windows
can remove the name when the last handle closes while members are still
terminating. Same-boot records with a missing job, including `starting` records
and records whose root PID has exited, remain unresolved. Other sessions in the
current boot also remain unresolved without opening or terminating their jobs.
This R2 limitation can leave affected scopes blocked until a later boot provides
proof; repeated same-boot recovery cannot resolve missing-job records.
Inventory is bounded to 4096 retained records and to the protocol frame size;
when either limit is reached, admission fails closed. Records are not pruned
because they are durable absence evidence. An exact non-admission reply follows
the committed row and can be repeated after restart without creating a job.
The saturation flag is durable: once either inventory limit is reached, new
identities receive a generic launch failure before job or process creation while
already-running executions continue. No exact no-admission proof is claimed for
an identity that cannot be recorded. Service-ready requires
`executor-inventory-v2`; the build-time hello remains the R2 baseline.
