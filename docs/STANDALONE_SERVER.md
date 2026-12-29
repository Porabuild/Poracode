# Standalone server: run, install, operate

The standalone server is the native `poracode` CLI and the Rust host
(`poracode-hostd`). It owns one Poracode profile outside any Electron checkout,
and serves the remote API and the bundled web client. The CLI needs no Node.js.
Only agents that are JavaScript need it on the machine (§2). This runbook is the
contract for **choosing a mode, installing the release artifact, running it as a
service, and operating it**: configuration, services, stop semantics,
diagnostics, backup, and upgrades. Platform support and qualification status are
in §10.

Ownership foundations (lease, data-root layout, credential custody) are
described in [HOST_OWNERSHIP.md](./HOST_OWNERSHIP.md); the remote/relay client
story is in [REMOTE_ARCHITECTURE.md](./REMOTE_ARCHITECTURE.md).

## 1. Ways to run it

| Mode                        | Use it for                                                                         | Section |
| --------------------------- | ---------------------------------------------------------------------------------- | ------- |
| One-line installer          | quickest install; self-contained archive with the native CLI, no npm or compiler   | §2.1    |
| `npx` launcher (`poracode`) | try without installing; version-pinned self-contained runtime                      | §2.2    |
| Service on an install       | supported production deployment; immutable release directories, verified upgrades  | §3–§4   |
| Container image             | container hosts; built from the Linux tarball, no compiler                         | §5      |
| Development checkout        | working on the server source inside the repository; **not** a supported deployment | §6      |

Every mode binds the remote listener to `127.0.0.1` unless you explicitly
configure a wider bind **and** satisfy its security gate (§4.3). Writable state
never lives in an install prefix: `PORACODE_BASE_DIR` selects the profile
namespace and the server owns its `<namespace>.host-v1` root (§3.1).

## 2. Install the CLI

Every release publishes one **self-contained archive** per target:
`poracode-<version>-<target>.tar.gz` (`.zip` for Windows) for `darwin-arm64`,
`darwin-x64`, `linux-x64`, `linux-arm64` and `win32-x64`, plus `SHA256SUMS`.
Each archive is the qualified server tarball (§3.1) with the native CLI added as
`bin/poracode` and a `standalone.json` marker (format 2). It ships no Node.js and
no `node_modules`. `scripts/build-standalone-archive.mjs` derives it from the
exact qualified tarball on a native runner for each target; the release workflow
then qualifies it with no host Node on `PATH`, and `standalone-<target>.json`
records its provenance. Installing it needs no Node, npm, registry access or
compiler. musl Linux is not published.

The CLI runs on macOS 13 or later, on Linux x64 and arm64, and on Windows x64.
On Windows for ARM the x64 program runs emulated.

Every command runs in `bin/poracode`. Node.js 24.10 or later is needed only on a
machine that runs agents through a Node SDK, such as Claude. The server uses
`node` from its `PATH`, or the program named by `PORACODE_NODE_PATH`. That
variable has no effect on the CLI.

### 2.1 One-line installer

```sh
curl -fsSL https://poracode.com/install.sh | sh   # macOS, Linux (glibc)
irm https://poracode.com/install.ps1 | iex        # Windows PowerShell 5.1+
```

The CLI is a static program on Linux, but the program that runs terminals needs
glibc, so the installer refuses musl systems.

Stable releases before 2.0.0 do not include these archives; until a 2.x stable
release is out, install the nightly train:
`curl -fsSL https://poracode.com/install.sh | PORACODE_CHANNEL=nightly sh`
(PowerShell: `$env:PORACODE_CHANNEL = 'nightly'; irm https://poracode.com/install.ps1 | iex`).
`PORACODE_VERSION` pins a release. The npm launcher is already published:
`npx poracode@nightly` runs the nightly train without installing, and
`npx poracode@latest` will once a 2.x stable release is out (Node.js 20.11 or
newer, for `npx` only).

The scripts (served from `website/public/` and attached to every release)
resolve the release, download `SHA256SUMS` and the archive for this machine,
verify the checksum, refuse absolute, parent and link entries, extract into a
staging directory, confirm the archive's target and that its launcher reports
the expected version, and only then publish it. The install uses the §3.1
prefix layout, so `poracode service` (§7.2) and `poracode upgrade` (§9) manage
it: `<prefix>/releases/<version>` with `<prefix>/current` (a junction on
Windows) pointing at the active one. The default prefix is `~/.local/share/poracode/server`
(`%LOCALAPPDATA%\Poracode\server` on Windows). Re-running the installer
switches versions; earlier releases are kept. With a background service, use
`poracode update` instead: the installer does not move a running server.

| Variable                    | Meaning                                                           |
| --------------------------- | ----------------------------------------------------------------- |
| `PORACODE_CHANNEL`          | `stable` (default) or `nightly`                                   |
| `PORACODE_VERSION`          | exact version to install (overrides the channel)                  |
| `PORACODE_INSTALL_DIR`      | install prefix                                                    |
| `PORACODE_BIN_DIR`          | command directory (`~/.local/bin`; `%LOCALAPPDATA%\Poracode\bin`) |
| `PORACODE_RELEASE_BASE_URL` | mirror for `releases/download`                                    |
| `PORACODE_NO_MODIFY_PATH=1` | never edit shell startup files or the user `PATH`                 |
| `PORACODE_NO_TUI=1`         | skip the terminal UI download; the first `poracode` downloads it  |

On macOS and Linux the command is a link to `<prefix>/current/bin/poracode`; on
Windows a `poracode.cmd` shim calls `<prefix>\current\bin\poracode.cmd`. An
existing `poracode` the installer does not own (for example the desktop app's
registered command or an npm installation) is never replaced; the script prints
the command to run instead. When the command directory is not on `PATH`, the
POSIX script appends the same `PATH` line the desktop app writes (zsh, bash or
fish), and the PowerShell script appends the directory to the user `PATH`,
preserving the registry value type. Profile data lives outside the prefix and is
never touched. An x64 shell under Rosetta still installs the Apple silicon build.

`poracode update [VERSION] [--channel stable|nightly]` updates such an install:
it resolves the release (the channel defaults to the installed train), verifies
the archive against `SHA256SUMS`, and either installs it beside the previous
release and moves `current` (nothing running), or hands it to `upgrade` (§9)
when a server owns the profile or a background service is registered, so the
drain, candidate admission and rollback rules apply. The side-by-side path
keeps the previous release for a manual rollback and removes older
self-contained releases (a release still in use is left in place); the
`upgrade` path keeps every release. `update` never changes the channel of an
install: install the other channel in a separate prefix.

`poracode up [--tailnet | --lan | --local-only] [--relay-url URL]` makes such an
install reachable from other devices in one step and keeps its server running
as a background service. Without a choice it asks how other devices should
reach this machine — Tailscale (`--tailnet`), the local network over HTTPS
with a self-signed certificate that it creates itself (`--lan`; never
plaintext), or this machine only (`--local-only`) — and a script that names
nothing when nothing is saved fails with the flag list. Later runs keep the
saved choice; `--relay-url` also registers a relay. It then installs and starts
the background service (§7.2), restarting it only when a setting changed —
asking first in a terminal, because a restart stops running agent turns. In an
interactive terminal it waits for the service and shows a pairing QR code and
link, exactly as `poracode pairings create --qr` does, unless only this machine
can connect; `--no-pair` skips that, and non-interactive runs never create a
grant. `--no-service` only saves the settings. From an npm (`npx`) or
package-manager install, `up` uses the shared install prefix. If it does not
yet contain a release, `up` downloads and verifies the running version before
registering the service. A newer installed release is never downgraded.

`--base-dir PATH` or `PORACODE_BASE_DIR` selects the profile for every command.
Without either, a command uses the profile that this install's background
service serves, else `~/.poracode` for Stable and `~/.poracode-nightly` for
Nightly. A command that changes something refuses the default profile of the
other channel. Nightly never copies the stable profile. Remote-access settings
and pairing grants belong to one profile; run `poracode up` for each profile
that other devices should reach.

The CLI does not take over a service that an older CLI registered
(`service-registration.json` in the prefix), nor an old install in
`~/.poracode/server`. Remove the service with the release that registered it
first. Then install this release and run `poracode up` or
`poracode service install`. The profile is kept.

`poracode uninstall --yes` removes the prefix and the command link the
installer created. It keeps profile data and `PATH` entries. Stop and remove the
background service first (§7.2); `uninstall` refuses while it is registered or
while a server for the profile runs. Update and uninstall refuse in the desktop
app's bundled CLI, which updates with the desktop app.

### 2.2 npx launcher (`poracode`)

`packages/poracode-cli` is a small publishable package with a `poracode` bin. It
contains no server code and no native modules: it resolves the self-contained
archive pinned to its own version in `runtime-manifest.json` (format 2), downloads
it from the matching GitHub release, verifies its sha256, installs it atomically
into a versioned cache through the archive's own installer, and then hands the
terminal to the archive's `bin/poracode`. Only the launcher itself needs Node.js
(20.11 or newer). A format-1 manifest (the npm-installed tarball, run on the host
Node) is still read.

```sh
npx poracode@<version>                 # TUI in a terminal
npx poracode@<version> tui [DIRECTORY] # explicitly open the TUI
npx poracode@<version> -p "PROMPT"     # one-shot prompt
npx poracode@<version> serve           # server only; no browser opening
npx poracode@<version> serve --open    # server + explicitly open the web app
npx poracode@<version> pair --json     # request a pairing URL
npx poracode@<version> doctor --json   # read-only diagnostics
npx poracode@<version> --version
```

To keep the command installed, use `npm install --global poracode@<version>`,
then `poracode` opens the TUI when both stdin and stdout are terminals. Scripts
name a command, such as `poracode serve`. Use `poracode serve --open` for the web
app. This does not install the Electron desktop app or a background service.

The TUI and `-p`/`--print` use the existing profile and provider runtime. If no
owner is running, they start a detached `serve` process and wait for its local
control endpoint. The owner remains running after the TUI exits; use
`poracode stop` with the same `--base-dir` to stop it. `-p` prints the
final assistant output; `--format json` streams the existing controlled-run
NDJSON. Provider, model, and effort default from the matching TUI selection in
`<profile>/tui/last-model.json`; if no saved model applies for the provider, the
first model from run options is used. Approval and sandbox values use a matching
saved TUI selection; if absent, `-p` lists the advertised choices and requires
explicit flags. It never chooses the first approval or sandbox option, and no
permission is automatically approved. Packaged builds download the TUI binary for
their platform on first use, verify its size and SHA-256 against the manifest
staged in the install, and cache it in the user cache; `PORACODE_TUI_BIN`
overrides. When no TUI binary is available a bare `poracode` falls back to the server + web app, while
`poracode tui` reports the error.

