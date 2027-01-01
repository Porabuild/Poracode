"""Use an isolated CLI fixture to refresh account quota without any sign-in."""

import http.client
import json
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from diff_integration_phase6_live import host


def exercise(binary, regressions=False):
    program = (
        "fx",
        f"#!{sys.executable}\n"
        + r"""
import json, os, sys
if sys.argv[1:] == ["usage","--json","--period","month"]:
    assert os.environ["FX_AUTO_UPGRADE"] == "0" and os.environ["FX_NO_OPEN_BROWSER"] == "1"
    import time
    from pathlib import Path
    if (Path.home()/"timeout").exists():
        time.sleep(60)
    if (Path.home()/"invalid").exists():
        print("not JSON")
        sys.exit(0)
    if (Path.home()/"overflow").exists():
        print("x" * (2 * 1024 * 1024 + 1))
        sys.exit(0)
    if (Path.home()/"fail").exists():
        print('{"kind":"usage","status":"ready"}')
        sys.exit(17)
    time.sleep(.1)
    print(json.dumps(dict(kind="usage",status="ready",source="ai_gateway",private="must-not-leak",
                          budget=dict(period="weekly",limit=100,spent=42),totals=dict(spend=42,total_tokens=321))))
elif "--version" in sys.argv:
    print("1.2.3")
else:
    sys.exit(1)
""",
    )
    with host(binary, agent=program) as (c, _, root):
        result = c.call(
            "/api/git/call",
            {"procedure": "refreshProviderUsage", "payload": {"providerIds": [program[0]], "force": True}},
        )["result"]
        assert not result["fromCache"] and len(result["snapshots"]) == 1, result
        snapshot = result["snapshots"][0]
        assert "must-not-leak" not in json.dumps(result)
        assert snapshot["providerId"] == program[0] and snapshot["status"] == "ok", snapshot
        assert snapshot["windows"][0]["usedPercent"] == 42
        assert snapshot["tokens"]["total"] == 321 and snapshot["cost"]["amount"] == 42
        if regressions:

            def refresh(payload):
                answer = c.call("/api/git/call", {"procedure": "refreshProviderUsage", "payload": payload})[
                    "result"
                ]
                assert not answer["fromCache"]
                return next(row for row in answer["snapshots"] if row["providerId"] == program[0])

            with ThreadPoolExecutor(2) as pool:
                results = list(pool.map(refresh, [{}, {"providerIds": [program[0]]}]))
            assert all(item["windows"][0]["usedPercent"] == 42 for item in results)
            for condition in ("fail", "invalid", "overflow"):
                marker = root.parent / condition
                marker.touch()
                failed = refresh({})
                assert failed["status"] == "error" and failed["windows"] == [], (condition, failed)
                marker.unlink()
            # Exercise the actual owner deadline. The normal fixture client
            # times out at 10s, before the 15s owner deadline.
            marker = root.parent / "timeout"
            marker.touch()
            conn = http.client.HTTPConnection(c.host, c.port, timeout=20)
            try:
                conn.request(
                    "POST",
                    "/api/git/call",
                    json.dumps({"procedure": "refreshProviderUsage", "payload": {}}),
                    {**c.headers, "x-poracode-command-id": str(uuid.uuid4())},
                )
                reply = conn.getresponse()
                assert reply.status == 200
                cards = json.loads(reply.read())["result"]["snapshots"]
                assert any(row["providerId"] == program[0] and row["status"] == "error" for row in cards)
            finally:
                conn.close()
                marker.unlink()
            assert refresh({})["status"] == "ok"
            # The executable still resolves, but its interpreter cannot launch.
            (root.parent / program[0]).write_text(f"#!{root.parent}/missing-interpreter\n")
            assert refresh({})["status"] == "error"
        print(binary.name, "live quota OK")


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        if arg != "--owner-regressions":
            exercise(Path(arg), "--owner-regressions" in sys.argv)
