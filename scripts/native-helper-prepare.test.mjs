// Driver tests for argument parsing, freshness, target selection, and handshakes.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  NATIVE_HELPER_TARGETS,
  UnsupportedArchError,
  builtBinary,
  cargoBuildEnv,
  cargoTargetDirectory,
  copyBuiltBinary,
  isCurrent,
  nativeSourceFingerprint,
  parseArgs,
  prepareWindowsOrLinux,
  readHello,
  recordFreshness,
  requestedTargets,
  resolveCargoProfile,
  runNativeHelperPrepare,
  verifyRequested,
} from "./lib/native-helper-prepare.mjs";
import { spec as helperSpec } from "./prepare-computer-use-helper.mjs";
import { spec as relaySpec } from "./prepare-mcp-relay.mjs";
import { spec as gitHelperSpec } from "./prepare-git-helper.mjs";
import { spec as hostdSpec } from "./prepare-hostd.mjs";
import { spec as credstoreSpec } from "./prepare-credstore.mjs";

const temps = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "native-helper-prepare-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stubHello(dir, payload, name = "stub-helper") {
  if (process.platform === "win32") {
    // Windows CreateProcess cannot launch a shebang script as a helper.
    const path = join(dir, name + ".exe");
    execFileSync("rustc", ["--crate-name", "stub", "-o", path, "-"], {
      cwd: dir,
      input: `fn main() { assert_eq!(std::env::args().nth(1).as_deref(), Some("--hello")); print!("{}", r#"${JSON.stringify(payload)}"#); }`,
    });
    return path;
  }
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s' '${JSON.stringify(payload)}'\n`);
  chmodSync(path, 0o755);
  return path;
}

