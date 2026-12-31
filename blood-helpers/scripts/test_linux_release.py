"""Unit tests for helper-scoped Linux musl C-dependency validation and CLI builds."""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import build as build_script
import linux_release
import rust_contracts


def write_file(path: Path, content: str = "") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def load_build_blood_helpers():
    repo_root = Path(__file__).resolve().parents[2]
    spec = importlib.util.spec_from_file_location(
        "build_blood_helpers", repo_root / "scripts/build-blood-helpers.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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

    def seed_openssl(self, major: int = 3) -> None:
        write_file(self.prefix / "lib/libcrypto.a", "!<arch>\n")
        write_file(
            self.prefix / "include/openssl/opensslv.h",
            f"#define OPENSSL_VERSION_MAJOR {major}\n",
        )

    def test_cli_only_succeeds_without_sqlite_or_git_or_curl_or_cargo_registry(self) -> None:
        self.seed_openssl()
        empty_cargo = self.base / "empty-cargo"
        empty_cargo.mkdir()
        env = {
            "BLOOD_CC": "clang",
            "CPATH": "/usr/include",
            "LIBRARY_PATH": "/usr/lib",
        }
        # Leave prepare_sqlite / prepare_git unpatched so this exercises the real
        # unmocked code path when CARGO_HOME has no libsqlite3-sys registry headers.
        with (
            patch.object(linux_release, "machine", return_value="x86_64"),
            patch.dict(os.environ, {"CARGO_HOME": str(empty_cargo)}, clear=False),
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

    def test_leaf_helper_and_glibc_execd_require_no_musl_archives(self) -> None:
        for helper in ("credstore", "execd"):
            env = {"BLOOD_CC": "clang"}
            with (
                patch.object(linux_release, "machine", return_value="x86_64"),
                patch.object(linux_release, "prepare_sqlite", side_effect=AssertionError("unexpected sqlite")),
                patch.object(linux_release, "prepare_git", side_effect=AssertionError("unexpected git")),
            ):
                triple = linux_release.prepare(self.root, self.prefix, env, helpers=(helper,))
            self.assertEqual(triple, "x86_64-unknown-linux-musl")

    def test_unknown_helper_fails_fast(self) -> None:
        env = {"BLOOD_CC": "clang"}
        with patch.object(linux_release, "machine", return_value="x86_64"):
            with self.assertRaisesRegex(AssertionError, r"unknown helper\(s\): poracode_cli"):
                linux_release.prepare(self.root, self.prefix, env, helpers=("poracode_cli",))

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


class BuildScriptHelperScopingTests(unittest.TestCase):
    def run_build_main(self, argv: list[str], *, musl_prefix: Path | None = None):
        with tempfile.TemporaryDirectory(prefix="build-scope-test-") as tmp:
            base = Path(tmp).resolve()
            root = base / "workspace"
            for pkg in ("git-helper", "tls", "execd", "poracode-cli"):
                write_file(root / pkg / "package.blood", f'Package {{ name: "{pkg}" }}\n')
            bin_dir = base / "bin"
            prefix = musl_prefix or (base / "musl")
            prefix.mkdir(parents=True, exist_ok=True)
            mock_git = MagicMock()
            mock_curl = MagicMock()
            mock_sqlite = MagicMock()
            mock_copy = MagicMock()
            mock_prepare = MagicMock(return_value="x86_64-unknown-linux-musl")
            mock_linkage = MagicMock(return_value={"arch": "x64", "static": True})
            mock_blood = MagicMock()
            fake_modules = {
                "git_deps": MagicMock(prepare=mock_git),
                "curl_deps": MagicMock(prepare=mock_curl),
                "sqlite_deps": MagicMock(prepare=mock_sqlite),
                "linux_release": MagicMock(prepare=mock_prepare, linkage=mock_linkage),
            }
            full_argv = ["build.py", *(("--linux-musl-prefix", str(prefix)) if musl_prefix else ()), *argv]
            with (
                patch.object(sys, "argv", full_argv),
                patch.object(build_script, "ROOT", root),
                patch.object(build_script, "BIN", bin_dir),
                patch.object(build_script, "SYSTEM", "linux"),
                patch.object(build_script, "WINDOWS", False),
                patch.object(build_script, "supported", return_value=("poracode-cli", "execd", "git-helper", "mcp-relay")),
                patch.object(build_script, "compiler_env", return_value={}),
                patch.object(build_script, "copy_workspace", mock_copy),
                patch.object(build_script, "blood", mock_blood),
                patch.dict(sys.modules, fake_modules),
            ):
                build_script.main()
            return {
                "git": mock_git,
                "curl": mock_curl,
                "sqlite": mock_sqlite,
                "copy": mock_copy,
                "prepare": mock_prepare,
                "blood": mock_blood,
            }

    def test_musl_cli_only_skips_host_c_deps_and_scopes_linux_release(self) -> None:
        with tempfile.TemporaryDirectory(prefix="musl-prefix-") as tmp:
            res = self.run_build_main(["poracode-cli"], musl_prefix=Path(tmp))
        res["git"].assert_not_called()
        res["curl"].assert_not_called()
        res["sqlite"].assert_not_called()
        res["copy"].assert_called_once()
        res["prepare"].assert_called_once()
        self.assertEqual(res["prepare"].call_args.kwargs["helpers"], ["poracode-cli"])

    def test_musl_execd_only_skips_portable_workspace_and_stages_host_sqlite(self) -> None:
        with tempfile.TemporaryDirectory(prefix="musl-prefix-") as tmp:
            res = self.run_build_main(["execd"], musl_prefix=Path(tmp))
        res["git"].assert_not_called()
        res["curl"].assert_not_called()
        res["sqlite"].assert_called_once()
        res["copy"].assert_not_called()
        res["prepare"].assert_not_called()

    def test_musl_cli_and_execd_excludes_execd_from_portable_prepare(self) -> None:
        with tempfile.TemporaryDirectory(prefix="musl-prefix-") as tmp:
            res = self.run_build_main(["poracode-cli", "execd"], musl_prefix=Path(tmp))
        res["git"].assert_not_called()
        res["curl"].assert_not_called()
        res["sqlite"].assert_called_once()
        res["copy"].assert_called_once()
        self.assertEqual(res["prepare"].call_args.kwargs["helpers"], ["poracode-cli"])


class BuildBloodHelpersCliPrefixTests(unittest.TestCase):
    def test_linux_prefix_cli_only_uses_musl_openssl_when_full_cache_absent(self) -> None:
        mod = load_build_blood_helpers()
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
                self.assertEqual(calls, [(cache / "musl-cli", "musl_openssl")])
                # Default full build still uses full musl prefix.
                calls.clear()
                got_default = mod.linux_prefix()
                self.assertEqual(got_default, cache / "musl")
                self.assertEqual(calls, [(cache / "musl", "musl")])
                # When full musl prefix already exists, cli_only reuses it.
                calls.clear()
                got_full = mod.linux_prefix(cli_only=True)
                self.assertEqual(got_full, cache / "musl")
                self.assertEqual(calls, [(cache / "musl", "musl")])

    def test_verify_cli_uses_linux_prefix_cli_only_on_linux_only(self) -> None:
        mod = load_build_blood_helpers()
        with tempfile.TemporaryDirectory(prefix="verify-cli-") as tmp:
            cli_prefix = Path(tmp) / "musl-cli"
            seen_envs = []

            def fake_run(*args, **env):
                seen_envs.append((args, env))

            with (
                patch.object(mod.sys, "platform", "linux"),
                patch.object(mod, "linux_prefix", return_value=cli_prefix) as mock_prefix,
                patch.object(mod, "run", side_effect=fake_run),
            ):
                mod.verify_cli()
            mock_prefix.assert_called_once_with(cli_only=True)
            self.assertTrue(any(env.get("BLOOD_MUSL_PREFIX") == str(cli_prefix) for _, env in seen_envs))

            # Non-Linux platforms must not invoke linux_prefix().
            with (
                patch.object(mod.sys, "platform", "darwin"),
                patch.object(mod, "linux_prefix", side_effect=AssertionError("linux_prefix called on darwin")),
                patch.object(mod, "run"),
            ):
                mod.verify_cli()


class RustContractsLinkSearchTests(unittest.TestCase):
    def test_link_search_flags_reads_legacy_and_cargo_build_dir_outputs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rust-contracts-test-") as tmp:
            base = Path(tmp).resolve()
            rust = base / "x86_64-pc-windows-msvc" / "ci-release"
            native_dir = base / "registry" / "windows_x86_64_msvc-0.52.6" / "lib"
            legacy_dir = base / "legacy-lib"
            plain_dir = base / "plain=dir"
            for d in (native_dir, legacy_dir, plain_dir):
                d.mkdir(parents=True)
            # Cargo 1.101 build-dir layout: build/<pkg>/<hash>/run/stdout
            write_file(
                rust / "build/windows_x86_64_msvc/abc123/run/stdout",
                "\n".join(
                    [
                        "cargo:rerun-if-changed=build.rs",
                        f"cargo:rustc-link-search=native={native_dir}",
                        f"cargo::rustc-link-search=native={native_dir}",
                        f"cargo::rustc-link-search={plain_dir}",
                        f"cargo:rustc-link-search=native={base / 'does-not-exist'}",
                    ]
                )
                + "\n",
            )
            # Legacy Cargo layout: build/<pkg>-<hash>/output
            write_file(
                rust / "build/other-def456/output",
                f"cargo:rustc-link-search=native={legacy_dir}\n",
            )
            flags = rust_contracts.link_search_flags(rust)
            self.assertEqual(
                flags,
                [
                    "-L",
                    f"native={legacy_dir}",
                    "-L",
                    f"native={native_dir}",
                    "-L",
                    str(plain_dir),
                ],
            )
            # target_flags() forwards link_search_flags() on every platform.
            with (
                patch.object(rust_contracts, "RUST", rust),
                patch.object(rust_contracts, "WINDOWS", True),
            ):
                self.assertEqual(
                    rust_contracts.target_flags(),
                    [
                        "--target",
                        "x86_64-pc-windows-msvc",
                        "-Ctarget-feature=+crt-static",
                        "-L",
                        f"native={legacy_dir}",
                        "-L",
                        f"native={native_dir}",
                        "-L",
                        str(plain_dir),
                    ],
                )

    def test_link_dir_includes_static_archives_in_build_dir_layout(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rust-contracts-linkdir-") as tmp:
            base = Path(tmp).resolve()
            rust = base / "x86_64-pc-windows-msvc" / "ci-release"
            write_file(rust / "build/foo/111/out/libfoo-111.rlib", "rlib")
            write_file(rust / "build/foo/111/out/windows.0.52.0.lib", "lib")
            write_file(rust / "build/bar/222/out/libbar.a", "archive")
            write_file(rust / "build/bar/222/out/ignored.rmeta", "rmeta")
            scratch = base / "scratch"
            scratch.mkdir()
            with patch.object(rust_contracts, "RUST", rust):
                deps = rust_contracts.link_dir(scratch)
            self.assertEqual(
                sorted(p.name for p in deps.iterdir()),
                ["libbar.a", "libfoo-111.rlib", "windows.0.52.0.lib"],
            )


if __name__ == "__main__":
    unittest.main()
