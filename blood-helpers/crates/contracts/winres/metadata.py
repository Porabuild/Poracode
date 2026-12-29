"""Supply Windows identity fields when staging a Blood executable package."""

from __future__ import annotations

import json
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
ASSETS = ROOT / "native/crates/poracode-winres/assets"


def channel_assets(release: str | None, legacy: str | None) -> tuple[Path, str]:
    # The current variable has priority even when set to an unknown channel.
    channel = (release or "").strip() or (legacy or "").strip()
    if channel.isascii() and channel.lower() == "nightly":
        return ASSETS / "poracode-nightly.ico", "Poracode Nightly"
    return ASSETS / "poracode.ico", "Poracode"


def validate_icon(data: bytes) -> None:
    if len(data) < 6 or data[:4] != b"\0\0\1\0":
        raise ValueError("invalid ICO header")
    (count,) = struct.unpack_from("<H", data, 4)
    if not count or count > 64 or len(data) > 4 * 1024 * 1024 or len(data) < 6 + 16 * count:
        raise ValueError("invalid ICO directory")
    for i in range(count):
        size, offset = struct.unpack_from("<II", data, 6 + 16 * i + 8)
        if not size or offset + size > len(data):
            raise ValueError("icon image lies outside the file")


def stage_icon(package: Path, source: Path) -> None:
    icon = source.read_bytes()
    validate_icon(icon)
    (package / "icon.ico").write_bytes(icon)


def windows_fields(package: Path, description: str, env: dict[str, str]) -> str:
    """Return a manifest member and stage its package-relative icon."""
    source, product = channel_assets(env.get("PORACODE_RELEASE_CHANNEL"), env.get("PORACODE_CHANNEL"))
    stage_icon(package, source)
    fields = {"icon": "icon.ico", "product": product, "description": description, "company": "Porabuild"}
    rendered = ", ".join(f"{key}: {json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
    return f"windows: Windows {{ {rendered} }}"