void describe("workspace helper freshness", () => {
  void it("preserves identical staged executables and replaces same-size changes", () => {
    const root = tempDir();
    const source = join(root, "built");
    const destination = join(root, "staged");
    const bytes = Buffer.alloc(256 * 1024 + 1, 42);
    writeFileSync(source, bytes);
    copyBuiltBinary(source, destination);
    utimesSync(destination, 1, 1);
    const original = statSync(destination).mtimeMs;
    copyBuiltBinary(source, destination);
    assert.equal(statSync(destination).mtimeMs, original);
    bytes[bytes.length - 1] = 43;
    writeFileSync(source, bytes);
    copyBuiltBinary(source, destination);
    assert.deepEqual(readFileSync(destination), bytes);
  });

  void it("invalidates artifacts for workspace input and binary changes, even with old mtimes", () => {
    const root = tempDir();
    const workspace = join(root, "native");
    const target = join(workspace, "target");
    const paths = [
      "Cargo.toml",
      "Cargo.lock",
      "rust-toolchain.toml",
      "rustfmt.toml",
      "git-helper/Cargo.toml",
      "git-helper/.cargo/config.toml",
      "git-helper/src/lib.rs",
      "crates/poracode-terminal/src/lib.rs",
    ];
    for (const path of paths) {
      const file = join(workspace, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, path);
    }
    const binary = join(root, "resources", "helper");
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, "built helper");
    const fingerprint = nativeSourceFingerprint(workspace);
    assert.equal(isCurrent(binary, fingerprint, target, "release"), false);
    recordFreshness(binary, fingerprint, target, "release");
    assert.equal(nativeSourceFingerprint(workspace), fingerprint);
    const corpus = join(workspace, "quality", "fuzz", "corpus");
    mkdirSync(corpus, { recursive: true });
    writeFileSync(join(workspace, "quality", "Cargo.toml"), "[workspace]\n");
    writeFileSync(join(corpus, "seed"), "local fuzz input");
    assert.equal(nativeSourceFingerprint(workspace), fingerprint);
    assert.equal(isCurrent(binary, fingerprint, target, "release"), true);
    assert.equal(isCurrent(binary, fingerprint, target, "dev"), false);
    for (const path of paths) {
      const file = join(workspace, path);
      const previous = readFileSync(file);
      writeFileSync(file, "different");
      utimesSync(file, 1, 1);
      assert.equal(
        isCurrent(binary, nativeSourceFingerprint(workspace), target, "release"),
        false,
        path,
      );
      writeFileSync(file, previous);
    }
    unlinkSync(join(workspace, "git-helper", ".cargo", "config.toml"));
    assert.equal(isCurrent(binary, nativeSourceFingerprint(workspace), target, "release"), false);
    writeFileSync(binary, "different helper");
    assert.equal(isCurrent(binary, fingerprint, target, "release"), false);
  });

  void it("includes the shared driver and helper script in build freshness", () => {
    const root = tempDir();
    const workspace = join(root, "native");
    const script = join(root, "prepare.mjs");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "Cargo.toml"), "[workspace]");
    writeFileSync(script, "old build options");
    const fingerprint = nativeSourceFingerprint(workspace, [script]);
    writeFileSync(script, "new build options");
    assert.notEqual(nativeSourceFingerprint(workspace, [script]), fingerprint);
  });

  void it("does not ignore real source directories named target", () => {
    const root = tempDir();
    mkdirSync(join(root, "src", "target"), { recursive: true });
    writeFileSync(join(root, "Cargo.toml"), "[workspace]");
    writeFileSync(join(root, "src", "target", "mod.rs"), "old");
    const fingerprint = nativeSourceFingerprint(root);
    writeFileSync(join(root, "src", "target", "mod.rs"), "new");
    assert.notEqual(nativeSourceFingerprint(root), fingerprint);
  });

  void it("excludes the resolved Cargo target directory regardless of its name", () => {
    const root = tempDir();
    const target = join(root, "nested", "cargo-output");
    mkdirSync(target, { recursive: true });
    mkdirSync(join(root, "target"));
    writeFileSync(join(root, "Cargo.toml"), "[workspace]");
    writeFileSync(join(target, "artifact"), "first build");
    writeFileSync(join(root, "target", "artifact"), "older build");
    const fingerprint = nativeSourceFingerprint(root, [], target);
    writeFileSync(join(target, "artifact"), "second build");
    writeFileSync(join(root, "target", "artifact"), "newer build");
    assert.equal(nativeSourceFingerprint(root, [], target), fingerprint);
  });

  void it("rebuilds real Cargo output after a backdated source edit", () => {
    const root = tempDir();
    const workspace = join(root, "native");
    const crate = join(workspace, "src");
    const scripts = join(root, "scripts");
    mkdirSync(crate, { recursive: true });
    mkdirSync(join(workspace, "fixture-dep", "src"), { recursive: true });
    mkdirSync(scripts);
    writeFileSync(
      join(workspace, "Cargo.toml"),
      '[package]\nname = "fingerprint-regression"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nfixture-dep = { path = "fixture-dep" }\n\n[build-dependencies]\nfixture-dep = { path = "fixture-dep" }\n',
    );
    writeFileSync(
      join(workspace, "fixture-dep", "Cargo.toml"),
      '[package]\nname = "fixture-dep"\nversion = "0.1.0"\nedition = "2021"\n',
    );
    const dependency = join(workspace, "fixture-dep", "src", "lib.rs");
    writeFileSync(dependency, 'pub fn value() -> &\'static str { "one" }\n');
    const source = join(crate, "main.rs");
    writeFileSync(
      source,
      'fn main() { print!("old {} {}", fixture_dep::value(), env!("FIXTURE_BUILD")); }\n',
    );
    writeFileSync(
      join(workspace, "build.rs"),
      'fn main() { println!("cargo:rustc-env=FIXTURE_BUILD={}", fixture_dep::value()); }\n',
    );
    const script = join(scripts, "fixture.mjs");
    writeFileSync(script, "fixture");
    execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: workspace });
    const driver = new URL("./lib/native-helper-prepare.mjs", import.meta.url);
    const previousTarget = process.env.CARGO_TARGET_DIR;
    process.env.CARGO_TARGET_DIR = join(workspace, "custom-cargo-output");
    try {
      const triple = /host: ([^\r\n]+)/u.exec(
        execFileSync("rustc", ["-vV"], { encoding: "utf8", cwd: workspace }),
      )[1];
      const target = {
        arch: process.arch,
        id: `${process.platform === "win32" ? "win32" : "linux"}-${process.arch}`,
        triple,
      };
      const ctx = {
        repoRoot: root,
        crateRoot: workspace,
        resourcesRoot: join(root, "resources"),
        binaryName: "fingerprint-regression",
        scriptName: "fixture",
        profile: "dev",
      };
      const targetDirectory = cargoTargetDirectory(workspace);
      const fingerprint = () =>
        nativeSourceFingerprint(workspace, [fileURLToPath(driver), script], targetDirectory);
      const first = fingerprint();
      assert.equal(
        prepareWindowsOrLinux(
          ctx,
          process.platform === "win32" ? "win" : "linux",
          [target],
          first,
          false,
          targetDirectory,
        ),
        true,
      );
      const binary = join(
        ctx.resourcesRoot,
        target.id,
        process.platform === "win32" ? "fingerprint-regression.exe" : "fingerprint-regression",
      );
      assert.equal(execFileSync(binary, { encoding: "utf8" }), "old one one");
      writeFileSync(
        source,
        'fn main() { print!("new {} {}", fixture_dep::value(), env!("FIXTURE_BUILD")); }\n',
      );
      utimesSync(source, 1, 1);
      const second = fingerprint();
      assert.notEqual(second, first);
      assert.equal(
        prepareWindowsOrLinux(
          ctx,
          process.platform === "win32" ? "win" : "linux",
          [target],
          second,
          false,
          targetDirectory,
        ),
        true,
      );
      assert.equal(execFileSync(binary, { encoding: "utf8" }), "new one one");
      assert.equal(fingerprint(), second);
      writeFileSync(dependency, 'pub fn value() -> &\'static str { "two" }\n');
      utimesSync(dependency, 1, 1);
      const third = fingerprint();
      assert.notEqual(third, second);
      assert.equal(
        prepareWindowsOrLinux(
          ctx,
          process.platform === "win32" ? "win" : "linux",
          [target],
          third,
          false,
          targetDirectory,
        ),
        true,
      );
      assert.equal(execFileSync(binary, { encoding: "utf8" }), "new two two");
      const debugBinary = builtBinary(
        targetDirectory,
        triple,
        ctx.profile,
        ctx.binaryName,
        process.platform === "win32" ? ".exe" : "",
      );
      prepareWindowsOrLinux(
        { ...ctx, profile: "release" },
        process.platform === "win32" ? "win" : "linux",
        [target],
        third,
        false,
        targetDirectory,
      );
      assert.equal(execFileSync(debugBinary, { encoding: "utf8" }), "new two two");
    } finally {
      if (previousTarget === undefined) delete process.env.CARGO_TARGET_DIR;
      else process.env.CARGO_TARGET_DIR = previousTarget;
    }
  });
});

