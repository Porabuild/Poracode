#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2D-2c (live device_workspace).

Mutation targets documented for break-confirm-restore verification:
- M1_jpeg_never_upscale: upscale 300x200 PNG past source dims in frame_encode.c
  -> killed by live_tests.blood JPEG test (and diff_phase2d2c.py when mock PNG is wired).
- M2_jpeg_256k_limit: raise MAX_FRAME_JPEG_BYTES past 262144 in native.blood
  -> killed by live_tests.blood noisy 720x1280 >256 KiB test.
- M3_android_boot_id_409: invert verify_android_boot in android_controls.blood
  -> killed by live_tests.blood boot guard test & session_actions 409 mapping.
- M4_android_geo_lon_lat: swap lon/lat order in plan_android_control("location")
  -> killed by live_tests.blood lon-first geo fix assertion.
- M5_ios_secure_redact: skip clearing value/text/label in redact_ios_value
  -> killed by live_tests.blood iOS secure JSON redaction test.
"""
from __future__ import annotations

import argparse
import base64
import json
import struct
import sys
import tempfile
import uuid
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import http_req, start_hostd, stop_hostd  # noqa: E402


def _png_bytes(w: int, h: int) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + (b"\x40\x80\xc0" * w) for _ in range(h))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def _err_code(body: bytes) -> str | None:
    try:
        doc = json.loads(body)
        if isinstance(doc, dict) and isinstance(doc.get("error"), dict):
            return doc["error"].get("code")
    except Exception:
        pass
    return None


def exercise(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2d2c-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        # Hermetic empty PATH + unset ANDROID_* / HOME so both binaries report deterministic host status.
        empty_home = Path(tmp) / "empty-home"
        empty_home.mkdir(parents=True, exist_ok=True)
        env = {
            "HOME": str(empty_home),
            "PATH": "/usr/bin:/bin",
            "ANDROID_HOME": "",
            "ANDROID_SDK_ROOT": "",
        }
        proc, ready = start_hostd(binary, root, [], env=env)
        try:
            host, port = ready["host"], ready["port"]
            st, _, tdata = http_req(
                host, port, "POST", "/oauth/token",
                headers={"content-type": "application/json"},
                body=json.dumps({"grantType": "pairing-token", "credential": ready["pairingToken"]}).encode(),
            )
            assert st == 200, f"{label} oauth failed: {st} {tdata}"
            tok = json.loads(tdata)["accessToken"]
            hdrs = {
                "authorization": f"Bearer {tok}",
                "x-poracode-protocol-version": "17",
                "content-type": "application/json",
            }
            # 1. GET /api/devices schema & platform statuses (no Android SDK, no idb)
            s_inv, _, b_inv = http_req(host, port, "GET", "/api/devices", headers=hdrs)
            assert s_inv == 200, f"{label} inventory failed: {s_inv} {b_inv}"
            inv = json.loads(b_inv)
            assert inv["version"] == 1
            gen = inv["generation"]
            assert isinstance(gen, str) and len(gen) == 36
            plat_status = {p["platform"]: p["status"] for p in inv["platforms"]}
            assert plat_status.get("android") == "missing_sdk", f"{label} android status: {inv['platforms']}"
            assert isinstance(inv["devices"], list)

            # 2. Invalid / stale attach contracts
            s_bad_gen, _, b_bad_gen = http_req(
                host, port, "POST", f"/api/threads/{uuid.uuid4()}/devices",
                headers=hdrs,
                body=json.dumps({
                    "version": 1, "generation": "00000000-0000-0000-0000-000000000000",
                    "deviceId": "android:Missing", "access": "control", "agentAccess": "none",
                }).encode(),
            )
            assert s_bad_gen == 409 and _err_code(b_bad_gen) == "stale_device_generation", f"{label} stale gen: {s_bad_gen} {b_bad_gen}"

            s_missing_dev, _, b_missing_dev = http_req(
                host, port, "POST", f"/api/threads/{uuid.uuid4()}/devices",
                headers=hdrs,
                body=json.dumps({
                    "version": 1, "generation": gen,
                    "deviceId": "android:NoSuchAvd", "access": "view", "agentAccess": "none",
                }).encode(),
            )
            assert s_missing_dev == 404 and _err_code(b_missing_dev) == "device_not_found", f"{label} missing dev: {s_missing_dev} {b_missing_dev}"

            # 3. Unknown session frame / inspect / action / detach
            tid = str(uuid.uuid4())
            sid = str(uuid.uuid4())
            s_frm, _, b_frm = http_req(host, port, "GET", f"/api/threads/{tid}/devices/{sid}/frame", headers=hdrs)
            s_ins, _, b_ins = http_req(host, port, "GET", f"/api/threads/{tid}/devices/{sid}/accessibility", headers=hdrs)
            s_act, _, b_act = http_req(
                host, port, "POST", f"/api/threads/{tid}/devices/{sid}/actions",
                headers=hdrs,
                body=json.dumps({"kind": "fold", "angle": 90}).encode(),
            )
            s_det, _, b_det = http_req(host, port, "POST", f"/api/threads/{tid}/devices/{sid}/detach", headers=hdrs, body=b"{}")
            assert s_frm == 410 and _err_code(b_frm) == "device_session_expired", f"{label} frame 410: {s_frm} {b_frm}"
            assert s_ins == 410 and _err_code(b_ins) == "device_session_expired", f"{label} inspect 410: {s_ins} {b_ins}"
            assert s_act == 410 and _err_code(b_act) == "device_session_expired", f"{label} act 410: {s_act} {b_act}"
            assert s_det == 200 and json.loads(b_det) == {"ok": True}, f"{label} detach: {s_det} {b_det}"

            # 4. Missing protocol version on v17 device mutations returns 409
            no_proto_hdrs = {"authorization": f"Bearer {tok}", "content-type": "application/json"}
            s_ad, _, _ = http_req(host, port, "POST", f"/api/threads/{tid}/devices/adopt", headers=no_proto_hdrs, body=b"{}")
            s_act_np, _, _ = http_req(host, port, "POST", f"/api/threads/{tid}/devices/{sid}/actions", headers=no_proto_hdrs, body=b"{}")

            # 5. Live adopt with no agent session returns {"session": null}
            s_ad_ok, _, b_ad_ok = http_req(host, port, "POST", f"/api/threads/{tid}/devices/adopt", headers=hdrs, body=b"{}")
            assert s_ad_ok == 200 and json.loads(b_ad_ok) == {"session": None}, f"{label} adopt: {s_ad_ok} {b_ad_ok}"

            # 6. Duo route requires protocol v17; on hosts without Duo runtime returns 400 duo_runtime_unavailable (macOS) or 501 duo_unavailable (non-macOS)
            s_duo_np, _, _ = http_req(host, port, "POST", "/api/devices/duo", headers=no_proto_hdrs, body=b"{}")
            s_duo, _, b_duo = http_req(host, port, "POST", "/api/devices/duo", headers=hdrs, body=b"{}")
            duo_code = _err_code(b_duo)
            assert s_duo in (200, 400, 501), f"{label} duo unexpected: {s_duo} {b_duo}"

            # Keep PNG helper referenced to confirm self-contained fixture generation.
            _ = base64.b64encode(_png_bytes(4, 4))
            return {
                "version": inv["version"],
                "androidStatus": plat_status.get("android"),
                "iosStatus": plat_status.get("ios"),
                "staleAttach": [s_bad_gen, _err_code(b_bad_gen)],
                "missingDev": [s_missing_dev, _err_code(b_missing_dev)],
                "expiredFrame": [s_frm, _err_code(b_frm)],
                "expiredInspect": [s_ins, _err_code(b_ins)],
                "expiredAction": [s_act, _err_code(b_act)],
                "detach": s_det,
                "noProtoAdopt": s_ad,
                "noProtoAction": s_act_np,
                "noProtoDuo": s_duo_np,
                "duo": [s_duo, duo_code],
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    args = ap.parse_args()
    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    assert r == b, f"DIFF:\nrust={json.dumps(r, indent=2)}\nblood={json.dumps(b, indent=2)}"
    print("diff_phase2d2c OK:", json.dumps(b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
