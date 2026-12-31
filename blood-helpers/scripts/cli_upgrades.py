"""Updates and upgrades of the CLI: their archives, journals, locks and restarts."""
from __future__ import annotations

import os
import shutil

from cli_lab import ARCHIVES, EXT, OWN, steady, tree, write, masked
from lab import WINDOWS, digest


def offer(stage, archive, name=None, sums=None):
    """Put an archive on the fixture's download server."""
    name, known = name or archive.name, digest(archive)
    ARCHIVES.add(known)
    write(stage.fixture / "files" / name, archive.read_bytes())
    write(stage.fixture / "files" / (name + ".sha256"), known)
    write(stage.fixture / "files/SHA256SUMS", sums if sums is not None else f"{'0' * 64}  other\n{known.upper()} *{name}\r\n")
    return archive


def published(stage, version, target=OWN, *, sums=None, **options):
    """A release on the fixture's download server."""
    folder = stage.release(stage.base / "build" / version, version, target=target, **options)
    return offer(stage, stage.pack(folder, f"poracode-{version}-{target}.{'zip' if target.startswith('win32-') else 'tar.gz'}"), sums=sums)


def update(suite):
    def newest(stage):
        command = stage.install("2.0.0-nightly.7")
        host = stage.fake_host(stage.base / ("host" + EXT))
        env = dict(program=command, PORACODE_HOSTD_BIN=host)
        for old in ("2.0.0-nightly.5", "2.0.0-nightly.6"):
            stage.release(stage.prefix / "releases" / old, old, cli=False, host=False)
            write(stage.home / "tui" / old / "x", "")
        write(stage.prefix / "releases/notes/x", "")
        write(stage.prefix / "releases/.hidden/standalone.json", '{"kind":"poracode-standalone-runtime","version":"1.0.0"}')
        write(stage.home / "tui/2.0.0-nightly.7/x", "")
        for body in ("x", "[]", [{"tag_name": "v1.0.0"}, {"tag_name": 5}, {"tag_name": "2.0.0-nightly.9"}, {"tag_name": "v2.0.0-nightly.x"}]):
            write(stage.fixture / "files/nightly", body)
            stage.call("update", **env)
        write(stage.fixture / "files/nightly", [{"tag_name": "v2.0.0"}, {"tag_name": "v2.0.0-nightly.8"}, {"tag_name": "v2.0.0-nightly.9"}])
        stage.call("update", **env)
        published(stage, "2.0.0-nightly.8")
        stage.call("update", **env, PORACODE_TUI_CACHE_DIR=stage.home / "tui")
        stage.call("update", "--json", program=command, PORACODE_HOSTD_BIN=host)
        stage.call("version", program=command)
        return tree(stage.prefix), tree(stage.home / "tui"), stage.calls()

    suite.case("update-newest", newest)

    def named(stage):
        command = stage.install("1.4.0", target="custom-target")
        env = dict(program=command, PORACODE_HOSTD_BIN=stage.fake_host(stage.base / ("host" + EXT)))
        write(stage.fixture / "files/stable", {"tag_name": "v1.4.0"})
        for line in ([], ["--json"], ["1.4.0"], ["v1.4.0", "--json"], ["1.4"], ["1.4.0-"], ["v1.4.0-nightly.1"], ["--channel", "stable"], ["--channel=nightly"], ["01.4.0"], ["1.5.0", "--json"], ["1.5.0-rc.1"]):
            stage.call("update", *line, **env)
        for base in ("https://mirror.example/x///", "http://plain"):
            stage.call("update", "1.5.0", **env, PORACODE_RELEASE_BASE_URL=base)
        published(stage, "1.5.0", sums="nothing\n")
        stage.call("update", "1.5.0", **env)
        write(stage.fixture / "files/SHA256SUMS", b"\xff\xfe")
        stage.call("update", "1.5.0", **env)
        published(stage, "1.5.0", "custom-target")
        # The bytes on the server are not the ones that the list names.
        actual = stage.fixture / "files/poracode-1.5.0-custom-target.tar.gz.sha256"
        known = actual.read_text()
        write(actual, "0" * 64)
        stage.call("update", "1.5.0", **env)
        write(actual, known)
        write(stage.fixture / "fail-runtime-download-stdio")
        stage.call("update", "1.5.0", **env)
        (stage.fixture / "fail-runtime-download-stdio").unlink()
        stage.call("update", "1.5.0", program=command, PORACODE_HOSTD_BIN="/missing")
        stage.call("update", "1.5.0", "--json", **env)
        stage.call("update", "1.5.0", "--json", **env)
        return tree(stage.prefix), stage.calls()

    suite.case("update-named", named)

    def rejected(stage):
        stage.install("1.0.0")
        env = dict(PORACODE_HOSTD_BIN=stage.fake_host(stage.base / ("host" + EXT)))
        line = ("update", "1.1.0", "--prefix", stage.prefix, "--json")
        stage.call("update")
        stage.call("update", "--prefix", stage.base / "missing")
        stage.call("update", "--prefix", stage.base)
        for options in (dict(cli=False, host=False), dict(host=False), dict(kind="other"), dict(version="9.9.9")):
            fixed = {k: v for k, v in options.items() if k in ("cli", "host")}
            folder = stage.release(stage.base / "build/1.1.0", "1.1.0", **fixed)
            write(folder / "standalone.json", {"formatVersion": 2, "kind": "poracode-standalone-runtime", "version": "1.1.0", "target": OWN, **{k: v for k, v in options.items() if k not in fixed}})
            offer(stage, stage.pack(folder, f"poracode-1.1.0-{OWN}.{'zip' if WINDOWS else 'tar.gz'}"))
            stage.call(*line, **env)
            shutil.rmtree(folder)
        published(stage, "1.1.0")
        for name in ("upgrade.lock", "legacy-install-migration.json", "upgrade-journal.json"):
            path = write(stage.prefix / name, "{}")
            stage.call(*line, **env)
            path.unlink()
        write(stage.prefix / "releases/1.1.0/stale", "x")
        stage.call(*line, **env)
        write(stage.prefix / "releases/1.1.0/standalone.json", "x")
        stage.call("update", "1.2.0", "--prefix", stage.prefix)
        stage.deactivate()
        stage.call(*line, **env)
        return tree(stage.prefix)

    suite.case("update-rejected", rejected)

    def running(stage):
        command = stage.install("1.0.0")
        published(stage, "1.1.0")
        with stage.served(command):
            stage.call("update", "1.1.0", program=command)
            stage.wait_owner()
            stage.call("status", "--json", program=command)
            stage.seen = [tuple(masked(part, stage.owner(), "PID") for part in row) for row in stage.seen]
        return tree(stage.prefix), tree(stage.root)

    suite.case("update-running", running)

    def shared(stage):
        """A release from a package cache first installs itself into the shared prefix."""
        cache = stage.release(stage.base / "cache/node_modules/poracode", "1.2.0")
        command = cache / "bin" / ("poracode" + EXT)
        archive = published(stage, "1.2.0")
        env = dict(program=command, PORACODE_INSTALL_DIR=stage.prefix)
        # The installed release refuses this relay before it touches a service.
        line = ("up", "--relay-url", "wss://u:p@relay.example")
        stage.prefix.mkdir()
        write(stage.prefix / "foreign", "x")
        stage.call(*line, **env)
        (stage.prefix / "foreign").unlink()
        stage.call(*line, **env, PORACODE_SERVER_TARBALL=archive)
        stage.call(*line, **env, PORACODE_SERVER_TARBALL=archive, PORACODE_SERVER_TARBALL_SHA256="0" * 64)
        stage.call(*line, **env, PORACODE_SERVER_TARBALL=archive, PORACODE_SERVER_TARBALL_SHA256=digest(archive))
        stage.seen.append(tree(stage.prefix))
        stage.call(*line, **env)
        for version in ("1.1.9", "1.10.0", "1.10.0-nightly.1", "x"):
            write(cache / "standalone.json", {"kind": "poracode-standalone-runtime", "version": version, "target": OWN})
            write(cache / "package.json", {"version": version})
            if version == "1.10.0":
                stage.call(*line, **env)
                published(stage, version)
            stage.call(*line, **env)
        stage.deactivate()
        stage.call(*line, **env)
        return tree(stage.prefix), stage.calls()

    suite.case("update-shared", shared)

    def installs(stage):
        cache = stage.release(stage.base / "cache/poracode", "1.2.0")
        published(stage, "1.2.0")
        stage.call("up", "--relay-url", "wss://u:p@relay.example", program=cache / "bin" / ("poracode" + EXT))
        return tree(stage.home)

    suite.case("update-shared", installs)

    def unheard(stage):
        """A lost message ends the program, but neither a work folder nor the lock may stay behind."""
        command = stage.install("1.0.0")
        host = stage.fake_host(stage.base / ("host" + EXT))
        published(stage, "1.1.0")
        stage.unheard("update", "1.1.0", program=command, PORACODE_HOSTD_BIN=host)
        stage.seen.append(sorted(p.name for p in stage.prefix.iterdir()))
        write(stage.base / "profile.server.json", {"port": 49200})
        source = stage.pack(stage.release(stage.base / "build/2.0.0", "2.0.0"))
        write(stage.root / "state.sqlite", "database")
        with stage.served(command):
            stage.unheard("upgrade", "--from", source, program=command)
            # The next command would take over a lock whose holder has ended.
            stage.seen.append(sorted(p.name for p in stage.prefix.iterdir()))
        stage.unheard("upgrade", "--from", source, "--prefix", stage.prefix)
        stage.seen.append(sorted(p.name for p in stage.prefix.iterdir()))
        return tree(stage.prefix)

    suite.case("closed-output", unheard)