void describe("parseArgs", () => {
  void it("parses shared flags for the relay spec", () => {
    assert.deepEqual(parseArgs(["--host-only", "--require", "--platform=linux"], {}), {
      arch: null,
      check: false,
      force: false,
      hostOnly: true,
      platform: "linux",
    });
    assert.deepEqual(parseArgs(["--require"]), parseArgs([]));
    assert.equal(parseArgs(["--arch", "arm64"], {}).arch, "arm64");
    assert.throws(() => parseArgs(["--dev"], {}), /Unknown argument: --dev/u);
    assert.throws(() => parseArgs(["--platform"], {}), /requires a value/u);
  });

  void it("parses the computer-use --dev flag only for its spec", () => {
    const options = parseArgs(["--dev", "--check"], helperSpec.extraFlags);
    assert.equal(options.dev, true);
    assert.equal(options.check, true);
    assert.equal(parseArgs([], helperSpec.extraFlags).dev, false);
    assert.throws(() => parseArgs(["--dev"], {}), /Unknown argument/u);
  });
});

void describe("requestedTargets", () => {
  void it("selects the macOS universal target and per-arch Windows targets", () => {
    assert.deepEqual(requestedTargets("mac", null, true, "x64", NATIVE_HELPER_TARGETS, "relay"), [
      { arch: "universal", id: "darwin-universal" },
    ]);
    assert.deepEqual(
      requestedTargets("win", "arm64", true, "x64", NATIVE_HELPER_TARGETS, "relay"),
      [{ arch: "arm64", id: "win32-arm64", triple: "aarch64-pc-windows-msvc" }],
    );
    assert.equal(
      requestedTargets("win", null, false, "x64", NATIVE_HELPER_TARGETS, "relay").length,
      2,
    );
    assert.deepEqual(
      requestedTargets("linux", null, false, "x64", NATIVE_HELPER_TARGETS, "relay"),
      [{ arch: "x64", id: "linux-x64", triple: "x86_64-unknown-linux-musl" }],
    );
    assert.deepEqual(
      requestedTargets("linux", null, false, "arm64", NATIVE_HELPER_TARGETS, "relay"),
      [{ arch: "arm64", id: "linux-arm64", triple: "aarch64-unknown-linux-musl" }],
    );
    assert.deepEqual(
      requestedTargets("linux", "arm64", false, "x64", NATIVE_HELPER_TARGETS, "relay"),
      [{ arch: "arm64", id: "linux-arm64", triple: "aarch64-unknown-linux-musl" }],
    );
  });

  void it("throws UnsupportedArchError for an arch with no target", () => {
    assert.throws(
      () => requestedTargets("linux", null, true, "riscv64", NATIVE_HELPER_TARGETS, "relay"),
      (error) =>
        error instanceof UnsupportedArchError &&
        error.message === "Unsupported linux relay architecture: riscv64",
    );
  });

  void it("configures musl-gcc for native Linux musl builds when unset", () => {
    const target = { arch: "arm64", id: "linux-arm64", triple: "aarch64-unknown-linux-musl" };
    assert.equal(
      cargoBuildEnv("linux", target, {}, true, "arm64").CC_aarch64_unknown_linux_musl,
      "musl-gcc",
    );
    assert.equal(
      cargoBuildEnv("linux", target, { CC_aarch64_unknown_linux_musl: "custom-cc" }, true, "arm64")
        .CC_aarch64_unknown_linux_musl,
      "custom-cc",
    );
    assert.equal(
      cargoBuildEnv("linux", target, {}, true, "x64").CC_aarch64_unknown_linux_musl,
      undefined,
    );
    assert.equal(
      cargoBuildEnv("linux", target, {}, false, "arm64").CC_aarch64_unknown_linux_musl,
      undefined,
    );
  });

  void it("rejects a non-universal macOS arch with a plain usage error", () => {
    assert.throws(
      () => requestedTargets("mac", "x64", false, "x64", NATIVE_HELPER_TARGETS, "helper"),
      /The macOS helper is always staged as a universal binary/u,
    );
  });
});

