# The Windows IR export contains the bootstrap resource

- **Upstream:** `anomalyco/blood@v0.0.30`
- **Platforms:** Windows MSVC target, including cross-compilation
- **State:** Reproduced on macOS arm64 with the Windows x64 target on 0.0.25, 0.0.28 and 0.0.30.
- **Tracking:** [#13188](https://github.com/anomalyco/blood/issues/13188) (filed under `SDSLeon`, reproduced on `0.0.28`; related: [#1162](https://github.com/anomalyco/blood/issues/1162), [#2276](https://github.com/anomalyco/blood/issues/2276)). Upstream closed it as not planned on 2026-12-31 in a bulk triage pass, without a fix.
- **Tag:** `UPSTREAM(blood/windows-resource-export)`

## Cause

Directory-mode `--emit ir` creates `blood0.res` for the compiler bootstrap.
The package's icon and version appear in `blood-embed.res` only at final link.
Blood deletes that private stage when the linker exits.

## Repro

From the repository root with Blood 0.0.30 on PATH, run in a subshell.

```sh
(
  set -eu
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  export BLOOD_DB="$scratch/db" BLOOD_CACHE_DIR="$scratch/cache" BLOOD_PKG_CACHE="$scratch/packages"
  mkdir "$scratch/app"
  cp build/icon.ico "$scratch/app/icon.ico"
  cd "$scratch/app"
  cat >package.blood <<'PKG'
Package {
    name: "poracode-winres"
    version: "1.2.3"
    toolchain: "0.0.30"
    entry: "winres.main"
    caps: []
    windows: Windows { icon: "icon.ico", product: "Poracode", description: "Poracode Test Helper", company: "Porabuild" }
}
PKG
  printf 'namespace winres\npub fn main() -> u8 { 0 }\n' >main.blood
  blood build winres.main --emit ir --target x86_64-pc-windows-msvc --release -o "$scratch/export"
  python3 - "$scratch/export/blood0.res" <<'PY'
import sys
from pathlib import Path
data = Path(sys.argv[1]).read_bytes()
for value in ("blood0.exe", "Poracode Test Helper"):
    print(value, value.encode("utf-16le") in data)
PY
)
```

Observed `blood0.exe True` and `Poracode Test Helper False`.

## Proposed fix

Expose an option to export the package resource with the intended output basename independently of the bootstrap.

## Workaround

`crates/contracts/winres/verify.py` selects `compiler_probe.rs` as a test-only
Clang driver to retain the real resource. Windows links an executable.
Other hosts link just the resources in a PE DLL with the Rust toolchain's
LLD. The Windows loader tests still require a Windows runner.

## Removal

- [ ] Verify a supported export includes the package icon, description and version.
- [ ] Remove the link observer and its tags. Keep the independent Rust reference and PE checks.
- [ ] Repeat all nine guarded resource tests and their mutations on Windows.
