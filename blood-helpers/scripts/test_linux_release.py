"""Unit tests for linux_release.prepare helper-scoped musl validation."""
from __future__ import annotations

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import linux_release


def write_file(path: Path, content: str = "") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


class LinuxReleasePrepareTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="linux-release-test-")
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "workspace"
        self.root.mkdir()
        self.prefix = self.base / "musl"
        (self.prefix / "lib").mkdir(parents=True)
        (self.prefix / "include").mkdir(parents=True)
        self.empty_cargo = self.base / "empty-cargo"
        self.empty_cargo.mkdir()

    def seed_openssl(self, major: int = 3) -> None:
        write_file(self.prefix / "lib/libcrypto.a", "!<arch>\n")
        write_file(
            self.prefix / "include/openssl/opensslv.h",
            f"#define OPENSSL_VERSION_MAJOR {major}\n",
        )

    def test_cli_only_succeeds_without_sqlite_or_git_or_curl(self) -> None:
        self.seed_openssl()
        env = {
            "BLOOD_CC": "clang",
            "CPATH": "/usr/include",
            "LIBRARY_PATH": "/usr/lib",
        }
        with (
            patch.object(linux_release, "machine", return_value="x86_64"),
            patch.dict(os.environ, {"CARGO_HOME": str(self.empty_cargo)}, clear=False),
            patch.object(linux_release, "prepare_sqlite", side_effect=AssertionError("prepare_sqlite must not run for CLI")),
            patch.object(linux_release, "prepare_git", side_effect=AssertionError("prepare_git must not run for CLI")),
        ):
            triple = linux_release.prepare(self.root, self.prefix, env, helpers=("poracode-cli",))
        self.assertEqual(triple, "x86_64-unknown-linux-musl")
        self.assertNotIn("CPATH", env)
        self.assertNotIn("LIBRARY_PATH", env)
        wrapper = Path(env["BLOOD_CC"])
        self.assertTrue(wrapper.is_file())
        wrapper_text = wrapper.read_text(encoding="utf-8")
        self.assertIn(str(self.prefix / "lib"), wrapper_text)
        self.assertIn(str(self.prefix / "include"), wrapper_text)

    def test_cli_only_still_requires_openssl_3(self) -> None:
        env = {"BLOOD_CC": "clang"}
        with patch.object(linux_release, "machine", return_value="aarch64"):
            with self.assertRaisesRegex(AssertionError, "missing static musl library libcrypto.a"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("poracode-cli",))
            self.seed_openssl(major=1)
            with self.assertRaisesRegex(AssertionError, "OpenSSL 3 required"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("poracode-cli",))

    def test_leaf_helper_without_c_libs_requires_no_archives(self) -> None:
        env = {"BLOOD_CC": "clang"}
        with (
            patch.object(linux_release, "machine", return_value="x86_64"),
            patch.object(linux_release, "prepare_sqlite", side_effect=AssertionError("unexpected sqlite")),
            patch.object(linux_release, "prepare_git", side_effect=AssertionError("unexpected git")),
        ):
            triple = linux_release.prepare(self.root, self.prefix, env, helpers=("credstore",))
        self.assertEqual(triple, "x86_64-unknown-linux-musl")

    def test_full_build_default_still_requires_all_static_libs(self) -> None:
        self.seed_openssl()
        env = {"BLOOD_CC": "clang"}
        with patch.object(linux_release, "machine", return_value="x86_64"):
            with self.assertRaisesRegex(AssertionError, "missing static musl library libssl.a"):
                linux_release.prepare(self.root, self.prefix, env)

    def test_hostdb_writer_requires_sqlite_and_stages_it(self) -> None:
        self.seed_openssl()
        env = {"BLOOD_CC": "clang"}
        with patch.object(linux_release, "machine", return_value="x86_64"):
            with self.assertRaisesRegex(AssertionError, "missing static musl library libsqlite3.a"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("hostdb-writer",))
            write_file(self.prefix / "lib/libsqlite3.a", "!<arch>\n")
            with (
                patch.object(linux_release, "prepare_sqlite") as mock_sqlite,
                patch.object(linux_release, "prepare_git") as mock_git,
            ):
                linux_release.prepare(self.root, self.prefix, env, helpers=("hostdb-writer",))
            mock_sqlite.assert_called_once_with(self.prefix, self.root)
            mock_git.assert_not_called()

    def test_git_helper_requires_git2_and_zlib_and_stages_git(self) -> None:
        env = {"BLOOD_CC": "clang"}
        with patch.object(linux_release, "machine", return_value="x86_64"):
            with self.assertRaisesRegex(AssertionError, "missing static musl library libgit2.a"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("git-helper",))
            write_file(self.prefix / "lib/libgit2.a", "!<arch>\n")
            write_file(self.prefix / "lib/libz.a", "!<arch>\n")
            with (
                patch.object(linux_release, "prepare_git") as mock_git,
                patch.object(linux_release, "prepare_sqlite") as mock_sqlite,
            ):
                linux_release.prepare(self.root, self.prefix, env, helpers=("git-helper",))
            mock_git.assert_called_once_with(self.prefix, self.root)
            mock_sqlite.assert_not_called()

    def test_mcp_relay_requires_ssl_and_curl_version(self) -> None:
        self.seed_openssl()
        env = {"BLOOD_CC": "clang"}
        with patch.object(linux_release, "machine", return_value="x86_64"):
            with self.assertRaisesRegex(AssertionError, "missing static musl library libssl.a"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("mcp-relay",))
            write_file(self.prefix / "lib/libssl.a", "!<arch>\n")
            write_file(self.prefix / "lib/libcurl.a", "!<arch>\n")
            write_file(self.prefix / "include/curl/curlver.h", '#define LIBCURL_VERSION "0.0.0"\n')
            with self.assertRaisesRegex(AssertionError, "wrong static libcurl version"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("mcp-relay",))
            write_file(
                self.prefix / "include/curl/curlver.h",
                f'#define LIBCURL_VERSION "{linux_release.VERSION}"\n',
            )
            with (
                patch.object(linux_release, "prepare_git", side_effect=AssertionError("unexpected git")),
                patch.object(linux_release, "prepare_sqlite", side_effect=AssertionError("unexpected sqlite")),
            ):
                triple = linux_release.prepare(self.root, self.prefix, env, helpers=("mcp-relay",))
            self.assertEqual(triple, "x86_64-unknown-linux-musl")