void describe("mandatory native tools", () => {
  for (const flags of [[], ["--require"]]) {
    void it("rejects a missing Rust toolchain with " + (flags[0] ?? "default options"), () => {
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./prepare-git-helper.mjs", import.meta.url)),
          "--host-only",
          ...flags,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: tempDir(), PORACODE_ALLOW_MISSING_GIT_HELPER: "1" },
        },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Rust cargo\/rustup is required to build poracode-git-helper/u);
    });
  }
});

void describe("unsupported native helper architecture", () => {
  void it("requires a supported relay target even without --require", () => {
    assert.throws(
      () =>
        runNativeHelperPrepare(relaySpec, {
          platform: "linux",
          arch: "riscv64",
          argv: ["--host-only"],
        }),
      /Unsupported linux relay architecture: riscv64/u,
    );
  });

  void it("still fails for the computer-use helper and with --require", () => {
    assert.throws(
      () =>
        runNativeHelperPrepare(helperSpec, {
          platform: "linux",
          arch: "riscv64",
          argv: ["--host-only"],
        }),
      UnsupportedArchError,
    );
    assert.throws(
      () =>
        runNativeHelperPrepare(relaySpec, {
          platform: "linux",
          arch: "riscv64",
          argv: ["--host-only", "--require"],
        }),
      UnsupportedArchError,
    );
  });

  void it("still fails for the relay on --host-only when --arch is explicit", () => {
    assert.throws(
      () =>
        runNativeHelperPrepare(relaySpec, {
          platform: "linux",
          arch: "riscv64",
          argv: ["--host-only", "--arch", "riscv64"],
        }),
      UnsupportedArchError,
    );
  });
});

