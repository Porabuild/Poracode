"""Compare the unauthenticated direct-loopback metrics boundary on both owners."""
import argparse
import json
from pathlib import Path
import tempfile

from diff_common import http_req, start_hostd, stop_hostd


def metrics(binary, *, proxies=None, environment=None):
    with tempfile.TemporaryDirectory(prefix="poracode-metrics-") as home:
        root = Path(home) / "profile"
        root.mkdir()
        flags = [] if proxies is None else ["--trusted-proxies", proxies]
        env = {"HOME": home, "PATH": "/usr/bin:/bin"}
        if environment is not None:
            env["PORACODE_REMOTE_TRUSTED_PROXIES"] = environment
        proc, ready = start_hostd(binary.resolve(), root, flags, env=env)
        try:
            endpoint = ready["host"], ready["port"]
            assert http_req(*endpoint, "GET", "/healthz")[0] == 200
            results = []
            for headers in ({}, {"X-Forwarded-For": "127.0.0.1"}, {"Forwarded": "for=192.0.2.1"},
                            {"X-Real-IP": "127.0.0.1"}, {"X-Poracode-Relay-Request": "unverified"}):
                status, _, raw = http_req(*endpoint, "GET", "/metrics", headers=headers)
                body = json.loads(raw)
                if status == 403:
                    assert "ownerGeneration" not in body
                    if "X-Poracode-Relay-Request" in headers:
                        # Both listeners reject a forged marker before metrics routing.
                        assert body["error"]["code"] in ("forward_dispatch_rejected", "forbidden"), body
                    else:
                        assert body["error"]["code"] == "metrics_loopback_only", (headers, body)
                results.append(status)
            return results
        finally:
            stop_hostd(proc)


def compare(binary):
    blocked = [403] * 5
    direct = [200, 403, 403, 403, 403]
    assert metrics(binary) == direct
    assert metrics(binary, proxies="127.0.0.1") == blocked
    assert metrics(binary, proxies="192.0.2.2, 127.0.0.0/8") == blocked
    assert metrics(binary, environment="127.0.0.1") == blocked
    assert metrics(binary, proxies="192.0.2.0/24", environment="127.0.0.1") == direct
    print(binary.name, "25 metrics cases OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binaries", type=Path, nargs="+")
    for binary in parser.parse_args().binaries:
        compare(binary)