JOURNAL = {"formatVersion": 1, "releaseId": "candidate", "updatedAt": "2026-01-01T00:00:00Z", "detail": None, "backupPath": None, "expectedVersion": None, "expectedEntrypointSha256": None, "forwardOnlyMigration": False}
PHASES = ("staging", "staged", "draining", "drained", "backup-captured", "swapped", "candidate-started", "qualified", "complete", "failed", "recovery-required")


def upgrades(suite, broken=False):
    def archive(stage, version="2.0.0", **options):
        return stage.pack(stage.release(stage.base / "build" / version, version, **options), version + ".tar.gz")

    def ending(stage):
        return tree(stage.prefix), tree(stage.root)

    def fresh(stage):
        command = stage.install()
        stage.call("upgrade", "--from", archive(stage), "--json", program=command)
        stage.wait_owner()
        return ending(stage)

    def empty(stage):
        stage.call("upgrade", "--from", archive(stage), "--prefix", stage.prefix)
        stage.wait_owner()
        return ending(stage)

    def settle(stage, old):
        """Wait for the host that follows `old`, and hide its number."""
        new = stage.wait_owner(old)
        stage.seen = [tuple(steady(str(part)).replace(str(old), "OLD").replace(str(new), "NEW") for part in row) for row in stage.seen]
        return ending(stage)

    def live(plan=None, fail=None, after=None, args=(), settings=None, keep=None):
        def replaces(stage):
            command = stage.install()
            write(stage.root / "state.sqlite", "database")
            if settings:
                write(stage.root / "settings.json", settings)
            source = archive(stage)
            with stage.served(command, *args):
                old = stage.owner()
                if plan:
                    write(stage.fixture / "upgrade-plan", plan)
                    write(stage.fixture / "previous", os.sep.join(("", "releases", "1.0.0", "")))
                if fail:
                    write(stage.fixture / ("fail-" + fail))
                if keep:
                    write(stage.fixture / keep)
                stage.call("upgrade", "--from", source, "--json", program=command)
                for name in (*(["fail-" + fail] if fail else []), *([keep] if keep else [])):
                    (stage.fixture / name).unlink()
                if after:
                    after(stage, command, source)
                if stage.owner() in (None, old):
                    result = ending(stage), "unchanged" if stage.owner() else "stopped"
                    stage.seen = [tuple(steady(str(part)).replace(str(old), "OLD") for part in row) for row in stage.seen]
                else:
                    result = settle(stage, old), "replaced"
            return result
        return replaces

    backup_plan = {"schemaVersion": 84, "latestSchemaVersion": 85, "backupRequired": True}
    if not broken:
        suite.case("upgrade-fresh", fresh)
        suite.case("upgrade-fresh", empty)
        suite.case("upgrade-live", live())
        suite.case("upgrade-live", live(settings={"remoteAccess": {"host": "127.0.0.1", "port": 49200}}))
        suite.case("upgrade-live", live(args=("--port", "5")))
        suite.case("upgrade-backup", live(plan=backup_plan))
    def twice(stage):
        """The second upgrade replaces a host that the first one started. A live host without a database is refused."""
        command = stage.install()
        stage.call("upgrade", "--from", archive(stage), program=command)
        old = stage.wait_owner()
        source = archive(stage, "3.0.0")
        stage.call("upgrade", "--from", source, program=command)
        write(stage.root / "state.sqlite", "database")
        stage.call("upgrade", "--from", source, program=command)
        result = settle(stage, old)
        stage.call("version", program=command)
        return result

    if not broken:
        suite.case("upgrade-live", twice)
        return
    for verb in ("hello", "upgrade-plan", "upgrade-config", "upgrade-status", "host-stop"):
        suite.case("upgrade-refused", live(fail=verb))
    for plan in ({"schemaVersion": 86, "latestSchemaVersion": 85, "backupRequired": False}, {"schemaVersion": "x"}, "x"):
        suite.case("upgrade-refused", live(plan=plan))
    # The old host has stopped here, so it must come back.
    suite.case("upgrade-restart", live(plan=backup_plan, fail="upgrade-backup"))

    def resume(*line):
        def finish(stage, command, source):
            for args in line:
                stage.call("upgrade", *[str(source) if arg == "FROM" else arg for arg in args], "--json", "--prefix", stage.prefix)
        return finish

    suite.case("upgrade-resume", live(fail="upgrade-admit", after=resume(["--resume"], ["--abandon-journal", "--confirm"], ["--resume", "--confirm"], ["--resume", "--confirm"])))
    suite.case("upgrade-resume", live(plan=backup_plan, fail="upgrade-admit", after=resume(["--from", "FROM"], ["--resume", "--confirm", "--from", "FROM"])))


