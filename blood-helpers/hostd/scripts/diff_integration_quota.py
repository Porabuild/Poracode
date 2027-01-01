"""Use an isolated CLI fixture to refresh account quota without any sign-in."""

import json
import sys
from pathlib import Path

from diff_integration_phase6_live import host


def exercise(binary):
    program = (
        "fx",
        f"#!{sys.executable}\n"
        + r"""
import json, os, sys
if sys.argv[1:] == ["usage","--json","--period","month"]:
    assert os.environ["FX_AUTO_UPGRADE"] == "0" and os.environ["FX_NO_OPEN_BROWSER"] == "1"
    print(json.dumps(dict(kind="usage",status="ready",source="ai_gateway",private="must-not-leak",
                          budget=dict(period="weekly",limit=100,spent=42),totals=dict(spend=42,total_tokens=321))))
elif "--version" in sys.argv:
    print("1.2.3")
else:
    sys.exit(1)
""",
    )
    with host(binary, agent=program) as (c, _, _):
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
        print(binary.name, "live quota OK")


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        exercise(Path(arg))
