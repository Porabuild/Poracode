"""Exercise the opaque 32-byte key protocol. Never use a real Poracode record."""
import base64
import contextlib
import json
import os
import stat
import uuid
import subprocess as sp
from pathlib import Path

from hostd import check_slot
from lab import BIN, SYSTEM, WINDOWS, compact, executable, identical, line, require, running, sandbox

VAULT = "PORACODE_CREDSTORE_TEST_VAULT_DIR"
KEY = base64.b64encode(bytes(range(32))).decode()
OTHER = base64.b64encode(bytes(reversed(range(32)))).decode()
BASE = {"service": "fixture/invalid", "recordId": "unit"}
TARGET = {"service": "Poracode テスト", "recordId": "unit"}
SEAL = {"op": "seal", **TARGET, "keyBase64": KEY}
GET = {"op": "unseal", **TARGET}
DELETE = {"op": "delete", **TARGET}
GENERIC = {"op": "write_generic_password", "account": "temporary", "service": "invalid-target",
           "password": "do-not-log-this"}


def invoke(binary, root, env, data, args=("--op",)):
    wire = data if isinstance(data, bytes) else compact(data) + b"\n"
    p = sp.run([binary, *args], input=wire, capture_output=True, timeout=12, cwd=root, env=env)
    require(p.returncode == 0 and not p.stderr, f"credential process failure ({p.returncode})")
    require(p.stdout.endswith(b"\n") and p.stdout.count(b"\n") == 1, "credential line framing")
    obj = json.loads(p.stdout)
    if "keyBase64" not in obj:
        for secret in (KEY, OTHER, GENERIC["password"]):
            require(secret.encode() not in p.stdout, "secret disclosure")
    return obj


def check(pair, expected, name, request, *, vault=True, prepare=None, args=("--op",)):
    def exercise(binary):
        with sandbox("vault") as (root, env):
            if vault is False:
                del env[VAULT]
            elif vault is not True:
                env[VAULT] = vault
            if prepare:
                prepare(Path(env[VAULT]))
            return invoke(binary, root, env, request, args)
    value = pair.compare(name, exercise)
    if isinstance(expected, str):
        require(value["ok"] is False and value["code"] == expected, f"unexpected {name} response: {value}")
    else:
        for k, v in expected.items():
            identical(f"{name}.{k}", v, value[k])


def lifecycle(binary, root, env, record, *, files=False):
    key = KEY
    events = []
    for op, extra, expected in [
        ("unseal", {}, {"ok": False, "code": "not_found"}),
        ("delete", {}, {"ok": True, "deleted": False}),
        ("seal", {"keyBase64": key, "createIfAbsent": True}, {"ok": True, "created": True}),
        ("seal", {"keyBase64": key, "createIfAbsent": False}, {"ok": True, "created": False}),
        ("seal", {"keyBase64": OTHER}, {"ok": False, "code": "collision"}),
        ("unseal", {}, {"ok": True, "keyBase64": key}),
        ("delete", {}, {"ok": True, "deleted": True}),
        ("delete", {}, {"ok": True, "deleted": False}),
        ("unseal", {}, {"ok": False, "code": "not_found"}),
    ]:
        response = invoke(binary, root, env, {"op": op, **record, **extra})
        for k, v in expected.items():
            identical(f"{op}.{k}", v, response[k])
        events.append(response)
        if response.get("created") and files:
            if VAULT in env:
                path = Path(env[VAULT]) / ("vault-" + record["recordId"] + ".json")
                identical("vault contents", {**record, "keyBase64": key}, json.loads(path.read_bytes()))
                if not WINDOWS:
                    require(stat.S_IMODE(path.stat().st_mode) == 0o600, "vault must be private")
            else:
                path = Path(record["rootDir"]) / ("os-credential-" + record["recordId"] + ".dpapi")
                require(path.is_file() and bytes(range(32)) not in path.read_bytes(), "invalid DPAPI record")
            require(not list(path.parent.glob("*.tmp")), "temporary file left behind")
    return events


@contextlib.contextmanager
def local_keychain(env):
    if SYSTEM != "darwin":
        yield
        return
    env["CFFIXED_USER_HOME"] = env["HOME"]
    path = Path(env["HOME"]) / "Library" / "Keychains" / "login.keychain-db"
    path.parent.mkdir(parents=True)

    def security(*args):
        return sp.run(["/usr/bin/security", *args], env=env, capture_output=True, timeout=5)

    # Refuse to run if macOS resolves anything in the user's ordinary domain.
    listing = security("list-keychains", "-d", "user")
    require(listing.returncode == 0 and not listing.stdout.strip(), "nonempty test keychain list")
    require(security("default-keychain", "-d", "user").returncode != 0, "preexisting default keychain")
    try:
        # Only synthetic keys live here. The private parent is removed after each run.
        security("create-keychain", "-p", "", str(path)).check_returncode()
        for mode in ("list-keychains", "default-keychain"):
            p = security(mode, "-d", "user")
            p.check_returncode()
            entries = [line.strip().strip('"') for line in p.stdout.decode().splitlines() if line.strip()]
            require(len(entries) == 1 and path.samefile(entries[0]), "test keychain not isolated")
        yield
    finally:
        if path.exists():
            security("delete-keychain", str(path)).check_returncode()


