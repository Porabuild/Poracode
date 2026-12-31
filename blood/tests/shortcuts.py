#!/usr/bin/env python3
"""Exercise the installed desktop reader under a disposable profile lease."""
from pathlib import Path
import json
import re
import tempfile
from managed import TMP, isolated, run


def content(path):
    return json.loads(path.read_text(encoding="utf-8"))


def exercise(folder):
    base = folder / "Keybindings Ω"
    path = base / "keybindings.json"
    env = isolated(folder, base)
    resources = Path(__file__).resolve().parents[1] / "packages/protocol/defaults.blood"
    data = dict(re.findall(r'^pub const (\w+): str = r#"(.*)"#$', resources.read_text(encoding="utf-8"), re.M))
    shipped = json.loads(data["DEFAULT_KEYBINDINGS"])
    expected = json.loads(data["BACKFILL_COMMAND_IDS"])

    run(folder, env)
    assert content(path) == shipped
    assert path.read_bytes().endswith(b"\n")

    def rewrite(bindings):
        path.write_text(json.dumps({"version": 1, "keybindings": bindings}), encoding="utf-8")
        run(folder, env)
        body = content(path)
        assert path.read_bytes() == (json.dumps(body, indent=2, ensure_ascii=False) + "\n").encode()
        assert body["version"] == 1
        return body["keybindings"]

    custom = {"command": "settings.open", "key": "Ctrl+,"}
    actual = rewrite([custom])
    additions = [item for item in shipped["keybindings"] if item["command"] in expected]
    assert actual == [custom, *additions]
    assert set(expected) <= {item["command"] for item in actual}
    before = path.read_bytes()
    run(folder, env)
    assert before == path.read_bytes()

    def chords(name):
        return [item["key"] for item in actual if item["command"] == name]

    assert chords("thread.new") == ["Ctrl+N", "Ctrl+Shift+O"]
    assert chords("thread.new.panel") == ["Ctrl+Alt+N"]
    assert chords("editor.toggle-markdown-preview") == ["Ctrl+Shift+V"]
    assert chords("quick-composer.toggle") == ["Ctrl+Shift+Space"]
    assert chords("files.toggle") == ["Ctrl+Shift+E"]
    assert chords("sidebar.toggle") == ["Ctrl+B"]
    assert chords("browser.toggle") == ["Ctrl+Shift+B"]
    assert chords("thread.rename") == ["Ctrl+Alt+R"]
    assert chords("project.add") == ["Ctrl+O"]
    assert chords("find.open") == ["Ctrl+F"]
    assert chords("thread.next") == ["Ctrl+Shift+]", "Ctrl+PageDown"]
    assert chords("thread.previous") == ["Ctrl+Shift+[", "Ctrl+PageUp"]
    assert len(chords("tab.next")) == len(chords("tab.previous")) == 3

    toggle = {"command": "composer.toggle-fast", "key": "Ctrl+F", "mac": "Meta+F", "when": "composerFocus"}
    previous = {"command": "thread.search.open", "key": "Ctrl+Alt+G", "mac": "Meta+Alt+G", "when": "notTyping"}
    assigned = {"command": "palette.open", "key": "Ctrl+K", "mac": "Meta+K"}
    actual = rewrite([assigned, previous, toggle])
    assert assigned in actual and not any(b["command"] == "thread.search.open" for b in actual)
    assert {**previous, "command": "palette.open"} in actual
    assert [b for b in actual if b["command"] == "composer.toggle-fast"] == [
        {**toggle, "key": "Ctrl+Shift+F", "mac": "Meta+Shift+F"}
    ]
    for action in ["composer.toggle-fast", "composer.cycle-effort"]:
        authored = {"command": action, "key": "Ctrl+E", "when": "composerFocus"}
        actual = rewrite([authored])
        assert [b for b in actual if b["command"] == action] == [authored]
        assert set(expected) <= {b["command"] for b in actual}

    for untouched in ["{ not valid json", '{"version":2,"keybindings":[]}']:
        path.write_text(untouched, encoding="utf-8")
        run(folder, env)
        assert path.read_bytes() == untouched.encode()

    print("PASS  desktop shortcuts, all additive migrations, custom and invalid profiles")


if __name__ == "__main__":
    TMP.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="shortcuts-", dir=TMP) as root:
        exercise(Path(root))
