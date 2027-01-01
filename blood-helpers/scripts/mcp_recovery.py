"""Transport failures that must not poison unrelated MCP requests."""
from lab import identical, require, running
from mcp_http import fixture
from verify_mcp_relay import (HTTP, LATEST, ask, encode, finish, message, network, payload, probe, proxy,
                              proxy_config, receive, relay, send)


def transport_recovery(pair, root, env):
    def discover(binary):
        with fixture("discover-once") as mock, proxy(
            binary, root, env, proxy_config(network(mock), isolate=True)
        ) as child:
            ask(child, "initialize", 1, {})
            first = ask(child, "tools/call", 2, {"name": "echo"})
            next_call = ask(child, "tools/call", 3, {"name": "echo"})
            return first, next_call, finish(child), mock.calls

    first, second, _, _ = pair.compare("isolation.discovery", discover)
    require(first["result"]["isError"] and "could not complete" in first["result"]["content"][0]["text"],
            "a tool call's discovery failure must be recoverable")
    identical("tool retry on the same connection", "echo", second["result"]["content"][0]["text"])

    def probe_limit(binary):
        with fixture("probe-events") as mock:
            return probe(binary, root, env, payload(network(mock), 8000))

    status = pair.compare("probe.http.cumulative-sse", probe_limit)
    identical("whole response limit", "protocol-error", status["error"]["code"])

    for schema in (False, True):
        def reconnect(binary):
            with fixture("reconnect") as mock, proxy(
                binary, root, env, proxy_config(network(mock, "sse"), schema)
            ) as child:
                init = ask(child, "initialize", 1, {"protocolVersion": LATEST})
                send(child, message("notifications/initialized"))
                listing = ask(child, "tools/list", 2, {})
                require(listing["result"]["tools"], "missing initial list")
                mock.endpoint = "/reconnected"
                mock.events.put(None)
                require(mock.entered.wait(timeout=4), "legacy stream was not reopened")
                send(child, message("tools/call", 3, {"name": "echo"}))
                mock.release.set()
                call = receive(child)
                identical("reconnected call", "echo", call["result"]["content"][0]["text"])
                final = finish(child)
                paths = [(method, path, data.get("method") if data else None)
                         for method, path, _, data in mock.calls]
                identical("fresh endpoint", ("POST", "/reconnected", "tools/call"), paths[-1])
                require(sum(item[2] == "initialize" for item in paths) == 1, "repeated upstream initialize")
                return init, listing, call, paths, final

        pair.compare("sse.reconnect." + ("schema" if schema else "filter"), reconnect)


def fresh_connections(pair, root, env, pki):
    # The benchmark server closes each request. Explicitly offer persistence
    # here, so accidentally enabling the curl pool cannot pass unnoticed.
    for secure in (False, True):
        def exercise(binary):
            local = env | {"SSL_CERT_FILE": str(pki / "ca.pem")} if secure else env
            with fixture("keep-alive", pki=pki if secure else None) as mock:
                result = probe(binary, root, local, payload(network(mock)))
                require(result["toolCount"] == 5 and mock.calls[-1][0] == "DELETE", "incomplete probe")
                identical("complete probe exchanges", 5, len(mock.calls))
                identical("one connection per MCP exchange", len(mock.calls), mock.connections)
                identical("fresh certificate check on every exchange", 0, mock.resumed)
                return result, mock.calls, mock.connections
        pair.compare("tls.http.fresh" if secure else "probe.http.fresh", exercise)

    def rotate(binary):
        with fixture("keep-alive", pki=pki, rotate="certificate") as mock:
            info = payload(network(mock))
            result = probe(binary, root, env | {"SSL_CERT_FILE": str(pki / "ca.pem")}, info)
            require(result["status"] == "unavailable", "probe continued after a bad certificate change")
            identical("only initialize reached a trusted endpoint", ["initialize"],
                      [data["method"] for _, _, _, data in mock.calls])
            return result
    pair.compare("tls.http.rotate", rotate)


def tls_client(binary, root, env, kind, mock):
    if kind == "relay":
        return running([binary], root, env | {HTTP: encode(relay(mock))})
    return proxy(binary, root, env, proxy_config(network(mock), schema=kind == "schema"))