class BuildBloodHelpersCliPrefixTests(unittest.TestCase):
    def test_linux_prefix_cli_only_uses_musl_cli_when_full_cache_absent(self) -> None:
        import importlib.util

        repo_root = Path(__file__).resolve().parents[2]
        spec = importlib.util.spec_from_file_location(
            "build_blood_helpers", repo_root / "scripts/build-blood-helpers.py"
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertEqual(mod.VERSION, "0.0.28")
        self.assertEqual(len(mod.TOOLCHAINS), 4)
        for _, digest in mod.TOOLCHAINS.values():
            self.assertEqual(len(digest), 64)
        with tempfile.TemporaryDirectory(prefix="blood-cache-") as tmp:
            cache = Path(tmp)
            calls = []

            def fake_ensure(prefix, builder):
                calls.append((prefix, builder.__name__))
                prefix.mkdir(parents=True, exist_ok=True)
                return prefix

            with patch.object(mod, "CACHE", cache), patch.object(mod, "ensure_cached", side_effect=fake_ensure):
                got = mod.linux_prefix(cli_only=True)
                self.assertEqual(got, cache / "musl-cli")
                self.assertEqual(calls, [(cache / "musl-cli", "musl_cli")])
                # When full musl prefix already exists, cli_only reuses it.
                (cache / "musl").mkdir()
                calls.clear()
                got_full = mod.linux_prefix(cli_only=True)
                self.assertEqual(got_full, cache / "musl")
                self.assertEqual(calls, [(cache / "musl", "musl")])


if __name__ == "__main__":
    unittest.main()