def interruptions(suite):
    upgrades(suite, True)


def archives(suite):
    def sources(stage):
        import io
        import tarfile
        command = stage.install()
        line = ("upgrade", "--json", "--from")
        good = stage.release(stage.base / "good", "2.0.0")
        for change in ("host", "cli", "version", "mode", "launcher", "hello", "capability", "long version", "no version"):
            folder = stage.release(stage.base / change, "2.0.0", host=change != "host", cli=change != "cli")
            image = folder / "resources/hostd" / OWN / ("poracode-hostd" + EXT)
            if WINDOWS and change in ("mode", "launcher"):
                continue
            if change == "version":
                write(folder / "package.json", {"version": "2\u0007"})
            if change == "mode":
                image.chmod(0o644)
            if change == "launcher":
                (folder / "bin/poracode").chmod(0o644)
            if change in ("hello", "capability"):
                write(stage.fixture / "hello", "x" if change == "hello" else {"helper": "poracode-hostd", "helperVersion": "1", "capabilities": []})
            if change == "long version":
                write(folder / "package.json", {"version": "v" * 129})
            if change == "no version":
                (folder / "package.json").unlink()
                (folder / "standalone.json").unlink()
                write(stage.fixture / "fail-serve")
            if change in ("cli", "no version"):
                continue
            stage.call(*line, stage.pack(folder, change + ".tar.gz"), program=command)
            (stage.fixture / "hello").unlink(missing_ok=True)
        write(stage.base / "text.tar.gz", "x")
        for name in ("text.tar.gz", "missing.tar.gz", "good"):
            stage.call(*line, stage.base / name, program=command)

        def member(name, kind=tarfile.REGTYPE, link=""):
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
                info = tarfile.TarInfo(name)
                info.type, info.linkname = kind, link
                tar.addfile(info)
            return write(stage.base / "member.tar.gz", buffer.getvalue())
        for name, kind, link in (("../up", tarfile.REGTYPE, ""), ("/abs", tarfile.REGTYPE, ""), ("a/../../b", tarfile.REGTYPE, ""), ("C:x", tarfile.REGTYPE, ""), ("a\\b", tarfile.REGTYPE, ""), ("link", tarfile.SYMTYPE, "/etc/passwd"),
                                 ("hard", tarfile.LNKTYPE, "bin"), ("pipe", tarfile.FIFOTYPE, ""), ("./", tarfile.DIRTYPE, ""), ("lonely", tarfile.REGTYPE, "")):
            stage.call(*line, member(name, kind, link), program=command)
        for name in ("legacy-install-migration.json", "service-profile-migration.json", ".legacy-migration", "service-registration.json"):
            path = write(stage.prefix / name, "{}")
            stage.call(*line, stage.pack(good), program=command)
            path.unlink()
        write(stage.root / "state.sqlite-wal", "x")
        stage.call(*line, stage.pack(good), program=command)
        (stage.root / "state.sqlite-wal").unlink()
        for owner in ("x", {"formatVersion": 1, "pid": 1000000000}, {"formatVersion": 1, "pid": os.getpid(), "ownerGeneration": "g"}):
            write(stage.root / ".host-owner.json", owner)
            stage.call(*line, stage.pack(good), program=command)
        return tree(stage.prefix), tree(stage.root)

    suite.case("upgrade-archives", sources)