The TUI saves one session per profile in `<profile>/tui/session.json` and
reuses it on every launch (concurrent TUIs share it); if the host rejects it,
the CLI pairs once, relaunches, and revokes only that exact previous session.
`clients list` and `clients revoke SESSION_ID` still manage entries. Pairing
credentials remain separate from provider logins.

- Pin the version (`poracode@<version>`). There is no mutable `latest` runtime
  URL and no unverified download path.
- The cache lives beside the install prefix at `<storage root>/runtime-cache/<version>/<target>`,
  separate from all profiles. A verified install is reused without network
  access; `PORACODE_RUNTIME_CACHE_DIR` overrides the cache root.
- A missing target, a checksum mismatch, or an unreachable release fails with an
  actionable error. Targets present in the package's manifest are the published
  ones; anything else fails closed.
- `PORACODE_SERVER_TARBALL` plus `PORACODE_SERVER_TARBALL_SHA256` install a
  local, verified tarball instead of downloading (air-gapped or pre-release
  use). `PORACODE_RUNTIME_TARGET` overrides target detection only for
  qualification.
- All arguments are forwarded to the pinned runtime, so `serve`, `pair`,
  `status`, `doctor`, `backup`, `init-tls`, `upgrade`, `tui`, and `-p` behave
  exactly as documented below. The launcher also exports `PORACODE_APP_VERSION`
  for the pinned artifact version.

From a checkout with current tags, run
`node scripts/resolve-release-version.mjs --check-stable` to check the next
stable version and its entry in `website/public/changelog.json`. Append an
explicit version to check an override. This is the same read-only check the
stable workflow runs before building. Nightly only resolves the base version.

Before making a release public, both workflows compare every draft upload
against the local SHA-256 checksums, including the checksum file itself.
With `NPM_PUBLISH_ENABLED=true` and the trusted publisher configured (see §10),
they then dispatch `publish-npm.yml` for the qualified launcher. Stable uses
`latest` and nightly uses `nightly`. The parent job waits for the public npm
tag, verifies the downloaded package's SHA-512 integrity, and compares its
runtime manifest with the GitHub release. If propagation times out, rerun the
parent npm job to recheck the successful publisher's result.

### 2.3 Desktop-bundled entry

Windows, macOS, and Linux packaging also stages a command under
`<desktop-resources>/desktop-cli/`: `poracode.cmd` on Windows, `poracode` on macOS
and Linux, and `poracode-next[.cmd]` for Nightly. It is a small launcher for the
same native CLI at `<desktop-resources>/cli/<target>/`, so it needs no Node/npm
installation and no runtime download. It uses the web client and the resources
of the app. Agents that are JavaScript run in the app's Electron runtime in Node
mode.

`desktop-cli/manifest.json` (format 2) names the channel, the app version, the
app's executable and the program. Registration checks it, the launcher bytes and
the selected executable, and refuses a package that is incomplete, changed or
from the future. `--base-dir` and explicit resource overrides keep their usual
meaning, and a running owner is never stopped or replaced implicitly. `up`,
`update`, `upgrade`, `uninstall` and the `service` commands other than
`service status` refuse: the app runs its own server and updates itself. Install
the standalone CLI for a separate background service.

The macOS and Linux apps attempt command registration after successful packaged startup,
including attached mode. It reads the user's interactive login shell `PATH`,
preserves existing commands (including npm installations), and keeps
Stable/Nightly ownership separate. If no suitable writable directory exists,
it creates `~/.local/bin` and appends PATH setup to the current shell's startup
configuration (zsh, bash, or fish), preserving existing settings. A new terminal
loads that setup; no elevation is needed. Linux packages use a separate
`poracode-desktop` / `poracode-nightly-desktop` executable for the GUI. AppImage
commands use a durable launcher that reopens the original image and discovers
its fresh mount, so closing the desktop or updating in place does not break the CLI.
AppImage artifacts keep a versionless filename so the updater replaces that same image.
If registration is unavailable, the startup log gives the exact
bundled command path. Dev, CI, CDP and custom-profile launches skip registration.

Windows NSIS source registers the desktop command directory in the installing
account's user `PATH`; existing entries keep precedence, including an earlier npm
command. It preserves the raw `REG_SZ`/`REG_EXPAND_SZ` value and records whether it
actually added the entry. Same-prefix updates retain registration while replacing
the app. Ordinary uninstall removes only a confirmed matching entry added by that
installation; a pre-existing entry is preserved. Oversized values, ambiguous or
future/partial metadata, another account/prefix, directory aliases and changed
launcher bytes refuse registration cleanup and leave evidence in
`HKCU\Software\Poracode\DesktopCli\<channel>`. All-users installs skip this
per-user binding. No PowerShell, command shell, extra helper or server is launched
by this registration hook.

The Windows installer source also replaces automatic process termination with a
read-only check of the selected physical installation directory. An observed running desktop or
bundled CLI runtime refuses replacement: quit the desktop or explicitly stop the
server with its exact profile, then retry. This check is not an atomic admission
fence against a concurrent new launch; update/launch races and older installer
interactions still require qualification and containment before release.

This packaging/registration path is source-prepared. Windows installer
compilation/native qualification, update-lifetime qualification and a desktop
registration status/repair surface are incomplete.

### 2.4 SSH machines

Settings → Environments installs the same server on an SSH machine, from any
client and any host. The first connection picks the published archive for that
machine (`linux-x64`, `linux-arm64`, `darwin-x64` or `darwin-arm64`), and the
machine downloads it itself. A machine that cannot reach GitHub receives the
archive from the host over SSH instead. Both ways accept only the bytes listed
in the release's `SHA256SUMS`, which the host reads over its own connection.

- A new environment gets the version of the host that connects. It keeps that
  version until you upgrade the environment. The server lives under
  `~/.poracode/ssh/runtime/` and needs `tar`, plus `curl` or `wget` for the
  direct download.
- `PORACODE_RELEASE_BASE_URL` on the host selects a mirror.
- Windows machines and musl-based Linux (such as Alpine) are not supported.
- Agents that run through a Node SDK, such as Claude, need Node.js 24.10 or
  later on that machine. Other agents only need their own command.
- Development builds have no published archive. They send their own staged
  runtime, which must include a `poracode-hostd` for the machine's system.

## 3. Release artifact service prefix

Each server artifact is a tarball (`poracode-server-<v>-<target>.tar.gz`)
assembled once by the release workflow for its machine family. The same bytes
are qualified and promoted, and the self-contained archive (§2), the container
image (§5) and the runtime that Poracode installs on SSH machines (§2.4) come
from it. Installs never rebuild or patch the artifact by hand.

### 3.1 Artifact layout contract (v1)

`SERVER_INSTALL_LAYOUT_VERSION = 1` (`src/server/serverInstallLayout.ts`).
An install prefix separates **code**, **read-only resources**, and **data**, and
holds one immutable release directory per version plus a `current` symlink:

```
<prefix>/                          install prefix (e.g. /opt/poracode)
├── releases/<id>/                 one immutable installed release
│   ├── bin/poracode               the native CLI (self-contained archive);
│   │                              bin/poracode.exe and poracode.cmd on Windows
│   ├── standalone.json            format-2 marker (self-contained archive)
│   ├── package.json               "poracode-server", private, engines node>=26.13,
│   │                              dependencies pinned to the exact runtime closure
│   ├── npm-shrinkwrap.json        frozen transitive dependency closure
│   ├── lib/                       built CommonJS bundles for the release (immutable)
│   │   ├── sidecarEntry.cjs       runs the agents that are JavaScript
│   │   ├── server.cjs             starts the host for SSH and older releases; not a command
│   │   ├── *.cjs / *.mjs          shared chunks and worker entries
│   │   ├── node_modules/          the SDK files the Node sidecar loads at run time
│   │   └── *.ssh-runtime-manifest.json   build declarations the assembly unions
│   ├── resources/                 native binaries and read-only assets
│   │   ├── hostd/ and other helpers      one directory per target
│   │   ├── cli/                   the CLI per target (server tarball only)
│   │   ├── wsl-helpers/           required (SSH capability)
│   │   ├── agent-plugins/         required (SSH capability)
│   │   ├── computer-use-helper/   required (computer-use capability)
│   │   ├── skills/                optional (absent = feature simply unavailable)
│   │   └── plugins/               optional
│   ├── renderer/                  bundled web client served at the same origin
│   ├── native-overlay/            verified overlay manifest (§3.4)
│   ├── scripts/                   install-server-prefix.mjs, server-release-install.mjs,
│   │                              server-native-overlay.mjs, server-host-tools.mjs
│   ├── packaging/systemd/         poracode-server.service (shipped unit, §4.1)
│   ├── Dockerfile                 container recipe built from this layout
│   └── LICENSE
├── current -> releases/<id>       what services and upgrades target
├── backups/                       copies made before a data migration (§9)
└── upgrade-journal.json           state of the last upgrade (§9)
```

`lib/` contents are exactly the files declared by the
`*.ssh-runtime-manifest.json` build declarations (hash- and byte-verified
during assembly) plus the files listed in `SIDECAR_RUNTIME_PACKAGES`
(`scripts/assemble-server-tarball.mjs`), and `package.json` pins every runtime dependency to the
version installed in the packaging checkout. Assembly also writes
`server-artifact.json` next to the tarball: version, source revision, platform,
targets, dependency pins, native-overlay targets, web-client identity, and the
tarball sha256. That file is the provenance record installers and qualification
compare against.

**Data never lives in the prefix.** All writable state is under the profile
namespace selected by `PORACODE_BASE_DIR` — the owned `<namespace>.host-v1`
root, the sibling `.host-owner.sqlite` lease, and `.client-v1` device state (see
HOST_OWNERSHIP.md for the versioned sibling layout). Treat the release
directories as read-only after install.

#### Resource resolution

The CLI looks for its helper programs in `resources/<helper>/<target>/` of its own
release. `PORACODE_<HELPER>_BIN` names another file for one helper; `doctor` lists
the helpers and their paths. It serves the web client from `renderer/`, or from
`PORACODE_WEB_ROOT`.

`PORACODE_WSL_HELPERS_DIR`, `PORACODE_COMPUTER_USE_HELPER_ROOT`,
`PORACODE_BUNDLED_SKILLS_DIR` and `PORACODE_BUNDLED_PLUGINS_DIR` name another
directory for a resource and win over the release. A shell spawned from inside a
Poracode desktop app can inherit them, and a server started by hand would then
use the assets of that app. Unset them before manual runs; services have their
own environment and are unaffected.

### 3.2 Build and assemble (release machine, inside the checkout)

The release workflow (`.github/workflows/_server-artifact.yml`) follows this recipe
per machine family. It does not build the CLI there: it takes the signed programs of
the same run with `prepare-cli.mjs --from-archives <dir>`.

