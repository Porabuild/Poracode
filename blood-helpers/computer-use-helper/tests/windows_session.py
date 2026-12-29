"""Exercise the hosted Win32 control fixture solely through the public host."""

import time


def controls(window, client, target, chromium):
    def poll(command=b"S"):
        window.stdin.write(command)
        window.stdin.flush()
        values = list(map(int, window.stdout.readline().split()))
        assert len(values) == 6, "window fixture terminated"
        steady, doubles, invoked, misplaced, typed, width = values
        assert steady and not misplaced and width == 220, values
        return doubles, invoked, typed

    def wait_for(doubles, invoked, typed=False):
        until = time.monotonic() + 2
        while True:
            d, i, t = poll()
            if d == doubles and i == invoked and (not typed or t):
                return
            assert time.monotonic() < until, (d, i, t)
            time.sleep(0.02)

    def send(method, row=target, /, **data):
        result = client.result(method, {"window": row, **data})
        assert result["ok"] and result["delivery"]["delivered"] == "background", result
        return result

    warning = "chromium_synthetic_input_may_be_ignored"
    for action, args in [
        ("scroll", {"x": 30, "y": 40, "scrollX": 0, "scrollY": -240}),
        ("drag", {"from_x": 30, "from_y": 40, "to_x": 38, "to_y": 48, "steps": 2}),
        ("type_text", {"text": "hi"}),
    ]:
        assert warning in send(action, chromium, **args)["delivery"]["notes"]
    ordinary = send("click", x=30, y=40, click_count=2, verify="none")
    assert warning not in ordinary["delivery"].get("notes", [])
    wait_for(1, 0)
    poll(b"T")
    send("type_text", text="héllo 🙂")
    wait_for(1, 0, True)
    send("press_key", key="return")
    wait_for(1, 0)

    # Reuse an id from a UIA hit. Cover the button with another HWND from
    # the same process, then check delivery to the original by message.
    hit = send("click", x=120, y=80, verify="none")["delivery"]
    assert hit["route"] == "accessibility" and hit["target"]["kind"] == "uia"
    send("invoke_element", element_id=hit["target"]["id"], action="invoke")
    wait_for(1, 2)
    poll(b"O")
    assert send("click", x=120, y=80, verify="none")["delivery"]["route"] == "message"
    wait_for(1, 3)
    poll(b"U")

    def snapshot():
        return client.result(
            "get_window_state",
            {
                "window": target,
                "include_screenshot": False,
                "include_text": True,
                "tree_max_nodes": 200,
            },
        )["accessibility"]

    def find(state, role, **query):
        response = client.result(
            "find_elements",
            {
                "window": target,
                "snapshot_id": state["snapshotId"],
                "role": role,
                "max_results": 1,
                **query,
            },
        )
        assert len(response["elements"]) == 1
        return response["elements"][0]

    edit = find(snapshot(), "edit")
    assert edit["value"] == "Initial field value"
    poll(b"E")  # change sibling order between discovery and live resolution
    send("set_element_value", element_id=edit["id"], value="set through UIA")
    updated = snapshot()
    assert "set through UIA" in updated["tree"]
    unicode_value = "édité via UIA 語 🙂"
    send("set_element_value", element_id=edit["id"], value=unicode_value)
    assert find(snapshot(), "edit")["value"] == unicode_value
    poll(b"R")
    denied = client.request(
        "set_element_value", {"window": target, "element_id": edit["id"], "value": "blocked"}
    )
    assert not denied["ok"] and denied["code"] == "permission_denied", denied
    assert denied["error"].startswith("SetValue failed: "), denied
    assert find(snapshot(), "edit")["value"] == unicode_value
    button = find(updated, "button", name="Invoke me")
    poll(b"M")
    minimized = send("invoke_element", element_id=button["id"], action="invoke")
    assert minimized["window"]["minimized"]
    wait_for(1, 4)
    return denied["error"]