def journals(suite):
    def recoveries(active):
        def phases(stage):
            stage.install("1.0.0")
            candidate = stage.release(stage.prefix / "releases/candidate", "2.0.0")
            hostd = candidate / "resources/hostd" / OWN / ("poracode-hostd" + EXT)
            source = stage.pack(candidate)
            stage.root.mkdir()
            path = stage.prefix / "upgrade-journal.json"
            if active:
                stage.deactivate()
                stage.activate(candidate)
            write(stage.fixture / "fail-serve")
            for phase in PHASES:
                journal = {**JOURNAL, "phase": phase, "prefix": str(stage.prefix), "releaseDir": str(candidate), "previousTarget": str(stage.prefix / "releases/1.0.0"), "nativeProfileRoot": str(stage.root),
                           "nativeHostSha256": digest(hostd), "expectedVersion": "2.0.0", "expectedEntrypointSha256": digest(candidate / "bin" / ("poracode" + EXT))}
                for line in (["--resume"], ["--abandon-journal", "--confirm"], ["--from", source], *([["--resume", "--confirm"]] if phase in ("draining", "qualified", "staged") else [])):
                    write(path, journal)
                    # A new staging ends at the handshake, long before a host would have to start.
                    if "--from" in line:
                        write(stage.fixture / "fail-hello")
                    stage.call("upgrade", *line, "--prefix", stage.prefix, "--json")
                    (stage.fixture / "fail-hello").unlink(missing_ok=True)
                    stage.seen.append(steady(path.read_bytes()) if path.exists() else None)
                write(path, journal)
                stage.call("serve", program=stage.prefix / "current/bin" / ("poracode" + EXT))
            return tree(stage.prefix)
        return phases

    suite.case("journal-phases", recoveries(False))
    suite.case("journal-phases", recoveries(True))

    def damaged(stage):
        stage.install("1.0.0")
        stage.root.mkdir()
        path = stage.prefix / "upgrade-journal.json"
        good = {**JOURNAL, "phase": "staged", "prefix": str(stage.prefix), "releaseDir": str(stage.prefix / "releases/candidate"), "previousTarget": str(stage.prefix / "releases/1.0.0"), "nativeProfileRoot": str(stage.root)}
        changes = [{key: value} for key in good for value in (None, 7, "x", True)] + [{"releaseId": name, "releaseDir": str(stage.prefix / "releases" / name)} for name in ("..", ".", "a/b", "é", "", "ok-1_2.3")]
        for change in changes:
            write(path, {**good, **change})
            stage.call("upgrade", "--abandon-journal", "--confirm", "--prefix", stage.prefix)
            stage.seen.append(path.exists())
        for key in good:
            write(path, {k: v for k, v in good.items() if k != key})
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        for body in ("x", "[]", "", " " * 262145):
            write(path, body)
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
            stage.call("service", "status", "--prefix", stage.prefix)
        path.unlink()
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        if not WINDOWS:
            path.symlink_to(stage.tool)
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        return tree(stage.prefix)

    suite.case("journal-records", damaged)

    def locks(stage):
        import socket
        stage.install("1.0.0")
        path = stage.prefix / "upgrade.lock"
        good = {"formatVersion": 1, "token": "t" * 16, "pid": 1000000000, "processIdentity": None, "hostname": socket.gethostname(), "acquiredAt": "x", "releaseId": "y"}
        rows = [{}, {"pid": os.getpid()}, {"pid": 0}, {"pid": 2147483648}, {"pid": "1"}, {"token": "short"}, {"token": 5}, {"processIdentity": "id"}, {"processIdentity": 5}, {"hostname": socket.gethostname().upper()},
                {"hostname": "other"}, {"hostname": ""}, {"acquiredAt": 5}, {"releaseId": None}, {"formatVersion": 2}, {"extra": 1}]
        for change in rows:
            write(path, {**good, **change})
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
            stage.seen.append((path.exists(), sorted(steady(p.name) for p in stage.prefix.iterdir())))
            path.unlink(missing_ok=True)
        write(path, {k: v for k, v in good.items() if k != "processIdentity"})
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        # A non-object lock must never grant the uninstall command ownership.
        for body in ("", "{", "held", "null", "[]", " " * 16385):
            write(path, body)
            stage.call("uninstall", "--yes", "--prefix", stage.prefix)
        path.unlink()
        path.mkdir()
        stage.call("uninstall", "--yes", "--prefix", stage.prefix)
        path.rmdir()
        if WINDOWS:
            return
        stage.prefix.chmod(0o500)
        stage.call("uninstall", "--yes", "--prefix", stage.prefix)
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        stage.prefix.chmod(0o755)

    suite.case("install-lock", locks)