```sh
bun install --frozen-lockfile --ignore-scripts && node node_modules/bun/install.js
bun run codex-protocol:gen
bun run build:web                          # builds the web client and dist/main
node scripts/prepare-server-native.mjs --require-target <target>  # repeat per target
bun run prepare:package-assets             # wsl-helpers + agent-plugins + native helpers
bun run prepare:computer-use-helper
node scripts/prepare-cli.mjs               # builds the CLI; needs the Blood toolchain
node scripts/prepare-relay.mjs --host-only --require
node scripts/assemble-server-tarball.mjs --target <target>
ls -lh dist/poracode-server-*.tar.gz dist/server-artifact.json
```

On Windows, `build:electron` prepares the native PTY owner before capturing the
runtime declaration. The build machine needs Rust and the MSVC toolchain;
installed servers consume the verified binary without a compiler. Repeated
asset preparation reuses matching bytes. Partial, future or changed cached
artifacts are preserved and refused. Every advertised Windows target must have
its matching PTY owner; the assembler does not substitute another architecture.

`--require-target` fails the build when the overlay manifest does not cover an
advertised target. Linux arm64 helpers are cross-built in CI. The tarball
contains **no `node_modules`** besides the SDK files of the sidecar in `lib/`: the
frozen `npm-shrinkwrap.json` makes a target-side install compiler-free. The staged
tree also ships the thin prefix installer (`scripts/install-server-prefix.mjs`
plus its imports) and the unit at `packaging/systemd/poracode-server.service`.
`--api-only` assembles without `renderer/` for an explicit API-only deployment;
the entry page is then the pairing page rather than the web client, and the
default artifact serves the bundled client.

### 3.3 Install on the target host

Use the one-line installer (§2.1). It needs `tar`, `curl` or `wget`, and
`sha256sum` or `shasum`. It needs no Node, npm, compiler or checkout. For a
system-wide prefix:

```sh
curl -fsSL https://poracode.com/install.sh |
  sudo env PORACODE_INSTALL_DIR=/opt/poracode PORACODE_BIN_DIR=/usr/local/bin PORACODE_NO_TUI=1 sh
poracode doctor
```

Without access to GitHub, serve the release files from a mirror and set
`PORACODE_RELEASE_BASE_URL` and `PORACODE_VERSION`. The mirror needs
`v<version>/SHA256SUMS` and the archive beside it.

`doctor` exits non-zero on any `error` check and names the problem.

The server tarball itself is not an install for users. Qualification installs it
with the shipped `scripts/install-server-prefix.mjs`, and the container image
repeats its steps. They need Node.js >= 26.13, `npm` and `tar`
(`scripts/server-release-install.mjs`):

1. validate every archive entry (relative, no `..`, no links) and extract
   safely;
2. `npm install --omit=dev --ignore-scripts --no-audit --no-fund` against
   `npm-shrinkwrap.json` (no package install script ever runs);
3. apply the verified `native-overlay/` manifest for this host's platform-arch;
4. point `<prefix>/current` at the new `<prefix>/releases/<id>`.

A self-contained archive has nothing left to install, so steps 2 and 3 are
skipped for it.

#### Windows (win32-x64)

Use the PowerShell installer (§2.1), then `poracode up` or
`poracode service install`. `<prefix>\current` is a directory junction (no
elevation or Developer Mode needed). Extraction uses `tar.exe` from
`%SystemRoot%\System32` (bsdtar, present on Windows 10 1803+ and Windows 11). Git
for Windows' GNU tar is not used: it reads `C:\x.tar.gz` as `host:file`.

Stop a running server with `poracode stop`: Windows has no graceful process
signal, so this authenticated host-control request is the supported stop (see
§4.4). Do not use `taskkill` or `Stop-Process`, which terminate without draining
or releasing the owner lease.

Notes:

- **Profile sharing.** The Poracode desktop app and the standalone server on
  the same Windows account use one owner-leased profile; only one process owns
  it at a time. Point the server at a separate `PORACODE_BASE_DIR` if the
  desktop app runs on the same machine.
- **WSL port clashes.** The default remote-access port is shared by a server
  started inside WSL. With WSL mirrored networking, or a WSL server forwarded to
  localhost, two servers cannot bind the same port; set
  `PORACODE_REMOTE_ACCESS_PORT` on one of them.
- **Path length.** Keep the prefix short; release members can approach the
  260-character limit without `LongPathsEnabled`.
- The owner-only permission model on Windows is enforced with ACLs on secret and
  state files.

### 3.4 Native closure

The host and its helpers are Rust binaries under `resources/`, one directory per
target; SQLite is compiled into them. There are no Node native modules. The
`native-overlay/` manifest still records the covered targets. glibc and musl
Linux are distinct target keys (`linux-*` vs `linuxmusl-*`).

## 4. systemd / launchd service

`poracode service install` registers and starts a background service for your own
account on macOS, Linux and Windows (§7.2). Prefer it. It writes its own
definition, so there is no unit or plist to maintain, and `update` and `upgrade`
know it. Use the unit below only for a server that runs under its own Linux
account and starts at boot, without a login.

### 4.1 Shipped systemd unit

The release ships the unit at `packaging/systemd/poracode-server.service`.
It binds loopback by default and starts the `current` release:

```ini
# /etc/systemd/system/poracode-server.service
[Unit]
Description=Poracode standalone server
Documentation=https://github.com/poracode/poracode
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=poracode
Group=poracode
Environment=PORACODE_BASE_DIR=/var/lib/poracode/profile
Environment=PORACODE_REMOTE_ACCESS_HOST=127.0.0.1
Environment=PORACODE_REMOTE_ACCESS_PORT=49152
EnvironmentFile=-/etc/poracode/server.env
ExecStart=/opt/poracode/current/bin/poracode serve
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=90
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/poracode

[Install]
WantedBy=multi-user.target
```

Install it as a dedicated service user (CI verifies the unit with
`systemd-analyze verify`):

```sh
useradd --system --home-dir /var/lib/poracode --create-home --shell /usr/sbin/nologin poracode
install -d -m 0755 /etc/poracode
install -m 0644 /opt/poracode/current/packaging/systemd/poracode-server.service \
  /etc/systemd/system/poracode-server.service
systemctl daemon-reload
systemctl enable --now poracode-server.service
systemctl --no-pager status poracode-server.service
```

Keep secrets out of the unit. `/etc/poracode/server.env` (mode 0600,
root-owned) is read via `EnvironmentFile` and is the place for
`PORACODE_SECRET_STORAGE_KEY=...` or a wider-bind TLS pair; omit it to use the
file-backed key inside the owned root. The reported version comes from the
installed release.

`update` and `upgrade` do not know this unit: with a running server they would
start the new release outside systemd. Stop the unit first, and make a backup
(§8.2), because this path makes no copy before a data migration:

```sh
systemctl stop poracode-server.service
PORACODE_BASE_DIR=/var/lib/poracode/profile /opt/poracode/current/bin/poracode update
systemctl start poracode-server.service
```

### 4.2 launchd (macOS)

Use `poracode service install` (§7.2). It registers a login agent of your
account. No system daemon is shipped or supported. launchd's stop sends SIGTERM,
which is a supported stop path.

### 4.3 Beyond loopback (TLS or an explicit acknowledgement)

The default bind is loopback. A non-loopback bind is refused at startup unless
the surface is encrypted or the exposure is explicitly acknowledged. `up`,
`serve`, `service` and `doctor` apply the same rule. For your own machines,
`poracode up --lan` creates the certificate and saves the settings in one step.
For the systemd unit, configure TLS by hand:

```sh
# Generate self-signed material under the owned profile (key 0600).
runuser -u poracode -- env PORACODE_BASE_DIR=/var/lib/poracode/profile \
  /opt/poracode/current/bin/poracode init-tls --json

# /etc/poracode/server.env
PORACODE_REMOTE_ACCESS_HOST=0.0.0.0
PORACODE_REMOTE_ACCESS_PORT=49152
PORACODE_REMOTE_TLS_CERT=/var/lib/poracode/profile/tls/server.crt
PORACODE_REMOTE_TLS_KEY=/var/lib/poracode/profile/tls/server.key

systemctl restart poracode-server.service
curl -ksSf https://127.0.0.1:49152/.well-known/poracode/environment
```

Alternatives without TLS: `PORACODE_REMOTE_BIND_MODE=tailnet` binds the detected
Tailscale interface (no acknowledgment required), and
`PORACODE_REMOTE_BIND_MODE=lan` (or an explicit `0.0.0.0`) binds all interfaces
in plaintext only with `PORACODE_ALLOW_PLAINTEXT_LAN=1`; never publish a
plaintext all-interfaces listener without understanding that acknowledgement.

### 4.4 Stop semantics

**Stop is the signal path.** SIGTERM (or SIGINT) initiates the documented drain:
startup admission closes, owned work joins, the supervisor and database close,
and the process exits 0 with the owner lease released. The host also watches the
clock: past the declared deadline (`shutdownDrainDeadlineMs`, default 10s) it
saves queued writes, for at most 5 more seconds, and exits 1. That releases the
owner lease. The service manager's stop timeout (`TimeoutStopSec=90` above,
launchd's stop) is the external bound. Connected remote clients receive a
WebSocket going-away close (RFC 6455 1001) before the connection grace ends; a
socket that ignores it is terminated at that grace, so the announcement never
extends the stop budget.

**Stop by command.** `poracode stop` finds the authenticated owner of the
selected profile and asks it over host control to run the same drain. It exits
non-zero when no server answers or the server refuses. It prints `stopped` when
the server has ended, so a command after it can start another one. It never
signals a PID. This is the only graceful stop on Windows, where a
process signal is a hard kill; on POSIX service managers keep using SIGTERM.

## 5. Container image

Every Linux tarball includes `Dockerfile`, `native-overlay/`, and the shared
overlay/install scripts. Extract the tarball into an empty build context and
build there:

```sh
mkdir poracode-image && tar -xzf poracode-server-<v>-linux-<arch>.tar.gz -C poracode-image
docker build -t poracode-server poracode-image
# Linux: host networking reaches the container's loopback listener directly.
docker run --rm -v poracode-data:/var/lib/poracode --network host poracode-server
```

The build installs runtime JavaScript with lifecycle scripts disabled and
applies the shipped native bindings; it requires no compiler. The image runs as
the `node` user and initializes `/var/lib/poracode` with that user's ownership;
bind-mounted data directories must also be writable by that user.

The default listener remains loopback-only inside the container. Publishing a
container port does not expose it: either use host networking on Linux for
local access, or configure TLS **and** a wider bind inside the container (§4.3)
before publishing the port. Use a Linux tarball matching the image
architecture; a macOS tarball cannot supply Linux helpers or bindings.