def rotated_sessions(pair, root, env, pki):
    local = env | {"SSL_CERT_FILE": str(pki / "ca.pem")}

    def exercise(binary, kind, rotation):
        with fixture("keep-alive", pki=pki, rotate=rotation) as mock, \
                tls_client(binary, root, local, kind, mock) as child:
            if kind == "filter":
                # The filter does discovery before acknowledging initialize.
                send(child, message("initialize", 1, {"protocolVersion": LATEST}))
            else:
                reply = ask(child, "initialize", 1, {"protocolVersion": LATEST})
                require("result" in reply, "valid initial session rejected")
                send(child, message("tools/list", 2, {}))

            if kind in ("relay", "schema"):
                reply = receive(child)
                identical("rotation request id", 2, reply["id"])
                require("PRIVATE_TOKEN" not in str(reply), "credential disclosed in TLS error")
                if kind == "relay" and "result" in reply:
                    # Rust's relay agent can resume the original session when
                    # the server retains ticket keys. Count no parity for this.
                    require(rotation == "certificate" and binary == pair.rust and mock.resumed == 1,
                            "relay continued without checking a replacement certificate")
                    identical("resumed session", ["initialize", "tools/list"],
                              [item[3]["method"] for item in mock.calls])
                    finish(child)
                    return "resumed"
                identical("relay rejected changed peer", -32603, reply["error"]["code"])
                require(child.poll() is None, "one TLS failure closed the relay")
            else:
                child.wait(timeout=8)

            code, out, err = finish(child, expected=1 if kind == "filter" else 0)
            require(not out and b"Invalid MCP launch configuration" not in err, "wrong rotation failure")
            identical("only initialize reached the server", ["initialize"],
                      [body["method"] if body else verb for verb, _, _, body in mock.calls])
            identical("unexpected resumed connection", 0, mock.resumed)
            return code, out, bool(err)

    for kind in ("relay", "filter", "schema"):
        # An independent endpoint has no access to the prior ticket keys.
        pair.compare(f"tls.{kind}.rotate", lambda b: exercise(b, kind, "context"))

    # Keep the original credentials available for TLS resumption. Verify the
    # candidate separately wherever the reference has different behavior.
    for kind in ("filter", "schema"):
        pair.compare(f"tls.{kind}.tickets", lambda b: exercise(b, kind, "certificate"))
    reference = exercise(pair.rust, "relay", "certificate")
    candidate = exercise(pair.blood, "relay", "certificate")
    identical("relay must insist on fresh TLS", (0, b"", False), candidate)
    print("MCP relay certificate change with ticket keys retained: Rust",
          "resumed" if reference == "resumed" else "rejected", "Blood rejected", flush=True)


def slow_probe(pair, root, env, pki):
    def exercise(binary):
        with fixture("slow-handshake", pki=pki) as mock:
            info = payload(network(mock, "sse"), 14000)
            result = probe(binary, root, env | {"SSL_CERT_FILE": str(pki / "ca.pem")}, info)
            require(mock.entered.is_set() and result["status"] == "available", "probe ended at proxy connect cap")
            return result, mock.calls
    pair.compare("tls.sse.probe-deadline", exercise)


def tls_sessions(pair, root, env, pki):
    fresh_connections(pair, root, env, pki)
    rotated_sessions(pair, root, env, pki)
    slow_probe(pair, root, env, pki)
    for kind in ("relay", "filter", "schema"):
        def trusted(binary, mode="normal"):
            local = env | {"SSL_CERT_FILE": str(pki / "ca.pem")}
            with fixture(mode, pki=pki) as mock:
                with tls_client(binary, root, local, kind, mock) as child:
                    init = ask(child, "initialize", 1, {"protocolVersion": LATEST})
                    tools = ask(child, "tools/list", 2, {})
                    call = ask(child, "tools/call", 3, {"name": "echo"})
                    require(tools["result"]["tools"] and call["result"]["content"][0]["text"] == "echo",
                            "TLS session failed to expose tools")
                    result = finish(child)
                    require(mock.calls[-1][0] == "DELETE", "TLS session never retired")
                    identical("one connection per session request", len(mock.calls), mock.connections)
                    if binary == pair.blood:
                        identical("fresh TLS handshake", 0, mock.resumed)
                    return init, tools, call, result, mock.calls

        pair.compare(f"tls.{kind}.session", trusted)
        pair.compare(f"tls.{kind}.persistent", lambda b: trusted(b, "keep-alive"))

        for cert in ("local", "mismatch"):
            def denied(binary):
                local = env if cert == "local" else env | {"SSL_CERT_FILE": str(pki / "ca.pem")}
                with fixture(pki=pki, certificate=cert) as mock:
                    with tls_client(binary, root, local, kind, mock) as child:
                        if kind in ("relay", "schema"):
                            reply = ask(child, "initialize", 1, {"protocolVersion": LATEST})
                            identical("TLS refusal id", 1, reply["id"])
                            identical("TLS refusal", -32603, reply["error"]["code"])
                            require("PRIVATE_TOKEN" not in str(reply), "credential disclosed in TLS error")
                            require(child.poll() is None, "one TLS failure closed the relay")
                            code, out, _ = finish(child)
                            require(not out, "unexpected response after TLS refusal")
                            result = (reply["error"]["code"], code)
                        else:
                            send(child, message("initialize", 1, {"protocolVersion": LATEST}))
                            code = child.wait(timeout=8)
                            exit_code, out, err = finish(child, expected=code)
                            require(not out and b"Invalid MCP launch configuration" not in err, "rejected before transport")
                            result = (exit_code, out)
                    require(not mock.calls, "MCP request sent to unverified server")
                    return result

            pair.compare(f"tls.{kind}.{'wrong-name' if cert == 'mismatch' else 'untrusted'}", denied)