def generic_write(binary, root, env):
    account = "test." + uuid.uuid4().hex
    target = {"service": "Claude Code-custom-oauth-credentials-abcd1234", "account": account}
    record = {"service": target["service"], "recordId": account}
    events = []
    for value in ("a" * 32, "b" * 32):
        result = invoke(binary, root, env, {"op": "write_generic_password", **target, "password": value})
        identical("generic password write", {"ok": True}, result)
        actual = invoke(binary, root, env, {"op": "unseal", **record})
        identical("generic data", base64.b64encode(value.encode()).decode(), actual["keyBase64"])
        events.append(result)
    require(invoke(binary, root, env, {"op": "delete", **record})["deleted"], "generic password cleanup")
    return events


def platform_store(pair):
    def exercise(binary):
        with sandbox("os-store") as (root, env), local_keychain(env):
            del env[VAULT]
            # One fresh service per binary. Do not query or mutate any existing
            # application credential. Clean up after failures, too.
            target = {"service": "com.poracode.keychain-smoke." + uuid.uuid4().hex,
                      "recordId": "smoke-root"}
            if WINDOWS:
                target["rootDir"] = str(root / "密钥")
            elif SYSTEM == "linux":
                tool = root / "secret-tool"
                tool.write_text(
                    "#!/bin/sh\n"
                    "set -eu\n"
                    "if [ -n \"$FAIL_SERVICE\" ]; then echo offline >&2; exit 1; fi\n"
                    "case $1 in\n"
                    "lookup) [ \"$2\" = app ] && [ \"$4\" = record_id ] || exit 2\n"
                    "  [ -f \"$HOME/key\" ] || exit 1\n"
                    "  cat \"$HOME/key\"; printf '\\r\\n' ;;\n"
                    "store) [ \"$2\" = '--label=Poracode credential' ] && [ \"$3\" = app ] && "
                    "[ \"$5\" = record_id ] || exit 2\n"
                    "  cat > \"$HOME/key\" ;;\n"
                    "clear) [ -f \"$HOME/key\" ] || exit 1; rm \"$HOME/key\" ;;\n"
                    "*) exit 99;;\n"
                    "esac\n"
                )
                tool.chmod(0o700)
                env.update(PATH=str(root) + os.pathsep + env["PATH"], FAIL_SERVICE="")
                offline = dict(env, FAIL_SERVICE="1")
                require(not invoke(binary, root, offline, {"op": "status"})["available"], "offline status")
                require(invoke(binary, root, offline, GET)["code"] == "unavailable", "diagnostic on stderr")
            status = invoke(binary, root, env, {"op": "status"})
            require(status["available"], "native store was unavailable")
            absent = invoke(binary, root, env, {"op": "unseal", **target})
            require(absent.get("code") == "not_found", "new record already occupied")
            try:
                events = lifecycle(binary, root, env, target, files=WINDOWS)
                return status, events, generic_write(binary, root, env) if SYSTEM == "darwin" else None
            finally:
                invoke(binary, root, env, {"op": "delete", **target})
    case = {"darwin": "macos-keychain", "windows": "dpapi", "linux": "secret-tool"}[SYSTEM]
    pair.compare(case, exercise)


def stale_temporary(binary):
    # Reserve both spellings before releasing stdin. Rust prefixes its temp
    # basename with a dot. Neither reservation occupies the final record.
    with sandbox("stale-vault") as (root, env), running([binary, "--op"], root, env) as child:
        vault = Path(env[VAULT])
        vault.mkdir()
        record = vault / "vault-unit.json"
        temporary = vault / f"{record.name}.{child.pid}.tmp"
        dotted = temporary.with_name("." + temporary.name)
        for path in (temporary, dotted):
            path.write_bytes(b"reserved")
        stdout, stderr = child.communicate(compact(SEAL) + b"\n", timeout=12)
        require(not child.returncode and not stderr and stdout.count(b"\n") == 1, "stale temporary framing")
        require(not record.exists() and temporary.read_bytes() == b"reserved", "overwrote a stale reservation")
        # Rust cleans up even after create_new failed. Blood must leave
        # both reservations alone because this process owns neither file.
        if binary == executable(BIN, "credstore"):
            identical("preserve the Rust reservation", b"reserved", dotted.read_bytes())
        result = json.loads(stdout)
        require(result.get("code") == "unavailable" and not result["ok"], "false credential collision")
        return result