## 6. Development (not a deployment)

Inside a repository checkout the server runs from `dist/main/server.cjs`, with
Node.js and `<repo>/resources/`. This is for development and source qualification
only; it has no release directory, `current` symlink, immutable artifact metadata,
or service unit, and `upgrade` does not apply to it.

```sh
bun run build:web                 # builds dist/main + dist/web + resources
bun run server                    # the server of this checkout (foreground)
bun run dev                       # full desktop app (Electron + renderer)
node scripts/prepare-cli.mjs      # build the native CLI into resources/cli
```

This server infers its layout from the directory of the bundle and requires
`wsl-helpers`; `skills` and `plugins` are optional. A layout without
`agent-plugins` declares `ssh: false`; without `computer-use-helper` it declares
`computerUse: false`. Any other arrangement fails with a `ServerLayoutError` that
names the supported shapes. The five declaration variables
(`PORACODE_WSL_HELPERS_DIR`, `PORACODE_AGENT_PLUGINS_DIR`,
`PORACODE_COMPUTER_USE_HELPER_ROOT`, `PORACODE_BUNDLED_SKILLS_DIR`,
`PORACODE_BUNDLED_PLUGINS_DIR`) win, and each must name an existing absolute
directory. Unset inherited ones before a manual run (§3.1). The TUI of a checkout
needs `bun run tui:install` and `bun run prepare:cli`.

The Rust CLI in `native/poracode-cli` is the reference that the shipped CLI
(`blood-helpers/poracode-cli`) is compared with. It is never packaged.

## 7. Running and configuration

The remote-listener and service contract is environment-first, with an optional
JSON config file whose fields map onto the same names. Per field a CLI flag wins
over the environment, which wins over the config file, which wins over the saved
settings of the profile (`remoteAccess`), which win over the built-in default.

| Variable                                               | Meaning                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `PORACODE_BASE_DIR`                                    | Profile namespace; `--base-dir` does the same (§2.1). The server owns `<dir>.host-v1`.                          |
| `PORACODE_REMOTE_ACCESS_HOST`                          | Bind host for the remote listener (default `127.0.0.1`, loopback only).                                         |
| `PORACODE_REMOTE_ACCESS_PORT`                          | Bind port; unset returns to the last used port, or takes a free one from 49152.                                 |
| `PORACODE_REMOTE_BIND_MODE`                            | Named bind: `loopback` (default), `tailnet`, `lan`.                                                             |
| `PORACODE_REMOTE_TLS_CERT` / `_KEY`                    | PEM pair; both together or startup fails. Required for unacknowledged wide binds.                               |
| `PORACODE_ALLOW_PLAINTEXT_LAN`                         | Exactly `1` acknowledges a plaintext LAN/all-interfaces bind. Never file-configurable.                          |
| `PORACODE_SECRET_STORAGE_KEY`                          | Explicit base64 32-byte credential key. Absent → file-backed `headless-file` key inside the owned root.         |
| `PORACODE_REMOTE_RELAY_URL` / `_SECRET`                | Register with a relay for cross-network access.                                                                 |
| `PORACODE_APP_VERSION`                                 | Version that the CLI reports in place of its release's own. The npx launcher sets it; leave it unset otherwise. |
| `PORACODE_LOG_LEVEL`                                   | `debug` / `info` / `warn` / `error` (default `info`).                                                           |
| `PORACODE_SHUTDOWN_DRAIN_DEADLINE_MS`                  | SIGTERM drain deadline in ms (default 10000).                                                                   |
| `PORACODE_REMOTE_TRUSTED_PROXIES`                      | Addresses/CIDRs whose `X-Forwarded-For` the rate limiter may honor; dials from them are never treated as local. |
| `PORACODE_NODE_PATH`                                   | Node.js for agents that are JavaScript (default: `node` on `PATH`). The CLI itself needs none.                  |
| `PORACODE_*_DIR` / `PORACODE_COMPUTER_USE_HELPER_ROOT` | Explicit resource directories (§3.1).                                                                           |

`serve` reads the path given with `--config`, otherwise an existing
`<PORACODE_BASE_DIR>/poracode-server.json`, otherwise the adjacent
`<PORACODE_BASE_DIR>.server.json`. Fresh `configure` writes the adjacent file so
setup does not create a legacy profile directory. Fields: `host`, `port`,
`bindMode`, `relayUrl`, `tlsCert`, `tlsKey`, `trustedProxies`, `logLevel`,
`logMaxBytes`, `logMaxFiles`, `shutdownDrainDeadlineMs`. The file is strict — an
unknown field or invalid value fails startup loudly rather than silently using a
default.

```sh
poracode serve [--open] [--config <path>] [--host <host>] [--port <port>] [--trusted-proxies <list>]
poracode pair [--json] [--scope viewer|operator]     # request a pairing URL
poracode status [--json]                             # whether a server runs (files only)
poracode status --details [--json]                   # ask the running server
poracode stop                                        # §4.4
poracode doctor [--json] [--log-file <path>]         # diagnostics (§8)
poracode backup --to <dir> [--json]                  # verified copy (§8)
poracode init-tls [--json] [--cert <path>] [--key <path>]
poracode upgrade --from <archive> [--prefix <path>] [--json]   # §9
poracode --version | --help
```

`poracode COMMAND --help` describes one command. A bare `poracode` opens the TUI
in a terminal; a script must name a command.

`status` reads the owner record of the profile and contacts no server.
`status --details` reads the running owner's version, bundle path, source/hash
identity and admission state through authenticated local control, pinned to the
same owner generation as its description. Its JSON view has `formatVersion: 1`
and `view: "running-owner"`. An owner that does not answer refuses with guidance.
Neither command starts, stops or upgrades an owner. The reported endpoint and
advertised capabilities are owner metadata, not a remote health probe or proof
that an external client can connect.

`--version` prints the release version. Startup prints the canonical namespace,
the actual data root, and the listener URLs. The health endpoint is
`GET /.well-known/poracode/environment` and answers JSON with `protocolVersion`,
`hostMode: "helper"`, and `appVersion`. Pairing credentials are printed only by
explicit `pair`/`connect` or `pairings create` commands, and by `up` in a
terminal.

### 7.1 Local administration

All commands accept `--base-dir <namespace>`. Provider, account and client
administration target that profile's authenticated running owner; `configure`
edits local saved configuration without starting or connecting to an owner.
Run them on the host, including through SSH. They never replace or
upgrade an older owner implicitly. Existing controls use closed inner admin v1;
additional controls use the specific inner version noted below (v2 through v25).
Every version echoes the requested version; unsupported versions refuse before effects. Outer host-control capabilities
and public remote routes are unchanged.

`providers list` reads saved provider observations without starting the supervisor
or probing providers (local admin v17, JSON formatVersion 1). Cached installation,
authentication and runtime observations may be stale. Missing observations do not
mean a provider is uninstalled. Use `providers list --refresh` for explicit discovery;
repeat the same namespace and optional `--wsl DISTRO` selection. JSON identifies
the environment and observation source/cache state. Saved profiles are current
host-scoped configuration, independent of the selected environment. Credential
values are omitted. Older owners refuse rather than falling back to discovery;
future cache versions require a compatible host before refresh.

```sh
poracode providers list --json
poracode providers list --refresh --json
poracode providers custom add local-agent --config-file command.json --prompt-env TOKEN
poracode providers custom inspect local-agent --json
poracode providers custom configure local-agent --name "Local agent" --enable --json
poracode providers custom remove local-agent --yes --json
poracode projects add . --json
poracode projects list --limit 50 --json
poracode projects inspect <project-id> --json
poracode run --options --project <project-id> --provider <provider-kind>
poracode run --project <project-id> --provider <provider-kind> --model <model-id> --approval-policy <advertised-policy> --sandbox <advertised-mode> "Explain this project"
poracode run --project <project-id> --provider <provider-kind> --model <model-id> --prompt-stdin --format json < prompt.txt
poracode run --standalone --directory . --provider <provider-kind> --model <model-id> --prompt-stdin --format json < prompt.txt
poracode run --session <thread-id> "Continue with the next step"
poracode run --session <thread-id> --prompt-stdin --format json < prompt.txt
poracode setup
poracode setup --no-start
poracode setup --start --provider <provider> --method <method>
poracode setup --start --open --provider <provider> --method <method>
poracode setup --start --profile-env
poracode setup --start --profile <profile-id> --prompt-env <ENV_NAME>
poracode setup --start --new-profile <profile-id> --driver <driver> --prompt-env <ENV_NAME>
poracode setup --start --config server.json --new-profile <profile-id> --driver <driver> --profile-config-file profile.json --prompt-env <ENV_NAME>
poracode providers drivers --json
poracode mcp list --json
poracode mcp disable <server-id>
poracode mcp enable <server-id>
poracode mcp remove <server-id> --yes --json
poracode auth methods <provider>
poracode auth login <provider> --method <method>
poracode auth accounts <provider> --json
poracode auth logout <provider> --credential <credential-id>
poracode providers unset-env <profile-id> OLD_KEY OTHER_KEY
poracode providers configure <profile-id> --prompt-env <ENV_NAME>
poracode providers configure
poracode providers remove <profile-id> --yes
poracode pairings create --preset viewer --label Phone --ttl 15m --qr
poracode pairings create --scope session:read --scope terminal:read --json
poracode pairings list --json
poracode pairings revoke <pairing-id>
poracode clients list --json
poracode clients revoke <client-id>
poracode sessions list --limit 50 --project <project-id> --json
poracode sessions inspect <thread-id> --json
poracode sessions stop <thread-id> --yes --json
poracode sessions rename <thread-id> --title "Investigate startup" --json
poracode sessions archive <thread-id> --yes --json
poracode sessions unarchive <thread-id> --json
poracode sessions done <thread-id> --yes --json
poracode sessions reopen <thread-id> --json
poracode configure --unset port
poracode configure --unset tlsCert --unset tlsKey
poracode configure --log-level debug --log-max-files 3 --shutdown-drain-deadline-ms 15000
poracode configure --trusted-proxies 127.0.0.1,10.0.0.0/8
poracode configure --effective --json
```

`run --session <thread-id>` continues an exact saved structured session on its
owning host (local-admin v19). It retains the provider/profile, provider resume
reference, worktree, configuration, title and existing history. Target and
configuration overrides, including `--options`, are refused with `--session`.
Use `sessions list` to select an ID; no most-recent session is guessed. Reopen or
unarchive first when needed. A busy session refuses without closing its runtime;
use `sessions stop` explicitly before retrying. Missing resume support, changed
execution selections and unsupported stored configuration refuse without a
replacement session or account fallback. Terminal and WSL runs remain unsupported
by this controlled command. Prompt limits, output format, permission refusal,
caller cancellation and confirmed retirement match a new `run`.

