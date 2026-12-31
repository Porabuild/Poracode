"""Run one guarded window test on a machine with a graphical session.

Only the test process registers a temporary chord. Events are addressed to
that process's own Window handles. No global keyboard simulation is needed.
"""

import argparse
import shutil
import sys
from urllib.parse import urlsplit

from isolated_workspace import SOURCE, isolated_workspace, run_guarded


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", action="store_true", help="read the mock host link from stdin")
    options = parser.parse_args()
    with isolated_workspace("window") as (work, env):
        test = "packages/shell_desktop/quick_native_tests.blood"
        shutil.copyfile(SOURCE / "tests/quick_window_native.blood", work / test)
        targets = [test]
        if options.owner:
            data = sys.stdin.buffer.read(16385)
            url = urlsplit(data.decode("utf8"))
            if (env.get("PORACODE_MOCK_AGENTS") != "1" or len(data) > 16384
                    or url.hostname != "127.0.0.1" or url.scheme != "http"):
                raise RuntimeError("expected an isolated mock host on loopback")
            secret = work.parent / "pairing-url"
            with secret.open("xb") as file:
                file.write(data)
            secret.chmod(0o600)
            extra = "packages/shell_desktop/quick_owner_tests.blood"
            shutil.copyfile(SOURCE / "tests/quick_window_owner.blood", work / extra)
            targets.append(extra)
        run_guarded(work, env, targets)


if __name__ == "__main__":
    main()
