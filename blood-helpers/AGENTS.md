# Blood backend

These rules apply to every Blood port of the backend: `blood-helpers/`, `poracode-cli`, `hostdb-writer`, `hostd` and later waves. Builds, evidence and platform details are in [HANDOVER.md](HANDOVER.md).

- **Track upstream workarounds.** When a bug or limitation in the Blood compiler, standard library, FFI, CRT selection or linking needs a workaround here, add a note `upstream/blood/<NNN>-<slug>.md` with a minimal repro or `.patch`, and a row in [upstream/INDEX.md](upstream/INDEX.md). Tag every site with `// UPSTREAM(blood/<slug>): ...`, or `# UPSTREAM(blood/<slug>): ...` in Python and YAML.
- **Review them at every Blood upgrade.** Run each repro on the new version. Remove the workaround, its tags and its note once the repro passes and the note's checklist is done on the affected system.
- **No unaudited Blood crypto or TLS.** Never import `std.crypto`, `pkg/tls`, `pkg/bls`, `pkg/jwt`, `pkg/kzg`, `pkg/merkle` or `pkg/secp256k1`. Use the audited system adapters in `crypto/`, `tls/` and `credstore/`.
- **Keep compiler stores and caches outside the checkout.** Set `BLOOD_DB`, `BLOOD_CACHE_DIR` and `BLOOD_PKG_CACHE` to a scratch directory. The workspace may not contain symlinks.
- **Never touch `blood/`.** The desktop and web clients own it.
- **Prefer CI for Linux and Windows.** When a local VM is needed, use a disposable SwiftVM clone and delete it afterwards. Keep the base machines stopped.
- **Prove each parity mapping.** Before you map a Rust test, a flag or a command to a case in `parity/ledger.json`, break the behavior once and confirm that this case fails. Then restore the code.
- **Match on `IoKind` with care.** A `_` arm hides variants that a new Blood version adds. For example, `EPERM` moved from `Denied` to `NotPermitted` in 0.0.24.