Add `--standalone` to a new run, `--options` or exact `--session` continuation to
start a private server for that command and end it with the command. The same
saved projects, provider profiles, sealed credentials and history are used.
An existing desktop or server owner refuses; the command never adopts, stops or
upgrades it. By default, `run` continues to use the running owner.

The private server listens on a free port of this machine only. It uses no relay
and opens no browser.
Text output is unchanged. JSON uses format 2 with opt-in tool records when the
owner supports local-admin v24; an older owner retains format-1 NDJSON.
Diagnostics remain on stderr. Success requires task/history/runtime retirement and host shutdown;
Ctrl+C, stream loss and authenticated stop use the existing bounded shutdown
drain. The selected structured provider must already be installed and configured.

Use `--directory PATH` instead of `--project ID` for an existing native directory.
Relative paths resolve in the CLI's working directory. The host reuses its
existing registration without replacing the ID, name, scripts or settings, or
registers a new project. A new folder whose name cannot be a project label (such
as a filesystem root) gets `Project`; existing labels remain unchanged. This
applies to `--options` as well as a new task, with or without `--standalone`.
It cannot be combined with `--project`, `--session`
or `--wsl`; WSL paths refuse before registration, with no native fallback.

Directory selection requires closed local-admin v20, so earlier owners refuse
before registration. Both phases use the same authenticated owner generation;
normal project-ID runs retain v15 and exact saved-session preparation retains
v19. A new registration remains if provider/configuration validation or the
subsequent run fails; inspect `projects list` before retrying. Existing disabled
projects refuse without being enabled or replaced. Text output is unchanged;
JSON tool records use format 2 only after local-admin v24 opt-in, while older
owners retain format-1 NDJSON. `--options --format json` includes the selected
project ID. The v20-only directory envelope remains formatVersion 1 with
`scope: "controlled-directory-run"`; its nested run metadata is format 1 for
legacy runs or format 2 after the v24 tool-event opt-in. It adds no public remote
operation or credential domain.

In a project with several repositories, repeat `--repo NAME_OR_ID[@BASE_BRANCH]`
to start in a new thread folder with those repositories. `-p`, `run` and `tui`
accept it; in the TUI it applies to every new thread of the launch project.

```sh
poracode -p "Add the endpoint and use it" --directory . --repo api --repo web-app@release/2
```

- The longest repository name or id followed by `@` or nothing is matched, and
  the rest is the branch, so names, ids and branches may contain `@`. Without a
  branch the repository's saved base branch is used.
- `./FOLDER` always means the id of a repository inside the project, `.` is the
  repository at the project folder, and `added:...` is one added from elsewhere.
  The repository at the project folder is always included.
- A name that matches two repositories, an unknown name and a project with one
  repository are refused before anything starts.
- `--repo` cannot be combined with `--session`, `--options` or `--continue`.
  `run` and `-p` need local-admin v25, so an older owner refuses.

Add `--interactive` with a quoted prompt for terminal review of task permissions
and questions (closed local-admin v23). It requires terminal stdin and stderr;
`--options` and `--prompt-stdin` refuse. Advertised options use explicit numbers,
or comma-separated numbers for multi-select. Empty input never approves. Use
`j` for advanced hidden JSON input (24 KiB maximum). Complex forms require their
adapter's response shape; use a client for guided form entry. Invalid JSON is
not submitted. Provider authentication stays under the separate `auth`
commands. Requests/details go to stderr; text output is unchanged, and JSON
uses negotiated format 2 or legacy format 1. Resolved or replaced prompts close;
stale/duplicate replies refuse. Ctrl+C or caller loss cancels the exact run and
joins terminal writes and runtime retirement. Older owners refuse the v23
preparation wrapper before effects; older supervisors refuse its distinct local
request-custody procedure version 2 before provider launch. A supervisor-issued
single-use token binds each answer to the exact displayed request incarnation,
including when a provider reuses a request ID. No public route, remote grant,
credential domain or outer host-control capability is added.

Add `--file PATH` repeatedly to a project, directory or exact saved-session task,
including with `--standalone` or `--prompt-stdin`. A prompt is still required;
`--options` with files refuses. File paths resolve from the CLI's working
directory, independently of the selected project. The owner accepts at most
16 native regular files, 20 MiB combined, and refuses symlinks, directories and
WSL file paths. This opt-in requires closed local-admin v21; older owners refuse
before file or directory effects, while commands without files retain their
existing versions.

Preparation checks metadata and readability without retaining file bytes. At
start, the owner reads and copies those exact files into its existing attachment
storage. Replaced or changed files refuse; prepare the task again to select the
new contents. Copies use the canonical prompt/history attachment pipeline and
remain with retained sessions if the originals are later edited or deleted.
Existing provider/model support determines whether content is inlined or passed
as a file reference. A directory registration can remain after file validation
or a later task failure; inspect `projects list` before retrying. Text output is
unchanged; tool-enabled JSON runs use format 2, with older-owner fallback to
format 1. No public upload route or credential domain is added.

Custom native ACP registrations use `providers custom` (local-admin v16,
command/JSON version1). `command.json` contains an existing executable and argv,
for example `{"binary":"agent-acp","args":["--stdio"],"cwd":"project"}`.
Optional `capabilities.models`/`modes`, `authMode: "envVar"` with `authEnvVar`,
or `cwd: "fixed"` with an absolute native `fixedCwd` are supported. Environment
values come through hidden prompts or bounded file/stdin JSON and are sealed
in the existing provider settings store; keep credentials out of arguments.
An empty submitted environment value removes that entry. List/inspect return
names and an argument count, never environment values or argument contents.

These commands register configuration without installing a package or launching
a task. After successful writes, the running owner reconciles the affected native
status; discovery can probe that command. A failed reconciliation leaves the saved
configuration intact and records an actionable diagnostic. They are separate from built-in saved profiles and registry-managed
installations. Configure/remove compare the exact inspected revision against
each fresh settings-authority snapshot; concurrent changes refuse. Removal
preserves persisted history and does not stop existing runtimes or log out an
upstream account. Native commands have no WSL fallback, and existing unscoped
or WSL registrations cannot be silently adopted. Use the exact
`acp-generic:<id>` with `auth methods`, supported `auth login`, or `run --options`
after registration. See `providers custom --help` for flags.

`setup` is an interactive configure/start/login journey. It asks whether to start
in the foreground before saving configuration; the default is no. `--start`
selects foreground startup explicitly, `--no-start` saves configuration only,
and `--skip-auth` skips provider login. `--config` selects the same saved file for
configuration and startup. Optional `--provider`, `--method`, `--runtime` and
`--wsl` preserve the exact login target; method/runtime selection requires an
explicit provider. Authentication options conflict with `--no-start` and
`--skip-auth`. Scripts use the individual `configure`, `serve` and `auth login`
commands; setup requires a terminal and does not accept `--json`.

Setup starts without opening a browser by default. Add `--open` to open the
local web app after startup, or `--no-open` to state the server-only choice
explicitly. Both start modes serve the bundled web client. `--open` conflicts
with `--no-start` and never bypasses the explicit start decision. Browser
opening uses the same short-lived handoff as `serve --open`; a failed browser
launch leaves the foreground server running so provider setup can continue.

For saved-profile values, select `setup --start --profile-env` instead of the
provider-login options. It offers saved profiles, asks for environment variable
names, and collects hidden values through the existing sealed writer.
`--profile <id>` and repeated `--prompt-env NAME` select the profile and names
explicitly; either option also selects profile-environment mode. This mode
conflicts with provider/runtime/WSL login options, `--no-start`, and `--skip-auth`.
The values belong to the chosen saved profile across its supported environments;
they are not a separate native/WSL account store. Completion reports configuration
saved, without claiming that an upstream account was authenticated. Registry
installations do not automatically become saved profiles.

For explicit first-time profile creation, use `--new-profile <id> --driver <driver>`
with at least one `--prompt-env NAME`. Supply `--profile-config-file JSON` when
the driver requires configuration. This is separate from the server's `--config`:
the started host checks the profile file with the declared driver before any
hidden value is asked for. It does not guess credential roots or convert
native/WSL paths. An unknown driver is refused.
Use `providers add` directly for a profile without environment values.
`--profile` and `--new-profile` are mutually exclusive; `--driver` and
`--profile-config-file` cannot retarget an existing profile.

Use `providers drivers` (`--json` optional) against the running owner for supported
saved-profile driver IDs and optional declared credential variable names. These
definitions are separate from the installable `providers catalog` and detected
`providers list`: they do not prove installation, runtime availability or account
authentication. Driver JSON carries `formatVersion: 1` and the explicit
`saved-profile-drivers` scope.

Hidden profile creation requires local-admin v5. Before asking for values, the
owner checks the driver configuration, duplicate ID, supported variable names,
secret persistence and declared dependencies. The check saves nothing and is not
a reservation. The CLI retains the checked configuration during key entry; it
does not reread the file between that check and submission. The final existing
`providers add` writer recomputes against each fresh settings snapshot, seals the
values and rechecks dependencies. A removed or disabled referenced owner refuses
creation, while unrelated edits remain. Older owners refuse before hidden input;
there is no unchecked fallback. Explicit file/stdin creation scripts retain the
original v1 request and the same final validation. Creation does not install a
registry agent or create or authenticate an upstream provider account.

Setup starts through the existing foreground owner path and refuses an already
owned profile. It never stops or adopts that owner; use `auth login` separately
for an existing running profile. It does not install a background service or a
provider. Wider binds still require the normal TLS/security configuration.
After a successful start, keep the terminal open. If login fails, the error is
reported and the foreground server remains running for an explicit retry in
another terminal; no authentication success is announced. Ctrl+C requests its
normal drain. Pair another client with `pairings create` from another terminal
using the same `--base-dir`.

On Windows, the launcher's graceful-stop fallback uses `stop --if-pid <child-pid>`
and the existing owner-generation check. It refuses to stop a different owner;
an older server parser refuses the new local option instead of retrying an
unqualified stop. This guard does not signal a PID or change host-control/admin
versions. Manual `stop` without that guard retains its explicit profile semantics.

Account listing uses the provider adapter's existing public credential inventory.
Use `--wsl <distro>` for its WSL inventory. Runtime-specific account listing is
refused; there is no fallback to another runtime and no universal account switch
or rename command. Provider accounts remain separate from plugin service accounts
and client-access grants. Environment methods use the existing profile environment
or server environment; account listings never return credential values.

Without `--method`, interactive login offers the provider's advertised methods
when selection is required, while respecting its preferred terminal login.
Scripts select the provider and method explicitly. Provider, method and cleanup
calls stay pinned to the same owner generation and exact native/WSL/runtime target.

