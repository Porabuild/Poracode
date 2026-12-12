# `poracode-hostd`

Standalone host control plane for Poracode. One process owns a host data root
at a time: it takes the exclusive owner lease and data fence, opens and
migrates the embedded `state.sqlite` through `poracode-hostdb-writer`, mints
and verifies remote-access credentials (`remote-access-auth.json`), and serves
the loopback ops HTTP/WebSocket surface plus the optional static web root.

`poracode-hostd --hello` prints the fixed JSON handshake (helper and protocol
versions, platform, architecture, and capability list). `poracode-hostd --serve
--root <dir>` prints one ready JSON line (`--mint-pairing-token` adds a
one-time pairing credential) and serves until SIGTERM/SIGINT or, with
`--exit-on-stdin-eof`, stdin EOF. Optional flags attach the native helpers
(`--hostdb-writer`, `--execd`, `--mcp-relay`, `--credstore`), an explicit
database path (`--database`), the web/PWA root (`--web-root`), the
loopback framed JSON IPC listener (`--framed-ipc`, reported as `framedIpc` in
the ready line), and the loopback agent-event hook ingress (`--hook-ingress`
with `--hook-secret`/`PORACODE_HOSTD_HOOK_SECRET`, reported as `hookIngress`).
The health,
metrics, remote-auth, WebSocket, read, and mutation endpoints are documented in
`src/http.rs`.

Build and test from this crate directory so `.cargo/config.toml` supplies the
MSVC static-CRT flags:

```
cargo build -p poracode-hostd --locked
cargo test -p poracode-hostd --locked
cargo clippy -p poracode-hostd --all-targets --all-features --locked -- -D warnings
```

`deny.toml` is the workspace dependency/license policy for `cargo deny check`.
