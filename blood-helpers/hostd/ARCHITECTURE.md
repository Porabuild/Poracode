# Wave 4 Architecture: Blood `poracode-hostd`

`blood-helpers/hostd/` ports `native/hostd` (`poracode-hostd`, 986 `.rs` files / 503,706 LOC / 3,662 unit tests / 89 integration tests) to **Blood `0.0.25`**, staged side-by-side in Nightly alongside the shipping Rust `poracode-hostd`. Rust remains the default until full cross-platform qualification is complete.

## Hard Invariants

1. **Zero god files:** Every non-generated `.blood` module targets `<= 300-450` lines with a hard cap of **`<= 650` lines**, enforced by `scripts/verify_hostd.py`.
2. **Never touch `blood/`** (owned by the desktop/web UI clients) and never regress Rust `native/hostd/` or default packaging.
3. **Reuse Waves 1-3B directly:** Compose `blood-helpers/{common,crypto,tls,process}`, `blood-helpers/hostdb-writer` (`hostdb` package), and the 30 Wave 3B runtime packages under `blood-helpers/crates/` without duplicating their code.
4. **Zero unaudited Blood crypto or TLS:** Never import `std.crypto`, `pkg/tls`, `pkg/bls`, `pkg/jwt`, `pkg/kzg`, `pkg/merkle`, or `pkg/secp256k1`. All cryptography and TLS route through audited C/system adapters (see [C/TLS & Crypto Strategy](#ctls--crypto-strategy)).
5. **Strict provider isolation:** Shared `hostd` and supervisor packages contain zero provider names, `kind == "<provider>"` branches, or vendor-specific parsers/constants (`.agents/docs/agent-adapters.md`). Node sidecar (`sidecarEntry.cjs`) remains strictly on-demand (zero Node process at idle).
6. **External caches & zero symlinks:** Blood stores/caches (`BLOOD_DB`, `BLOOD_CACHE_DIR`, `BLOOD_PKG_CACHE`) stay outside the checkout. The workspace contains zero symlinks (`UPSTREAM(blood/workspace-symlinks)`).
7. **Tracked upstream workarounds:** Every Blood compiler/stdlib/FFI/CRT/linker workaround is documented in `blood-helpers/upstream/blood/<NNN>-<slug>.md`, indexed in `blood-helpers/upstream/INDEX.md`, and tagged `// UPSTREAM(blood/<slug>): ...`.
8. **Mutation-verified parity:** Every mapping in `parity/ledger.json` (4,318 obligations) must be broken once to verify the mapped test fails before restoration.

## Package Dependency Graph

```mermaid
flowchart TD
    bin["bin (poracode-hostd, profile-owner, shell-listener)"]
    core["core (hello, cli, custody, settings, secrets, diagnostics)"]
    db["db (adapter over hostdb-writer)"]
    transport["transport (HTTP/1.1, TLS server, auth, events, framed_ipc, static, mdns)"]
    ws["ws (RFC 6455, permessage-deflate, replay, scoping)"]
    http_v3["http_v3 (136 routes, 212 procedures, schema validation)"]
    desktop_ipc["desktop_ipc (v19 framed IPC, db_rpc, service_rpc, desktop_helpers)"]
    relay_client["relay_client (v3 relay link, forward_*)"]
    managed_ssh["managed_ssh (SSH lifecycle, environment_proxy, cross_host)"]
    repositories["repositories (git/worktree, projects, threads, transfer)"]
    device_workspace["device_workspace (device_hub, preview, images, media)"]
    host_admin["host_admin (push, sandbox, registry, managed_*, promotion)"]
    computer_use["computer_use (O(n) 64 KiB stdout reader, MCP bridge)"]
    app_controls["app_controls (MCP catalog, validation, dispatch)"]
    durable["durable (workflows, schedules, recurrence, execd_recovery)"]
    supervisor_host["supervisor_host (native_supervisor on crates/supervisor/**)"]

    shared["Waves 1-3B: common, crypto, tls, process, hostdb, crates/*"]

    bin --> desktop_ipc
    bin --> http_v3
    bin --> supervisor_host
    bin --> durable
    desktop_ipc --> http_v3
    desktop_ipc --> db
    desktop_ipc --> supervisor_host
    http_v3 --> ws
    http_v3 --> app_controls
    http_v3 --> repositories
    http_v3 --> device_workspace
    http_v3 --> managed_ssh
    http_v3 --> relay_client
    http_v3 --> host_admin
    http_v3 --> computer_use
    ws --> transport
    ws --> db
    app_controls --> repositories
    app_controls --> device_workspace
    app_controls --> host_admin
    app_controls --> durable
    app_controls --> supervisor_host
    durable --> supervisor_host
    durable --> repositories
    managed_ssh --> relay_client
    relay_client --> transport
    repositories --> db
    device_workspace --> db
    host_admin --> transport
    host_admin --> db
    computer_use --> core
    supervisor_host --> core
    supervisor_host --> db
    transport --> core
    db --> core
    core --> shared
```

## Domain Package Inventory (16 Packages)

| Package             | Rust Sources Replaced                                                                                                                                                                                                                                                                                                                      | Key Responsibilities                                                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`              | `lib.rs`, `main.rs` (args/signals/drain), `ownership.rs`, `helper_backend.rs`, `settings_authority*`, `secret_keyring.rs`, `managed_secret.rs`, `diagnostics.rs`, `private_file.rs`, `windows_{path,file}.rs`, `lan_address.rs`, `allocator.rs`                                                                                            | `--hello` (exact 39 capabilities, `remoteProtocolVersion: 17`), 116 CLI flags, shared `is_contained_path` boundary helper, `host-root.json`, `desktopId`, settings & privacy authority                                      |
| `db`                | `db*`, `sqlite_ops.rs`, `scrollback.rs`, `queue_spill.rs`, `import_database.rs`, `upgrade_backup.rs`, `command_receipts.rs`, `host_memory*`                                                                                                                                                                                                | In-process adapter over `blood-helpers/hostdb-writer` (`hostdb`), `ownership_namespace.blood` (`.host-v1` sibling locks), WAL/backup/FTS5, atomic settings, runtime gap/notice reads                                        |
| `transport`         | `http.rs`, `http/*`, `auth*`, `events*`, `framed_ipc.rs`, `managed_tls.rs`, `managed_listener*`, `managed_static*`, `managed_upload.rs`, `static_web.rs`, `remote_audit.rs`, `remote_trust.rs`, `mdns.rs`, `socket.rs`                                                                                                                     | Nonblocking HTTP/1.1 (`http_wire`, `ws_wire`), audited TLS server & `--tls-probe-stdio`, atomic scoped pairing/refresh rotation, WS tickets, `EventBus` seq/epoch ring buffer                                               |
| `ws`                | `ws.rs`, `ws/*`, `ws_scoping*`                                                                                                                                                                                                                                                                                                             | RFC 6455 endpoint (`GET /ws`) on shared `ws_wire`, heartbeat, replay/`resync-required`, cross-host read relay runtime                                                                                                       |
| `http_v3`           | `http_v3/*`, `usage_http.rs`, `remote_http_bridge.rs`                                                                                                                                                                                                                                                                                      | 136 routes, 212 procedures, `forward_dispatch`, `/.well-known/{poracode,lightcode}/environment`, `/oauth/token` (rate-limited, scoped), `/v1/agent-event`, `/api/*` (`http_v3_extra_tests`)                                 |
| `desktop_ipc`       | `desktop_ipc/*`, `desktop_remote_access.rs`, `desktop_helpers.rs`, `desktop_crash_ports.rs`                                                                                                                                                                                                                                                | Framed IPC v19 + Rust `--framed-ipc` (`ping`, `db.op`) on TCP + Unix `--fd3`, `db_rpc`, `service_rpc`, media ops                                                                                                            |
| `relay_client`      | `relay_client*`, `relay_binding.rs`, `forward_{registry,auth,http,gateway}*`                                                                                                                                                                                                                                                               | v3 relay host link, non-blocking bounded worker pool (`http_forward.blood`), HKDF-SHA256 + AES-256-GCM channel binding (`lcb1_`), WS mux channels                                                                           |
| `environment_proxy` | `environment_proxy*`, `environment_media_grants.rs`, `forward_{registry,auth,gateway}*`                                                                                                                                                                                                                                                    | Env store projection/redaction, traversal-safe proxy path guards, `forward_gateway.blood` loopback TCP tunnel, WS proxy tunnel                                                                                              |
| `managed_ssh`       | `managed_ssh*`, `standalone_ssh.rs`, `cross_host.rs`, `remote_profile.rs`                                                                                                                                                                                                                                                                  | Generated SSH scripts, `--`-separated argv validation, remote probe/pair/status/launch/bundle, `HostControlServer` (`starting` -> `ready`, `pending_ids`)                                                                   |
| `repositories`      | `repositories/*`, `worktree_location.rs`, `project_commands*`, `project_icons*`, `thread_commands*`, `thread_transfer*`, `thread_title.rs`, `thread_notifications*`, `removals.rs`                                                                                                                                                         | Git/worktree operations, `project_patch.blood`, project & thread CRUD/commands/transfer/icons/notifications                                                                                                                 |
| `device_workspace`  | `device_workspace*`, `device_hub.rs`, `device_launch.rs`, `device_preview.rs`, `dev_servers.rs`, `web_app_launch.rs`, `attachments.rs`, `image_store.rs`, `local_image*`, `child_media.rs`, `packaged_assets.rs`                                                                                                                           | Device workspace/hub/preview, content-addressed attachments, OS-backed image decode/resize/thumb                                                                                                                            |
| `host_admin`        | `host_admin*`, `profile_service.rs`, `helpers.rs`, `runtime_download.rs`, `promotion.rs`, `experiment_guard*`, `push_coordinator*`, `push_gateway.rs`, `managed_{push,auth,audit,routes,settings,pr_watch,supervisor}*`, `web_push.rs`, `mcp_app_sandbox*`, `mcp_private_temp.rs`, `provider_{registry,store}.rs`, `utility_generation.rs` | Host admin, helper probing, runtime download, push gateway/web-push, MCP sandbox, provider registry/store, PR watches                                                                                                       |
| `computer_use`      | `computer_use/*`                                                                                                                                                                                                                                                                                                                           | Persistent NDJSON helper driver & MCP HTTP bridge. **Day-one Wave 2C fix:** `O(n)` incremental newline scan with 64 KiB reads and per-line 64 MiB limit enforced after draining complete lines in each chunk                |
| `app_controls`      | `app_controls/*`                                                                                                                                                                                                                                                                                                                           | Full Poracode MCP app-controls catalog, schema validation, and domain dispatch                                                                                                                                              |
| `durable`           | `durable*`, `execd_recovery*`                                                                                                                                                                                                                                                                                                              | Durable workflows, schedule recurrence & timezone handling, retries, inbox, build identity, executor recovery                                                                                                               |
| `supervisor_host`   | `native_supervisor/*`, `agent_profiles/*`, `supervisor_bridge*`                                                                                                                                                                                                                                                                            | Embedded supervisor layered directly on `blood-helpers/crates/supervisor/**`: sessions, `execd_client`, on-demand `sidecar_host`, strictly isolated `providers/<kind>/`, MCP, forges, git_workspace, crossagent crew, usage |
| `bin`               | `main.rs` (`poracode-hostd`), `bin/poracode-{profile-owner,shell-listener}.rs`                                                                                                                                                                                                                                                             | Thin entrypoints only                                                                                                                                                                                                       |

## C/TLS & Crypto Strategy

Auditing `native/hostd/src/` revealed the exact native cryptographic and TLS primitives required (no Blood crypto/TLS packages allowed):

| Primitive                                                                    | Rust Crate (`native/hostd`)                         | Blood C/System Adapter                                                                                                                                                        |
| ---------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SHA-1 (WS accept), SHA-256, HMAC-SHA256, CSPRNG, constant-time compare       | `aws-lc-rs`, `sha2`, `getrandom`                    | Existing `blood-helpers/crypto` (`oscrypto`: CommonCrypto / OpenSSL 3 / BCrypt)                                                                                               |
| ECDSA P-256 keygen & signing                                                 | `aws-lc-rs::signature`                              | Reuse `blood-helpers/poracode-cli/signing.c` pattern (Security.framework / OpenSSL 3 / BCrypt) + verify                                                                       |
| AES-128-GCM / AES-256-GCM (12-byte & 16-byte nonce), HKDF-SHA256, ECDH P-256 | `aws-lc-rs::{aead,hkdf,agreement}`, `aes-gcm`       | New `hostd/core/aead.c`: CommonCrypto/OpenSSL 3/BCrypt (macOS: note 16-byte GCM IV for Factory v2 credentials requires OpenSSL 3 or CommonCrypto raw GCM, see decision below) |
| TLS **client** (HTTPS, cert pinning, `--tls-probe-stdio`)                    | `ureq`, `rustls`, `tokio-rustls`, `webpki`          | Existing `blood-helpers/tls` (`libcurl`) + `forge-http` + leaf cert SHA-256 fingerprint probe in `tls_adapter.c`                                                              |
| TLS **server** (remote HTTPS listener, WSS, `managed_listener`)              | `rustls::ServerConfig`, `tokio-rustls::TlsAcceptor` | **Decision needed before Phase 1** (see options below)                                                                                                                        |
| Compression (gzip, deflate, brotli)                                          | `flate2`, `brotli`                                  | Existing `hostdb-writer/vendor/zlib` + pinned capability-free `pkg/brotli` (same as `forge-http`)                                                                             |
| Image decode/encode/resize                                                   | `image`, `fast_image_resize`                        | OS-native codecs (mirroring `computer-use-helper`): ImageIO/CoreGraphics on macOS, `libjpeg`/`libpng` on Linux, WIC on Windows                                                |
| SQLite 3.55.0 + FTS5 + backup                                                | `rusqlite`                                          | Existing `blood-helpers/hostdb-writer` (`hostdb`) library                                                                                                                     |

### TLS Server Library Options (Pending Phase 0 Review)

1. **Recommended — Static OpenSSL 3 (`libssl.a` + `libcrypto.a`) across all 3 platforms** in `blood-helpers/hostd/transport/tls_server.c`:
   - Identical audited OpenSSL 3.5.10 stack already built for Linux musl in `scripts/build-blood-helpers.py`.
   - Zero macOS 13.0+ compatibility issues (unlike Apple `Network.framework` which requires ObjC/dispatch loops and has complex nonblocking FD ownership), zero Homebrew dylib leakage when statically linked, supports PEM cert+key loading, SNI, ALPN, TLS 1.2/1.3, leaf SHA-256 fingerprinting, and 16-byte-nonce AES-256-GCM uniformly across macOS/Linux/Windows.
   - Trade-off: increases macOS/Windows build script work to build static OpenSSL 3.5.10 in `scripts/build-blood-helpers.py` (cached in `tmp/blood-deps`) and adds ~1.5-2.5 MiB stripped to `poracode-hostd`.
2. **Alternative — OS-native TLS server (`SecureTransport`/`Network.framework` on macOS, OpenSSL 3 on Linux, Schannel on Windows)**:
   - Avoids building OpenSSL 3 on macOS/Windows, smaller binary.
   - Trade-off: `SecureTransport` is deprecated on macOS 13+ (and warns/lacks TLS 1.3), `Network.framework` cannot easily wrap an accepted raw TCP FD without handing ownership to dispatch queues, Schannel server-side PEM private key import requires PKCS#12/CertStore marshaling (delicate on Windows headless accounts), and 16-byte-nonce AES-GCM still needs a separate path.

## Concurrency & Memory Bounds

- **Threading model:** `std.tasks.PoolTasks` with bounded connection slots (`MAX_HANDLERS = 128`, `MAX_IDLE_HTTP = 16`, `MAX_WS_HANDLERS = 64`), matching Rust `http.rs` backpressure invariants.
- **Buffer bounds:** `MAX_HEAD_BYTES = 128 KiB`, `MAX_BODY_BYTES = 1 MiB` (16 MiB for `/api/memory/sync`), `MAX_MESSAGE_BYTES = 16 MiB` WS frames, `REQUEST_READ_DEADLINE = 15s`, `UPLOAD_READ_DEADLINE = 300s`, `REFUSED_DRAIN_DEADLINE = 2s`.
- **`computer_use` stdout reader (Wave 2C fix):** 64 KiB read chunks, `scan_offset` tracks the last scanned byte so each byte is visited at most once (`O(n)`), complete `\n`-delimited lines are drained before checking the 64 MiB incomplete-line limit.
- **Windows bare-program resolution (Wave 3B fix):** Closed in `blood-helpers/crates/supervisor/child/` before Phase 1 completes, plus explicit absolute-path resolution in `supervisor_host`.

## Workspace Staging & Build

Blood `0.0.25` requires all workspace members under a single root with zero symlinks (`UPSTREAM(blood/workspace-symlinks)`). `scripts/workspace.py` stages a link-free workspace in a disposable scratch directory outside the checkout containing:

- `common`, `crypto`, `tls`, `process` (`blood-helpers/*`)
- `hostdb-writer` (`blood-helpers/hostdb-writer`, with SQLite 3.55.0 + zlib prepared)
- All 30 Wave 3B runtime packages from `blood-helpers/crates/` (excluding `probe`, `contracts`, `bench`; copying `execd/regex_*.blood` into `terminal` and `execd/{win.h,child.h,argv_windows.c}` into `supervisor/child`)
- All `blood-helpers/hostd/*` domain packages
- Generated `hostd_generated` package (`scripts/codegen.py --out <stage>/hostd/generated`, mirroring `native/hostd/build.rs` into `$OUT_DIR`)

## Known Risks / Open Decisions

1. **TLS server + AEAD library choice (resolved):** Option 1 locked — static OpenSSL 3.5.10 uniformly across macOS/Linux/Windows (`core/aead.c` + `transport/tls_server.c`). Local macOS dev links statically against `/opt/homebrew/opt/openssl@3/lib/lib{ssl,crypto}.a`.
2. **`hostdb-writer` library import:** Confirm in Phase 1 whether Blood `0.0.25` allows `hostd/db` to depend directly on `hostdb` while `hostdb-writer/package.blood` declares `entry: "hostdb.main"`.
3. **`hostd` scale (503k LOC / 3,662 tests):** Porting 100% of `native/hostd` to Blood with mutation-verified parity across all 4,318 obligations is a very large multi-session undertaking; incremental vertical commits + continuously updated `HANDOVER.md` + `parity/ledger.json` ensure clean resumability across sessions.