For profile environment values, repeat `--prompt-env NAME` on `providers add` or
`providers configure`. Input is hidden, kept out of terminal history/output and
temporary JSON files, and sent through the same sealed profile writer used by
`--env-file`. All prompts must finish before the profile update is submitted;
EOF, cancellation or stream failure during prompting saves nothing. This requires a terminal
without `--json`; use `--env-file` for scripts. Choose environment names advertised
by the provider's method. Saving profile environment is separate from creating
or switching an upstream provider account. `--env-file` and `--prompt-env` cannot
be combined. Scripts may instead pipe a JSON object of environment names to
string values into `--env-stdin`, avoiding an intermediate credentials file.
Input is limited to 65536 bytes and 16384 characters per value; the full command
must also fit the existing local-admin request limit. Input/JSON errors are
reported without echoing values and are rejected before contacting the owner.
Choose exactly one of `--env-file`, `--env-stdin`, or `--prompt-env`.
In a terminal, `providers configure` offers existing saved profiles by ID.
`providers configure <id>` without edit flags asks for comma-separated environment
names and hidden values. An explicit edit such as `--name` skips the environment
questions. Scripts and `--json` require the exact profile ID and retain their
explicit flags. The picker never creates a profile, enables a disabled profile,
or selects a different ID when the requested profile is missing. Variable names
and all values must be valid before any update is submitted. For an existing
running server, this command provides profile setup without restarting the owner.
Interactive configuration requires local-admin v3: it prepares the exact saved
profile before asking for values, then verifies an opaque host-lifetime revision
against each fresh settings snapshot before saving. If that profile changes while
input is open, the update refuses; restart the command and review the profile.
Edits to unrelated profiles can rebase without overwriting them. Older owners
refuse before hidden input; the CLI never retries through an unchecked write.
Explicit script edits and other existing v1/v2 commands retain their old requests.
Human inventory commands display summaries; `--json` preserves their
structured results. Run a command group with `--help` for its supported flags,
or append `--help`/`-h` to an individual operation such as
`providers configure`, `auth login`, `clients revoke`, `pairings create` or
`service` for its exact arguments and identity/revocation limits.
`serve`, `stop`, `status`, `doctor`, `backup`, `init-tls` and `upgrade`
also have focused help; required operation flags are not needed to read it.

Use `plugins list` or `plugins refresh` (`--json` optional) to discover or rescan
the supervisor's global bundled/user package roots. The summaries use the same
install/enable defaults as desktop. Declared OS support and saved enable policy
do not prove runtime capability, a live connection or service-account login.
Project plugin roots are outside this global inventory. Existing registry reads
may ensure the writable user plugin directory; refresh does not install or update
a package or refresh a catalog source.

`mcp list` shows saved user-server IDs; `mcp inspect <server-id>` inspects exactly
one unique ID, with no fallback to a display name. Both support `--json` and read
the existing settings store. They return only configuration metadata, variable
and header names, and disabled-tool names. Commands, arguments, paths, URLs,
environment/header values, tokens and secret references are omitted. These
commands do not probe a server or authenticate an account; plugin/built-in MCP
servers remain separate. Missing or duplicate IDs refuse without selecting one.

These inventories require closed local-admin v4. Earlier v1/v2/v3 commands retain
their requests; an older owner refuses the new actions without a fallback or
implicit upgrade. Inventory JSON includes `formatVersion: 1`; scripts should
check it. CLI and owner validate the curated metadata shape before printing, so
unknown fields or future formats refuse instead of returning raw configuration.
Provider accounts and plugin service accounts remain separate.
Use `plugins accounts list <plugin> --json` for that plugin's service-account
metadata. Select an existing connected account with `plugins accounts select
<plugin> --server <name> --account <uuid>`. Sign out its local credentials with
`plugins accounts logout <plugin> --server <name> --account <uuid>`; a terminal
asks for the exact account UUID, while scripts and JSON require `--yes`.
Selection/logout never fall back to another plugin, service or account. Metadata
is retained on logout. Labels are user-assigned, not verified upstream identities.
Account status reflects stored/refreshable credentials, not live service health.
These commands require closed local-admin v10 and use JSON formatVersion 1 with
`plugin-service-accounts` scope. Provider logins remain independent.

`mcp auth status <server-id>` reports whether the exact saved HTTP/SSE server's
user OAuth slot contains usable or refreshable credentials; it does not contact
the MCP server. A negative result means no usable credentials were reported,
rather than proof the credential file is empty. It lists saved IDs sharing that exact URL-keyed slot without
printing the URL or credentials. `mcp auth logout <server-id>` clears that shared
user slot, preserving configuration, plugin accounts, provider logins and running
sessions. A terminal shows the sharing set and asks for the exact server ID;
scripts/JSON require `--yes`. A changed definition or sharing set refuses before
clearing credentials. Configured Authorization headers take precedence and are
not removed by OAuth logout. These commands require local-admin v10 and JSON
formatVersion 1 with `saved-user-oauth` scope. Unknown/private result fields and
mismatched targets refuse without an automatic retry.

Use `mcp auth login <server-id>` for a saved user HTTP/SSE server, or
`plugins accounts login <plugin> --server <name> --label <text>` for an independent
plugin service account. Add `--account <uuid>` to reauthenticate that exact plugin
account instead of creating one. These login commands require closed local-admin
v11 and a compatible supervisor; existing commands retain their earlier versions.
Open the printed authorization URL and keep the command running. Ctrl+C cancels
the owner-side operation and joins its callback/request cleanup. Authorization
headers must be removed explicitly before OAuth login; no credential fallback is
used. A changed saved definition refuses authentication confirmation.

The callback listener runs on the server's loopback interface. Over SSH, forward
the loopback port from the authorization URL's `redirect_uri` to that server
before opening the URL on your own machine. No tunnel or browser is opened
automatically. Login `--json` emits newline-delimited version-1 `start`/`wait`
records with exact operation/target identity; the authorization URL is deliberately
included so a script can present it. JSON failures append the existing
`{ok:false,error}` CLI record to stdout and exit nonzero; human-readable errors
use stderr. Keep
these transient authorization records private. Tokens remain in the existing
sealed MCP store and never appear in CLI output. Catalog/package lifecycle is
separate from service-account login.

Use `mcp enable <server-id>` or `mcp disable <server-id>` to change one saved user
server's configured enabled flag. `mcp remove <server-id>` deletes only its saved
configuration. Use the exact ID from `mcp list`; display names are not selectors.
A terminal requires the exact typed ID for removal, while scripts and `--json`
require `--yes`. IDs are preserved verbatim. Missing or duplicate IDs refuse
without choosing another record.

These changes require closed local-admin v6. Each write derives its intent from
the fresh settings snapshot, preserving unrelated servers, the target's other
fields on enable/disable, future fields and other preferences. Bounded conflicts
or a disappeared target refuse; the CLI does not replay a broad settings snapshot.
Successful JSON carries `formatVersion: 1`, `scope: "saved-user"`, the confirmed
`change`, `serverId` and, for an enable change, `enabled`. No server configuration
or credential values are returned. Unknown result formats or a mismatched target
refuse output without an automatic retry; inspect `mcp list` before retrying.

Providers apply saved configuration when they next resolve it. These commands do
not force a process reload or edit native-provider copies. Running sessions,
per-thread selection, built-in/plugin servers and OAuth credentials have separate
lifecycles. Configuration removal is not service-account logout or revocation.
MCP OAuth login, connection probing and runtime reload remain separate
CLI work; there is no provider-login or URL-keyed credential fallback here.

Create a saved user MCP definition with `mcp add`, or fully replace an existing
one with `mcp configure`. Supply exactly one private UTF-8 JSON file or piped
JSON input, up to 65536 bytes. The object must include the exact positional `id`,
a unique non-reserved `name` and one canonical `transport`:

```json
{
  "id": "tools",
  "name": "tools",
  "transport": { "type": "stdio", "command": "tool-server", "args": [], "env": {} }
}
```

```sh
poracode mcp add
poracode mcp add tools
poracode mcp add tools --config-file ./private-mcp.json
poracode mcp configure tools --config-file ./private-mcp.json --yes --json
```

In a terminal, omit file/stdin input to use guided creation. It asks for a server
ID and unique non-reserved name, then `stdio`, `http` or `sse`. Stdio takes a
literal executable command, arguments as a JSON array, an environment JSON
object and optional working directory. HTTP/SSE takes a URL and headers JSON
object. Transport values are hidden while typing and never printed back. Blank
JSON fields use empty arrays/objects. The final prompt requires the exact ID to
save; cancellation saves nothing. This step does not connect or authenticate the
server. Guided creation first requires a read-only local-admin v9 check of the
exact ID/name and persistent storage. An unsupported owner, failed storage check
or duplicate refuses before any transport values are collected. The check is not
a reservation: the owner rechecks uniqueness and storage in its existing v7
writer at commit time, using the same captured owner generation.

The guide requires a terminal without `--json`. Scripts retain the explicit ID
plus `--config-file` or `--config-stdin` path. Advanced server options use that
full-definition input and retain their existing v7 request. Hidden input protects terminal echo; definitions still
use the same MCP configuration store described below.

For a pipe, replace `--config-file PATH` with `--config-stdin`. Values are never
accepted in argv or returned in command results. The stdio transport accepts
`command`, `args`, `env` and optional `cwd`; HTTP/SSE accepts `url` and `headers`.
Server options are `description`, `enabled`, `timeoutMs` and `disabledTools`.
Use private input with explicit values: redaction markers and internal credential
selectors are refused. Definitions use the existing MCP configuration store;
this is separate from sealed provider-profile values and MCP OAuth tokens.

Configuration is a full replacement of known fields: omitted optional values
take their canonical defaults. A terminal requires typing the exact ID, while
scripts and `--json` require `--yes`. Input is captured once before confirmation.
Closed local-admin v7 prepares public metadata and an opaque host-lifetime
revision before the checked write. Both calls retain the captured owner
generation. The host rechecks the target from each fresh CAS snapshot; a changed
or missing target refuses, while unrelated changes are preserved. Add refuses
existing IDs or duplicate names. Neither command copies stored redacted values,
authenticates an account, probes a connection or reloads a running session.
Successful JSON uses `formatVersion: 2`, `scope: "saved-user"`, `change` (`add` or
`configure`) and `serverId`, without configuration values. Earlier v1–v6 commands
and result formats stay unchanged; old/future owners refuse before effects.

Catalog/package administration requires a selected owner with local-admin v12:

```sh
poracode plugins catalogs list --json
poracode plugins catalogs add --path /absolute/host/catalog --yes --json
poracode plugins catalogs add --url https://example.org/plugins.git --ref main --yes --json
poracode plugins catalogs inspect CATALOG_ID --json
poracode plugins catalogs refresh CATALOG_ID --json
poracode plugins inspect CATALOG_ID ENTRY --json
poracode plugins install CATALOG_ID ENTRY --review-digest SHA256 --yes --json
poracode plugins update CATALOG_ID ENTRY --review-digest SHA256 --yes --json
poracode plugins disable NAME --yes --json
poracode plugins enable NAME --yes --json
poracode plugins remove NAME --yes --json
poracode plugins catalogs remove CATALOG_ID --yes --json
```

