"""Resolve the same Rust helpers and storage registry as the host launcher."""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parent
RESOURCES = REPO / "resources"


def registry(write=False):
    # This file is pure data. Node supports its TS directly, no renderer build.
    snippet = """
        import { LATEST_SCHEMA_VERSION, computeDatabaseRegistryDigest }
            from './src/shared/host/db/databaseRegistry.ts';
        console.log(LATEST_SCHEMA_VERSION, computeDatabaseRegistryDigest());
    """
    schema, digest = subprocess.check_output(
        ["node", "--input-type=module", "-e", snippet], cwd=REPO, text=True
    ).split()
    version = json.loads((REPO / "package.json").read_text())["version"]
    expected = f'''/// Matched to the existing host database registry at build time.
namespace shell_desktop

pub const SCHEMA: u64 = {schema}
pub const REGISTRY_DIGEST: str = "{digest}"
pub const APP_VERSION: str = "{version}"
'''
    path = ROOT / "packages/shell_desktop/registry.blood"
    if write:
        path.write_text(expected)
    if path.read_text() != expected:
        raise SystemExit("Host registry changed. Review compatibility and run blood/scripts/desktop.py --generate")


def stage_helpers(dest):
    arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
    system = "linux" if sys.platform.startswith("linux") else sys.platform
    target = f"{system}-{arch}"
    suffix = ".exe" if os.name == "nt" else ""
    target_dir = "darwin-universal" if system == "darwin" else target
    helpers = dest / "libexec"
    helpers.mkdir(parents=True, exist_ok=True)
    for name in ("hostd", "credstore", "execd"):
        folder = RESOURCES / name
        binary = "poracode-" + name + suffix
        if name == "execd":
            manifest = json.loads((folder / "manifest.json").read_text())
            entry = manifest["targets"][target]
            src = folder / entry["relativePath"]
            if hashlib.sha256(src.read_bytes()).hexdigest() != entry["sha256"]:
                raise ValueError(f"{name} binary does not match the manifest")
        else:
            src = folder / target_dir / binary
        if not src.is_file():
            raise SystemExit(f"Run node scripts/prepare-{name}.mjs --host-only to stage {target}")
        temp = helpers / (binary + ".staging")
        shutil.copy2(src, temp)
        temp.replace(helpers / binary)


if __name__ == "__main__":
    registry(sys.argv[1:] == ["--generate"])