void describe("entry-point detection", () => {
  void it("runs the spec when invoked through a symlinked directory", () => {
    // isMain() must compare realpaths: Node realpaths import.meta.url but
    // leaves argv[1] as typed, so a symlinked invocation (macOS /tmp, /var,
    // a linked worktree) would otherwise exit 0 having done nothing.
    const dir = tempDir();
    const real = join(dir, "real");
    mkdirSync(join(real, "scripts", "lib"), { recursive: true });
    mkdirSync(join(real, "native", "mcp-relay", "src"), { recursive: true });
    copyFileSync(
      new URL("./prepare-mcp-relay.mjs", import.meta.url),
      join(real, "scripts", "prepare-mcp-relay.mjs"),
    );
    copyFileSync(
      new URL("./lib/native-helper-prepare.mjs", import.meta.url),
      join(real, "scripts", "lib", "native-helper-prepare.mjs"),
    );
    copyFileSync(
      new URL("../native/mcp-relay/src/main.rs", import.meta.url),
      join(real, "native", "mcp-relay", "src", "main.rs"),
    );
    const link = join(dir, "link");
    symlinkSync(real, link, "dir");
    const result = spawnSync(
      process.execPath,
      [join(link, "scripts", "prepare-mcp-relay.mjs"), "--check"],
      { encoding: "utf8" },
    );
    // Executed, --check fails on the missing manifest under the copied
    // repo root; a broken isMain would exit 0 silently instead.
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /manifest is missing/u);
  });
});