These commands use the same supervisor catalog snapshots, reviewed package
digests, installation receipts and scoped account cleanup as desktop. Sources
are local host paths or public HTTPS Git repositories without credentials, query
or fragment. Relative CLI paths resolve against its working directory. Catalog
list reports IDs, sources and entry counts; inspect lists that source's entries.
Refresh updates source metadata, without updating installed packages. Removing
a source keeps installed packages, enable choices and service accounts.

Review package files before trusting their executable commands or MCP tools.
Inspection materializes the package but does not execute or enable it. Public
results omit command arguments, MCP environment/header values and diagnostic
details. Scripts and `--json` require `--yes` for changes and the exact digest
from `plugins inspect` for install/update. In a terminal, install/update prints
review metadata and asks for the exact entry name; other changes confirm their
exact target. A changed digest refuses before copying package files.

New catalog packages default to disabled; existing saved enable and component
choices are retained on install/update. `enable`/`disable` use the existing settings CAS
writer and affect future resolution, preserving running sessions. Always-on
bundled plugins refuse disable; unsupported host platforms refuse enable or
installation. Removal refuses bundled, project, manually placed, linked or
locally edited packages; it removes only catalog-owned user files, their local
service-account credentials and that package's enable policy. Provider accounts,
other packages and history stay separate. If files commit but the settings CAS
refuses, the command reports that partial state and how to inspect/recover;
it does not silently roll back files or report complete success. JSON format 1
echoes the exact command and global scope. Earlier admin versions stay closed;
old/future owners refuse before effects, with no owner restart or fallback.

Profile removal deletes saved configuration, environment values and the same scoped
preferences that desktop removal clears. Provider-managed login files remain;
use the provider's supported `auth logout` before removing its profile to sign out.
Removal preserves conversation history and neighboring profiles,
and refuses newly dangling profile dependencies. Interactive removal requires typing
the profile ID; scripts must pass `--yes`. `unset-env` deletes only the named profile
environment keys. Registry-installed agents are not saved profiles.

`pairings create` issues an independent one-use grant without rotating the desktop
QR. Choose one preset or repeated explicit known scopes. Defaults are operator and
10 minutes; `--ttl` accepts integer `ms`, `s`, `m`, or `h` durations from 1 second
through 24 hours. Labels contain 1–120 characters. The result includes the grant ID,
expiry, scopes and pairing URL. `--qr` writes the QR to stderr; `--json` emits only
JSON to stdout, and the two flags cannot be combined. Use the same `--base-dir`
when listing or revoking. `clients remove` is an alias for revocation, not forgetting
a saved remote-server route.

`configure --unset` removes known saved configuration fields, leaving environment
and explicit startup flags higher in precedence. TLS material must remain a complete
pair. Changes apply on the next explicit start; `configure` does not restart or
reload a running owner. Fresh adjacent configuration and existing in-namespace
configuration keep the precedence described above.

`configure` exposes the existing saved fields with `--bind-mode`, `--tls-cert`,
`--tls-key`, `--relay-url`, `--trusted-proxies` (comma-separated addresses/CIDRs),
`--log-level`, `--log-max-bytes`, `--log-max-files`, and
`--shutdown-drain-deadline-ms`, in addition to `--host`/`--port`.
`--show` reads only saved values. `--effective` returns the independently versioned
`formatVersion: 2` view and resolves the next start using this
invocation's environment and working directory and reports each field's source
(`settings` for a value saved in the profile), a bind refusal and the requested
port. A service may use a different
environment or working directory. Both views hide relay URL credentials, query
values and fragments; inspection output is not a configuration export. Invalid
or non-hierarchical relay URLs are hidden completely. The actual port is chosen when the listener
starts. Use `status` to inspect the running owner. Both views are read-only and
cannot be combined with edits or with each other.

`sessions list` reads this profile's persisted thread catalog through the existing
bounded database page reader. It includes archived/done threads, defaults to 50
entries, and accepts `--limit 1..100`, an opaque `--cursor` and an optional exact
`--project` ID. Continue with `nextCursor` using the same project filter.
`sessions inspect <thread-id>` reads one thread's metadata. Saved status can be
stale; neither read starts a provider or exposes configuration, provider session
identities, credentials or transcript content.

`sessions stop <thread-id>` closes that persisted thread's PTY or structured
runtime through supervisor-confirmed retirement, preserving history and profile
configuration. This closes the runtime rather than only interrupting a turn.
The interactive command requires typing the exact thread ID; scripts and JSON
require `--yes`. Missing threads or unconfirmed retirement are errors; there is
no PID-kill fallback or automatic provider restart. These commands require the
separate closed local-admin v8; older owners refuse before effects. Their JSON
bodies use `formatVersion: 1` and `scope: "persisted-profile"`. Earlier admin
commands retain their existing versions. Client-access revocation remains a
separate `clients revoke` operation.

`sessions rename <thread-id> --title TITLE` changes the saved title (trimmed,
1–500 characters). `sessions archive` and `sessions done` require confirmed
runtime closure before updating metadata; scripts/JSON require `--yes`, and an
interactive terminal asks for the exact thread ID. Done also clears its star.
`sessions unarchive` restores visibility without changing done; `sessions reopen`
clears done without changing archive visibility or restoring the star. Neither
starts or resumes a provider. No transcript is deleted by these commands;
existing automatic archive/history-retention policy still applies.

These metadata changes require closed local-admin v18. Earlier v1–17 commands
retain their schemas and version echoes; older owners refuse new changes without
fallback. JSON formatVersion 1 echoes the change, current saved session metadata
and whether runtime retirement was confirmed. Writes use a fresh atomic row and
preserve configuration, runtime state, ordering and history. A changed execution
identity while closing refuses the metadata change. Inspect the same thread
before retrying a failed or disconnected mutation.

`sessions export <thread-id> [--output FILE|-]` streams one consistent committed
snapshot as JSON (`kind: "poracode-session"`, `formatVersion: 1`,
`scope: "persisted-thread"`). Output defaults to stdout. `--output` publishes a
complete new file only after checksum verification and never overwrites an
existing destination. Its parent directory must already exist. It includes
every persisted structured item and retained
stream, completed turns, context usage, the history notice and saved terminal
scrollback. Scrollback is the existing retained tail, at most 200,000 UTF-16
code units, rather than a full terminal log. Attachment files, provider
configuration and credential stores are excluded; conversation content itself
can contain sensitive data. Review exports before sharing. This is an export
format, not a profile backup or an import command.

Export requires closed local-admin v13; earlier owners refuse before starting
work. One read-only export worker per owner pins a SQLite snapshot, then serves
bounded chunks without starting a provider. The idle lease is two minutes and
the overall deadline is ten minutes. Ctrl+C cancels and joins the worker;
shutdown joins both pending startup and worker/process pipes before releasing
host ownership. A nonzero exit or truncated stdout means the export is
incomplete; use `--output` when a partial stdout stream would be unsuitable.

Shell completion is available through both the npm launcher and the native
CLI, without installing a runtime or contacting a running owner. Print
the script for your shell and source the saved file explicitly:

```sh
poracode completion bash > ./poracode-completion.bash
source ./poracode-completion.bash
```

Use `zsh` or `fish` instead of `bash` for those shells. Bash needs version 4 or
newer; Zsh needs its completion system initialized with `compinit`. For
PowerShell 7:

```powershell
poracode completion powershell | Set-Content -Encoding utf8 ./poracode-completion.ps1
. ./poracode-completion.ps1
```

Generation does not edit shell profiles or install scripts. Loading the printed
script registers completion in that shell session; choose your own persistent
profile location if desired. Suggestions cover supported command/subcommand and
option names, static choices such as pairing scopes, and native shell file-path
completion. Provider/profile/account/client IDs remain explicit; completion does
not discover them or read credential/configuration files. It never starts,
updates, stops or adopts an owner. Repeatable options remain available after use.
Regenerate the script after updating the CLI to include its current commands.

`completion --json` prints the public catalog with `formatVersion: 1`. Generated
scripts use closed query version 1: `completion --query 1 --current=PREFIX --
COMPLETED_WORDS`. The response begins `poracode-completion-v1`, followed by a
`candidates`, `files` or `none` line. Remaining lines are static candidates or,
for inline file options, the known option prefix. No input values are echoed.
Unknown versions refuse before effects; scripts require the exact header. Query
words are processed before profile flag extraction, so completing `--base-dir`
cannot itself select or mutate a profile. Shell adapters pass data as arguments
and never evaluate query responses as code.

### 7.2 Explicit managed user service

```sh
poracode service install      # register and start
poracode service status
poracode service restart
poracode service stop         # until the next login, or service start
poracode service start
poracode service uninstall    # stop it first
```

These commands act on the installation that the program belongs to (§2.1).
`--prefix PATH` is optional and must name that same installation. An npm cache, a
package-manager install or a checkout has no service prefix; `poracode up` sets
one up. `--base-dir PATH` selects the profile for `install`; the other commands
find it in the registration. One prefix has one service, for one account and one
profile. Use separate prefixes for more profiles.

The service starts at your login, without a password or more rights. A crash or a
failed start does not restart it. A server that was started another way is never
taken over: `install`, `start` and `restart` refuse until you stop it. `install`
checks the saved settings first, so a refusal leaves nothing behind. `uninstall`
keeps the profile, the history and the installed releases.

- **Linux** uses `systemd --user` and writes
  `~/.config/systemd/user/poracode-<id>.service`. The service follows your user
  manager: without a login it runs only when you enable lingering yourself
  (`loginctl enable-linger`).
- **macOS** uses a launchd login agent,
  `~/Library/LaunchAgents/poracode-<id>.plist`, in the GUI session of the account.
  SSH administration works while that session exists. The agent starts with an
  empty environment: only the home, the profile and a fixed `PATH` (system
  directories, `/usr/local/bin`, `/opt/homebrew/bin`). Configure provider paths
  explicitly when a version manager uses other directories.
- **Windows** uses a Task Scheduler task with a logon trigger and a small
  windowless launcher, which appends to `<prefix>\service-startup.log`. Run the
  commands as the same unelevated user. It is not an unattended boot service.

The service runs `<prefix>/current/bin/poracode serve`, so each start uses the
`current` release and evaluates the configuration again (§7). Values and
credentials of your shell are not copied into the registration. On Linux and
Windows the user manager's environment still applies. Change settings with
`poracode configure` or `poracode up`, then restart the service.