def run(pair):
    def usage(binary):
        with sandbox("args") as (root, env):
            p = sp.run([binary, "--unknown"], capture_output=True, cwd=root, env=env, timeout=5)
            require(p.returncode == 2 and not p.stdout, "unknown flag must exit 2")
            return p.returncode, p.stdout, p.stderr
    pair.compare("usage", usage)
    check(pair, {"helper": "poracode-credstore"}, "precedence", b"bad", args=("--op", "--hello"))
    check(pair, {"ok": True, "available": True}, "status", {"op": "status"}, args=("--junk", "--op"))
    check(pair, {"available": False, "reason": "unavailable"}, "relative", {"op": "status"}, vault="rel")
    check(pair, "unavailable", "relative", GET, vault=".")
    check(pair, "unavailable", "keychain-isolation", GENERIC)
    for extra in ({}, {"service": "Claude Code-credentials", "account": "not/valid"},
                  {"service": "Claude Code-credentials", "password": "bad\0password"},
                  {"service": "Claude Code-credentials", "unexpected": True},
                  {"service": "Claude Code-custom-oauth-credentials-ABCDEF00"}):
        check(pair, "invalid", "generic-target", {**GENERIC, **extra}, vault=False)

    def exercise(binary):
        with sandbox("records") as (root, env):
            return lifecycle(binary, root, env, TARGET, files=True)
    pair.compare("seal-unseal-delete", exercise)
    pair.compare("stale-temporary", stale_temporary)
    for writer, reader in [(pair.rust, pair.blood), (pair.blood, pair.rust)]:
        with sandbox("cross") as (root, env):
            require(invoke(writer, root, env, SEAL)["created"], "record creation")
            identical("cross read", KEY, invoke(reader, root, env, GET)["keyBase64"])
            require(invoke(reader, root, env, DELETE)["deleted"], "cross delete")
            identical("cross deletion", "not_found", invoke(writer, root, env, GET)["code"])
            pair.record("cross-version-record")

    for bad in [b"", b"\n", b"\xff\n", b"{", b'{"op":"status"} extra', b'{"op":"status","x":"\\ud800"}',
                b'{"op":"status","x":1e9999}', b'{"op":"status","x":[0,]}', b'{"op":"status","op":"bad"}',
                b'{"op":"status","x":' + b"[" * 127 + b"]" * 127 + b"}",
                {}, [], False, {"op": None}, GET | {"op": "get"}, {"op": "seal", **BASE}]:
        check(pair, "invalid", "malformed", bad)
    for good in ['\u2009{"op":"status"}\v\n'.encode(), b'{"op":"bad","op":"status"}', b'{"op":"status"}\r\nbroken',
                 b'{"op":"status","x":"\\ud800\\udfff"}', b'{"op":"status","x":' + b"[" * 126 + b"]" * 126 + b"}"]:
        check(pair, {"ok": True}, "valid-framing", good)
    for n in (4194303, 4194304, 4194305):
        check(pair, {"ok": True} if n < 4194304 else "invalid", "request-cap",
              b'{"op":"status"}'.ljust(n) + b"\n")
    for value in (None, 42, ".", "..", "a\\b", "b/c", "\x7f", "\x80", "\0", "\n", "π" * 129, ""):
        for name in ("service", "recordId"):
            check(pair, "invalid", "identifier", GET | {name: value})
    check(pair, "not_found", "identifier", GET | {"service": "π" * 128})
    for key in ["", KEY + "=", KEY[:-1], KEY[:-2] + "9=", KEY + "\r",
                base64.b64encode(b"a" * 31).decode(), base64.b64encode(b"a" * 33).decode(), 0, None]:
        check(pair, "invalid", "canonical-base64", SEAL | {"keyBase64": key})
    for flag in ["true", 1, None]:
        check(pair, "invalid", "create-if-absent-type", SEAL | {"createIfAbsent": flag})
    for corruption in [b"", b"\xff", b"{}", b"a" * 65537, compact(SEAL | {"recordId": "other"}),
                       compact(SEAL | {"service": "other"}), compact(SEAL | {"keyBase64": "AA=="}), None]:
        def prepare(vault):
            vault.mkdir()
            path = vault / "vault-unit.json"
            if corruption is None:
                path.mkdir()
            else:
                path.write_bytes(corruption)
        for op in (GET, DELETE, SEAL):
            check(pair, "invalid", "corrupt", op, prepare=prepare)

    def streaming(binary):
        with sandbox("stream") as (root, env), running([binary, "--op"], root, env) as child:
            child.stdin.write(b'{"op":"status"}\n')
            reply = line(child.stdout)
            require(child.wait(timeout=5) == 0 and not child.stderr.read(), "must exit after one line")
            return json.loads(reply)
    pair.compare("first-line", streaming)
    platform_store(pair)
    if SYSTEM == "linux":
        from linux_keyring import verify_private_keyring
        verify_private_keyring()
        pair.record("secret-service", 2)
    check_slot(pair)


def benchmark(binary, root, env):
    import time
    repetitions = 8
    start = time.perf_counter_ns()
    for _ in range(repetitions):
        require(invoke(binary, root, env, SEAL)["created"], "benchmark create")
        require(invoke(binary, root, env, GET)["keyBase64"] == KEY, "benchmark read")
        require(invoke(binary, root, env, DELETE)["deleted"], "benchmark delete")
    return "vault_ops_per_s", repetitions * 3 * 1e9 / (time.perf_counter_ns() - start)
