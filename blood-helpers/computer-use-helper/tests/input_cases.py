"""Protocol vectors for helper processes and the two isolated test hosts."""

MISSING = {"id": -3107, "app": "NeverRunning"}
POINT = {"x": 1.5, "y": 2.0}
MODE = {"mode": "background", "verify": "fast"}
FIELDS = {
    "get_window": {},
    "activate_window": {},
    "get_window_state": {
        "include_screenshot": True,
        "include_text": False,
        "max_dimension": 1024,
        "format": "png",
        "tree_max_nodes": 42,
    },
    "click": dict(POINT, click_count=1, mouse_button="left", **MODE),
    "scroll": dict(POINT, scrollX=1, scrollY=3, **MODE),
    "drag": {
        "from_x": 2,
        "from_y": 1,
        "to_x": 4,
        "to_y": 5,
        "mode": "background",
        "steps": 4,
        "verify": "none",
    },
    "type_text": dict(text="A\n東", **MODE),
    "press_key": dict(key="Ctrl+F1", **MODE),
    "invoke_element": {"element_id": "s1:1", "action": "invoke"},
    "set_element_value": {"element_id": "s1:1", "value": "changed"},
    "find_elements": {
        "role": "button",
        "name": "undo",
        "automation_id": "b",
        "text": "text",
        "max_results": 3,
        "snapshot_id": "s1",
    },
}
VALUES = (
    None,
    True,
    False,
    0,
    -1,
    0.5,
    2**32,
    2**63,
    2**64 - 1,
    [],
    [1],
    {},
    {"unknown": True},
    "",
    "-",
    " 12 ",
    "A\n💡",
    "edit",
    "null",
    "a\x00b",
    "1.5",
    "+7",
    "-0",
    "nan",
    "0e+999x",
)


def corpus():
    # The non-existent target ensures every valid request ends at the same
    # window resolution boundary. Invalid fields must fail before that point.
    for action, extra in FIELDS.items():
        spec = {"window": MISSING, **extra}
        sequence = list(spec.values())
        for n in range(len(sequence) + 1):
            yield action, sequence[:n]
        yield action, [*sequence, "extra"]
        for field in spec:
            yield action, {k: v for k, v in spec.items() if k != field}
            for value in VALUES:
                yield action, {**spec, field: value}
    for key in ("app", "id", "title"):
        for value in (*VALUES, "18446744073709551616", "-9223372036854775808", "000001", "-1.", "+", "  "):
            yield "get_window", {**MISSING, key: value}
            yield "click", {"window": {**MISSING, key: value}, **POINT}
    for name in ("left", "right", "l", "r", "middle", "m", "unknown", "primary", " Right "):
        yield "click", {"window": MISSING, **POINT, "mouse_button": name}
    for key in (
        "a",
        "option+escape",
        "cmd++",
        "a+b+c",
        "shift",
        "ALT+Ctrl",
        "space",
        "control+",
        "a++b",
        "💡",
        "é",
        "e\u0301",
        "f00",
        "f1",
        "F24",
        "f25",
        "kp_0",
        "numpad9",
    ):
        yield "press_key", {"window": MISSING, "key": key}


def packets():
    """Read-only requests and invalid inputs that never reach native input."""
    for version in (0, 1, 2, 3, 4, 5, 2**32, -1, 1.2, "4", None):
        yield "hello", {"protocolVersion": version}
    yield "hello", {"clientVersion": 3}
    yield "hello", [1, "fixture"]
    yield "hello", [1, "fixture", "extra"]
    yield "list_apps", {"query": 42}
    yield "unknown\n🙂", {}
    for value in (None, {}, {"id": 0}, {"id": "42"}, {"id": 2**64 - 1}, [40000, 2]):
        yield "cancel", value
    yield "locked_use_status", {}
    for reason in ("idle", "disabled", "turn_end", "host_request", "shutdown", "other"):
        yield "locked_use_end", {"reason": reason}
    for data in (
        {},
        {"threadId": ""},
        {"threadId": "☺"},
        {"threadId": "a\nb"},
        {"threadId": "a" * 129},
        {"threadId": "item-1", "dimDisplay": None},
        {"threadId": "t", "maxSessionMs": -1},
        {"threadId": "t", "overlayTitle": "a" * 500, "maxSessionMs": "3"},
        {"threadId": "old"},
    ):
        yield "locked_use_begin", data
    for action in (
        "get_window",
        "get_window_state",
        "activate_window",
        "click",
        "type_text",
        "press_key",
        "drag",
        "scroll",
        "find_elements",
        "invoke_element",
        "set_element_value",
        "launch_app",
    ):
        for bad in (None, "invalid", {}, {"window": 2}, {"window": {"id": False}}):
            yield action, bad
    for field, values in {
        "x": (None, True, "", "nan", "0e+999x", [], {}),
        "mouse_button": ("other", 2),
        "mode": ("auto", None, {}, {"background": 1}),
        "verify": ("bad", None),
        "click_count": (0, 3, 1.5),
    }.items():
        for value in values:
            yield "click", {"window": {"id": -1, "app": "fixture.invalid"}, "x": 1, "y": 2, field: value}
    for key in ("", "f01", "F25", "word", "ctrl+bad", "numpad_25"):
        yield "press_key", {"window": {"id": -1}, "key": key}
    yield "get_window_state", {"format": "webp"}
    yield "get_window_state", {"include_text": "yes"}
    yield "get_window_state", {"tree_max_nodes": -1}
    yield "find_elements", {"max_results": 2.5}
    yield "invoke_element", {"action": "press"}
    yield "drag", {"steps": 2**32}
    for app in ("", "a\u0000b", "../relative", "https://invalid.invalid/", "\\\\server\\share"):
        yield "launch_app", {"app": app}
