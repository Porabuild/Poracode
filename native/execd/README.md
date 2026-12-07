# `poracode-execd`

Experimental, single-lease Windows ConPTY executor. Windows desktop and server
artifacts stage it, but controlled PTYs use it only when the private
`PORACODE_CONTROLLED_WINDOWS_EXECD=1` opt-in is set. The optional
`PORACODE_CONTROLLED_WINDOWS_EXECD_PATH` selects an explicit development/test
executable; otherwise admission uses the staged host target. A missing or invalid
staged artifact falls back to the validated legacy path before executor startup.
After startup begins, failure does not retry through the legacy backend.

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

Publication uses an exclusive pending manifest; interrupted publication remains
unusable until inspected. The `--hello` handshake and private `--serve` protocol
are version 1. Supervisor disconnect retires the execution; durable recovery is
not implemented.