void describe("--hello handshake and manifest verify", () => {
  void it("accepts a valid relay hello and rejects an incompatible one", () => {
    const dir = tempDir();
    const hello = {
      helper: "poracode-mcp-relay",
      helperVersion: "0.4.0",
      relayConfigVersion: relaySpec.expectedVersion(),
      probe: true,
      scopedLaunch: true,
      httpRelay: true,
      platform: "darwin",
      arch: "x64",
    };
    const parsed = readHello(stubHello(dir, hello), relaySpec, relaySpec.expectedVersion());
    assert.equal(parsed.helperVersion, "0.4.0");
    const bad = stubHello(dir, { ...hello, relayConfigVersion: 99 }, "bad-helper");

    assert.throws(
      () => readHello(bad, relaySpec, relaySpec.expectedVersion()),
      /invalid or incompatible --hello payload/u,
    );
  });

  void it("rejects stale relay scoped launch capabilities", () => {
    const version = relaySpec.expectedVersion();
    const hello = {
      helper: "poracode-mcp-relay",
      helperVersion: "0.4.0",
      relayConfigVersion: version,
      probe: true,
      scopedLaunch: true,
      httpRelay: true,
      platform: "darwin",
      arch: "x64",
    };
    assert.doesNotThrow(() => relaySpec.validateHello(hello, "fixture", version));
    assert.throws(
      () => relaySpec.validateHello({ ...hello, scopedLaunch: false }, "fixture", version),
      /invalid or incompatible --hello payload/u,
    );
    const manifest = relaySpec.manifestFields(hello, version);
    assert.throws(
      () => relaySpec.validateHello({ ...hello, httpRelay: false }, "fixture", version),
      /invalid or incompatible --hello payload/u,
    );
    assert.equal(manifest.httpRelay, true);
    assert.equal(relaySpec.manifestMatchesHello({ ...manifest, httpRelay: false }, hello), false);
    assert.throws(
      () => relaySpec.verifyManifest({ ...manifest, httpRelay: false }, version),
      /manifest is incompatible/u,
    );
    assert.equal(manifest.scopedLaunch, true);
    assert.equal(relaySpec.manifestMatchesHello(manifest, hello), true);
    assert.equal(
      relaySpec.manifestMatchesHello({ ...manifest, scopedLaunch: false }, hello),
      false,
    );
    assert.throws(
      () => relaySpec.verifyManifest({ ...manifest, scopedLaunch: false }, version),
      /manifest is incompatible/u,
    );
  });

  void it("rejects macOS credential helpers without generic-password write support", () => {
    const version = credstoreSpec.expectedVersion();
    const hello = {
      helper: "poracode-credstore",
      helperVersion: "0.1.0",
      protocolVersion: version,
      platform: "darwin",
      arch: "arm64",
      backend: "macos-keychain",
      capabilities: ["macos-keychain-write-v1"],
    };
    assert.doesNotThrow(() => credstoreSpec.validateHello(hello, "poracode-credstore", version));
    assert.throws(
      () =>
        credstoreSpec.validateHello({ ...hello, capabilities: [] }, "poracode-credstore", version),
      /invalid or incompatible --hello payload/u,
    );
    const manifest = credstoreSpec.manifestFields(hello, version);
    assert.doesNotThrow(() => credstoreSpec.verifyManifest(manifest, version));
    assert.throws(
      () => credstoreSpec.verifyManifest({ ...manifest, capabilities: [] }, version),
      /incompatible/u,
    );
    assert.equal(credstoreSpec.manifestMatchesHello(manifest, hello), true);
  });

  void it("does not require the macOS-only write capability from Linux credential helpers", () => {
    const version = credstoreSpec.expectedVersion();
    const hello = {
      helper: "poracode-credstore",
      helperVersion: "0.1.0",
      protocolVersion: version,
      platform: "linux",
      arch: "x64",
      backend: "linux-secret-service",
    };
    assert.doesNotThrow(() => credstoreSpec.validateHello(hello, "poracode-credstore", version));
    const manifest = credstoreSpec.manifestFields(hello, version);
    assert.deepEqual(manifest.capabilities, []);
    assert.doesNotThrow(() => credstoreSpec.verifyManifest(manifest, version));
    assert.equal(credstoreSpec.manifestMatchesHello(manifest, hello), true);
  });

  void it("verifies the computer-use hello shape", () => {
    const dir = tempDir();
    const version = helperSpec.expectedVersion();
    const hello = {
      helperVersion: "0.1.0",
      protocolVersion: version,
      minClientProtocolVersion: 1,
      platform: "darwin",
      arch: "arm64",
      displayServer: null,
      capabilities: Object.fromEntries(
        [
          "backgroundPointer",
          "backgroundKeyboard",
          "backgroundChords",
          "accessibilityTree",
          "elementActions",
          "occludedCapture",
          "foregroundInput",
          "launchApp",
          "stableWindowIds",
        ].map((key) => [key, true]),
      ),
      permissions: { accessibility: "granted", screenRecording: "granted" },
      notes: [],
    };
    const parsed = readHello(stubHello(dir, hello), helperSpec, version);
    assert.equal(parsed.protocolVersion, version);
  });

  void it("verifies the git-helper hello shape and protocol mismatch rejection", () => {
    const version = gitHelperSpec.expectedVersion();
    assert.doesNotThrow(() =>
      gitHelperSpec.validateHello(
        {
          helper: "poracode-git-helper",
          helperVersion: "0.1.0",
          protocolVersion: version,
          platform: "win32",
          arch: "x64",
        },
        "poracode-git-helper.exe",
        version,
      ),
    );
    assert.throws(
      () =>
        gitHelperSpec.validateHello(
          {
            helper: "poracode-git-helper",
            helperVersion: "0.1.0",
            protocolVersion: 99,
            platform: "win32",
            arch: "x64",
          },
          "poracode-git-helper.exe",
          version,
        ),
      /invalid or incompatible --hello payload/u,
    );
  });

  for (const capability of [
    "ssh-transport-v1",
    "provider-registry-v1",
    "supervisor-requests-v1",
    "forge-http-v1",
    "pr-watch-v1",
    "push-gateway-v1",
    "device-hub-v1",
    "windows-setup-v1",
    "runtime-download-v1",
    "device-preview-v1",
    "usage-http-v1",
    "acp-rpc-v1",
    "dev-servers-v1",
    "image-preview-store-v1",
    "muse-rpc-v1",
    "mdns-v1",
    "pi-rpc-v1",
    "plugin-artwork-v1",
    "image-variant-store-v1",
    "child-media-v1",
    "local-image-v1",
    "plugin-digest-v1",
    "loopback-proxy-v1",
    "wsl-staging-v1",
    "remote-http-bridge-v1",
    "local-image-thumb-v1",
    "ssh-environment-v1",
    "upgrade-admission-v1",
  ]) {
    void it("rejects hostd binaries without " + capability, () => {
      const version = hostdSpec.expectedVersion();
      const hello = {
        helper: "poracode-hostd",
        helperVersion: "0.2.0",
        protocolVersion: version,
        platform: "darwin",
        arch: "arm64",
        capabilities: [
          "owner-lease-v1",
          "data-fence-v1",
          "http-ops-v1",
          "helper-supervisor-v1",
          "embedded-hostdb-v1",
          "remote-http-v1",
          "remote-ws-v1",
          "static-web-v1",
          "remote-env-v1",
          "managed-stdio-v2",
          "remote-ws-replay-v1",
          "ssh-transport-v1",
          "provider-registry-v1",
          "supervisor-requests-v1",
          "forge-http-v1",
          "pr-watch-v1",
          "push-gateway-v1",
          "device-hub-v1",
          "windows-setup-v1",
          "runtime-download-v1",
          "device-preview-v1",
          "usage-http-v1",
          "acp-rpc-v1",
          "dev-servers-v1",
          "image-preview-store-v1",
          "muse-rpc-v1",
          "mdns-v1",
          "pi-rpc-v1",
          "plugin-artwork-v1",
          "image-variant-store-v1",
          "child-media-v1",
          "local-image-v1",
          "plugin-digest-v1",
          "loopback-proxy-v1",
          "wsl-staging-v1",
          "remote-http-bridge-v1",
          "local-image-thumb-v1",
          "ssh-environment-v1",
          "upgrade-admission-v1",
        ],
      };
      assert.doesNotThrow(() => hostdSpec.validateHello(hello, "poracode-hostd", version));
      assert.throws(
        () =>
          hostdSpec.validateHello(
            {
              ...hello,
              capabilities: hello.capabilities.filter((item) => item !== capability),
            },
            "poracode-hostd",
            version,
          ),
        /invalid or incompatible --hello payload/u,
      );
      const manifest = hostdSpec.manifestFields(hello, version);
      assert.doesNotThrow(() => hostdSpec.verifyManifest(manifest, version));
      const staleManifest = {
        ...manifest,
        capabilities: manifest.capabilities.filter((item) => item !== capability),
      };
      assert.throws(
        () => hostdSpec.verifyManifest(staleManifest, version),
        /missing required capabilities/u,
      );
      assert.equal(hostdSpec.manifestMatchesHello(manifest, hello), true);
      assert.equal(hostdSpec.manifestMatchesHello(staleManifest, hello), false);
    });
  }

  void it("verifies manifest versions and staged targets", () => {
    const dir = tempDir();
    const resourcesRoot = join(dir, "resources");
    const binary = join(resourcesRoot, "linux-x64", "poracode-mcp-relay");
    mkdirSync(join(resourcesRoot, "linux-x64"), { recursive: true });
    writeFileSync(binary, "stub");
    const ctx = {
      repoRoot: dir,
      crateRoot: dir,
      resourcesRoot,
      binaryName: "poracode-mcp-relay",
      noun: "relay",
      scriptName: "prepare-mcp-relay",
      label: "MCP relay",
      helloNoun: "Relay",
      targetTable: NATIVE_HELPER_TARGETS,
      profile: "release",
    };
    const version = relaySpec.expectedVersion();
    const manifest = {
      helper: "poracode-mcp-relay",
      helperVersion: "0.1.0",
      relayConfigVersion: version,
      clientRelayConfigVersion: version,
      probe: true,
      scopedLaunch: true,
      httpRelay: true,
      targets: ["linux-x64"],
      builtAt: new Date().toISOString(),
      gitSha: null,
    };
    verifyRequested(ctx, relaySpec, version, manifest, [
      { arch: "x64", id: "linux-x64", triple: "x86_64-unknown-linux-musl" },
    ]);
    assert.throws(
      () =>
        verifyRequested(ctx, relaySpec, version, { ...manifest, relayConfigVersion: 99 }, [
          { arch: "x64", id: "linux-x64", triple: "x86_64-unknown-linux-musl" },
        ]),
      /manifest is incompatible/u,
    );
    assert.throws(
      () =>
        verifyRequested(ctx, relaySpec, version, { ...manifest, targets: [] }, [
          { arch: "x64", id: "linux-x64", triple: "x86_64-unknown-linux-musl" },
        ]),
      /target is missing from manifest/u,
    );
  });

  void it("includes normalized release channel in helper fingerprint", () => {
    const dir = tempDir();
    const workspace = join(dir, "native");
    const target = join(workspace, "target");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "Cargo.toml"), '[package]\nname = "demo"\n');

    const stableFp = nativeSourceFingerprint(workspace, [], target, {});
    const nightlyFp = nativeSourceFingerprint(workspace, [], target, {
      PORACODE_RELEASE_CHANNEL: "nightly",
    });
    const nightlyLegacyFp = nativeSourceFingerprint(workspace, [], target, {
      PORACODE_CHANNEL: "Nightly",
    });
    assert.notEqual(stableFp, nightlyFp);
    assert.equal(nightlyFp, nightlyLegacyFp);
  });

  void it("defaults local --host-only release builds to ci-release while preserving CI and packaging release builds", () => {
    assert.equal(resolveCargoProfile("release", {}, { hostOnly: true }), "ci-release");
    assert.equal(resolveCargoProfile("release", {}, { hostOnly: false }), "release");
    assert.equal(resolveCargoProfile("release", { CI: "true" }, { hostOnly: true }), "release");
    assert.equal(
      resolveCargoProfile("release", { PORACODE_RELEASE_BUILD: "1" }, { hostOnly: true }),
      "release",
    );
    assert.equal(
      resolveCargoProfile(
        "release",
        { PORACODE_NATIVE_CARGO_PROFILE: "release" },
        { hostOnly: true },
      ),
      "release",
    );
    assert.equal(resolveCargoProfile("dev", {}, { hostOnly: true }), "dev");
  });
});