`.native-service-v1.json` in the profile root and
`.native-service-profile-v1.json` in the prefix record the service. Every command
compares them with the definition that the service manager has loaded and with the
running process. An edited definition, a foreign service or an unclear process is
refused and left unchanged. Stop, restart and upgrade ask the authenticated owner
to drain; there is no PID kill. Service changes, updates and upgrades of one
prefix exclude each other with one lock. After an interrupted installation, look
at `service status` and run `service install` again.

`service-registration.json` in the prefix belongs to the older Node CLI. This CLI
refuses to install a service beside it; remove it with the release that
registered it (§2.1).

## 8. Diagnostics and backup

### 8.1 `doctor` (read-only)

`doctor` never acquires the owner lease and never writes. It prints the data root,
the helper programs with their versions and paths, and these checks, each with
`ok`, `warn` or `error` and what to do:

- **profile** — the data root and its owner record exist;
- **server** — whether a server runs, answers over authenticated control, waits
  for an upgrade, or ended without a clean stop;
- **settings** — the settings of the next start are valid, and who can reach the
  server with them; **certificate** — a configured TLS file is missing;
- **programs** — every helper program answers;
- **service** — the background service belongs to this installation;
- **upgrade** — the last upgrade ended or was interrupted.

`--log-file PATH` adds the last 40 lines of a log. Recognized secrets (pairing
URLs, bearer/authorization values, key material, token runs of 43 or more
characters) are hidden. `doctor` exits 1 when any check is `error`. `--json` prints
`root`, `versions`, `profile`, `helpers`, `checks`, `hostServices` and, with a log
file, `recentErrors`.

For live local diagnostics, run `poracode logs --follow` with the same
`--base-dir` as the server. `--lines N` selects the initial tail (default
100 lines); `--log-file PATH` selects another regular local
file. This reads files only: it does not start or contact an owner, open the
database, or prove a server is running. Symlink files are refused. Following
waits for complete lines, notices file replacement/truncation, and exits on
Ctrl+C/SIGTERM. While waiting for a missing file it does not start a server.

`logs --json` emits newline-delimited objects with `formatVersion: 1`,
`view: "local-log"`, `kind: "line" | "notice"`, and `text`. The server redacts
pairing links, tokens and key material as it writes, and `logs` hides what it
recognizes again; arbitrary secrets in application prose may remain, so review
before sharing. A partial leading tail fragment is omitted, and a followed line
larger than 64 KiB arrives in pieces. This bounded diagnostic view is not a
complete log export and does not recover missed rotated files. Reading/output
failures exit nonzero.

Local administration also works with a running desktop owner. Select the
app's exact profile namespace using `--base-dir`; provider configuration/auth,
clients, independent pairing grants, plugin/MCP and session commands use the
existing host and stores. Main keeps the owner lease and native key adoption;
its host serves the authenticated administration listener
and joins cancelled work before closing. No second database writer is opened.
An older owner without administration refuses and stays running.

Desktop attach through legacy `pair`/`connect`, standalone `stop`/`upgrade`,
and service management remain separate. Use `pairings create` for an independent
client grant. That does not enable LAN access, change the endpoint, or rotate
the Settings QR; other devices still need the desktop's supported remote-access
configuration and a reachable route.

### 8.2 `backup`

`poracode backup --to <directory>` copies one owned data root into a new folder
outside it and then verifies the copy. It holds a snapshot of the databases, the
settings, the attachments, the logs and, on a system without a keychain, the key of
the saved credentials (`secret-key.headless`). Only you can read it. Keep it private.
Worktrees are not part of it, because Git owns them. `poracode-backup.json` records
the source, the schema version, where the credential key is, and the digests.

Stop the server first; a running owner is refused.

**Restore.** Stop the server, move `<namespace>.host-v1` away, put the backup in its
place and start the server. The copy works only at the path that it came from.

`poracode backup --out <directory>` copies only the database, the fencing epoch and
the settings, with their digests in `backup-manifest.json`. With `--allow-live` it
copies while the server runs and can miss the latest changes.

## 9. Upgrade / rollback

`poracode upgrade --from <archive> [--prefix <path>]` installs a self-contained
archive that you downloaded. `poracode update` (§2.1) downloads and verifies one,
and uses the same steps when a server runs or a service is registered:

1. validate and extract the archive into `<prefix>/releases/<id>`;
2. ask the candidate host which migrations the profile needs;
3. drain the authenticated owner. It must belong to the `current` release and, with
   a service, to that service;
4. when a forward-only migration is pending, write a consistent copy of the
   profile (without `worktrees/`) to `<prefix>/backups/<id>-pre-migration`;
5. swap `<prefix>/current` and start the candidate with admission held, through the
   service manager when a service is registered;
6. admit it only after it proves the exact expected build (version, host SHA-256,
   release directory, data root, owner generation) over the mutually authenticated
   control surface.

`/healthz` never qualifies an upgrade, and the owned data root is untouched by the
swap. A server that runs under your own systemd unit needs the steps in §4.1.

A failure after the drain and before the swap starts the previous host again and
verifies it. After the swap nothing is rolled back automatically, because the new
host may already have changed the data: the journal keeps its phase, both releases
and the data stay, and you finish with `upgrade --resume`. A backup is never
restored automatically over accepted newer writes.

Crash recovery: every phase is journalled in `<prefix>/upgrade-journal.json`
before it runs. The file is written beside the old one, synced and renamed, so a
reader sees the old or the new complete journal and never a torn write. The
journal contains no secrets (prefix, release paths, phase, expected version/SHA,
backup path) and has mode 0644 so that the service user can read it. While an
upgrade is unfinished, a release under the prefix starts only when the journal
allows it. A journal that is unreadable, not a regular file, not format 1, or
carries an unknown phase refuses every upgrade; inspect the installation yourself.
Recovery is explicit, never automatic:

```sh
poracode doctor                              # phase, release and what to do
poracode upgrade --resume --from <archive>   # before the drain: safe restage
poracode upgrade --resume --confirm          # after the swap: re-verify, finish
poracode upgrade --abandon-journal --confirm
```

An upgrade that stopped between drain and swap needs both `--from` and
`--confirm`. Recovery takes the prefix lock and checks the journal, the releases,
the backup and the running owner again before it acts; a changed record is refused.
`--abandon-journal` removes only the journal (never `current`, releases, or data).
When the interrupted release is already `current`, it needs a live owner that
proves it is the admitted, ready server of that release. `--confirm` is an explicit
operator override, not evidence that no server process is running.

Once a newer release has migrated the data (schema/custody), an older release
refuses future formats — downgrade across a data migration is unsupported.

## 10. Support matrix and qualification status

The standalone server is built for **macOS (darwin-arm64, darwin-x64)**,
**Linux glibc (linux-x64, linux-arm64)**, and **Windows (win32-x64)**, with musl
target keys (`linuxmusl-*`) resolved at runtime by glibc detection; a target is
published only when its release-matrix leg produced and qualified it. Windows
x64 is built and qualified natively on a Windows runner (win32-arm64 is not
advertised). The minimum systems are in §2 and the Windows install path is in §3.3.
WSL projects are reached through the Windows host (`wsl.exe`), not by running this
server inside a distro. Unsupported targets fail closed.

Qualification is per frozen artifact. The install uses the artifact's own shipped
installer (§3.3, Node.js >= 26.13, no checkout); the source checkout only supplies
the harness that exercises that installed prefix. The self-contained archive runs
through the same harness with `--standalone` and no Node on `PATH`:

```sh
# 1. Install the frozen bytes with the artifact's own shipped installer per
#    §3.3, then run the end-to-end loop from the checkout (doctor, boot, health,
#    pair, one PTY thread turn, SIGTERM drain with lease release; with
#    --standalone also an upgrade of the same prefix). On Windows the drain is
#    the authenticated `stop` command and the turn runs in ConPTY.
node scripts/server-install-qualification.mjs --tarball <tarball> \
  --prefix <prefix> --artifact <server-artifact.json>

# 2. Qualify the publishable launcher against the same bytes (real npm pack,
#    empty external cwd, verified cache install, doctor through the bin).
node scripts/poracode-cli-qualification.mjs --runtime-tarball <tarball>

# 3. On the self-contained archive: every administration and task command
#    against the real host with a scripted agent, then the background service
#    of a disposable machine.
node scripts/cli-host-qualification.mjs --prefix <prefix>
node scripts/service-qualification.mjs --prefix <prefix> --disposable
```

The harness verifies the installed prefix against the artifact's own
`server-artifact.json` (tarball sha256, version, web client, native-overlay
versions, and the shipped installer/unit closure), so a tarball that cannot
follow §3.3 fails qualification. Running these from a source checkout verifies
the recipe; it does not by itself qualify released bytes — a platform is
qualified only when its leg installs the frozen artifact's own bytes (uploaded
artifact plus the published checksum) and passes these steps on that platform.

The release workflow runs these legs per machine family and promotes the exact
qualified bytes; it never rebuilds a lookalike after tests. Status of the gates
that are wired but not yet proven for a released artifact:

- **npm publication** is gated behind the repository's `NPM_PUBLISH_ENABLED`
  setting and the `publish-npm.yml` trusted publisher. The first version must be
  published by a maintainer (`node scripts/npm-claim-placeholder.mjs --publish`)
  because trusted publishing only applies to an existing package; until then
  `npx poracode` is not available and §2.1 or §3 is the supported path.
- **Self-contained archives** are built and qualified per target from the same
  qualified bytes (§2); a target without its archive leg is not published.
- **Package managers**: `publish-package-managers.yml` (manual, plain releases
  only) renders a Homebrew formula (`poracode-cli`) and cask (`poracode`), a
  Scoop manifest, winget manifests and an AUR `poracode-cli-bin` PKGBUILD from
  the release's own `SHA256SUMS` (`scripts/package-managers.mjs`), and pushes
  each one only when its repository variable or credential is configured.
  Package-managed CLIs update through their package manager; `poracode update`
  refuses them.
- **Platform qualification** is per artifact: install the frozen bytes on the
  target with the artifact's own shipped installer (§3.3) and run the harness
  steps above against that prefix; do not describe a platform as qualified
  until its leg passes.
- **Upgrade from a published N−1** requires a previous published release and is
  exercised then; the qualification loop's upgrade phase uses a staged distinct
  release and is not an N−1 claim.
- **Power-loss durability** is not implemented or claimed; the upgrade journal
  guarantees process-crash atomicity only (§9).
- **Not shipped yet**: Windows code signing (SmartScreen warns on unsigned
  installers); a hosted relay such as T3 Connect (`--relay-url` takes a
  self-hosted relay); Nix/nixpkgs packaging; desktop AUR and Nix packages
  (they need a way to turn off the desktop updater); and publishing the
  container image to `ghcr.io`.
