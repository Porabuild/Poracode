import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import blood from "../build/blood-helpers.cjs";
import { resolveTar, tarCommand } from "./server-host-tools.mjs";
import {
  checkBlood,
  checkHostSelection,
  checkLinks,
  inspect as inspectHandshake,
  pinnedManifests,
  publishBlood,
  validateBloodHello,
} from "./prepare-blood-helpers.mjs";
import { signMacBlood, verifyMacCodeSignature, verifySignature } from "./sign-mac-execd.mjs";
import { installBlood } from "./install-blood-helpers.mjs";
import { cliTarget, stageCliFromArchives } from "./prepare-cli.mjs";
import { buildElectronBuilderConfig } from "./build-desktop-artifact.mjs";
import { affectsBloodHelpers } from "./ci-change-scope.mjs";

const ledger = JSON.parse(readFileSync("blood-helpers/parity/ledger.json", "utf8"));

function scratch(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "blood-stage-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pe(subsystem) {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(subsystem, 156);
  return bytes;
}

function computerUseHello(platform, arch) {
  return {
    helperVersion: "0.5.1",
    protocolVersion: 4,
    minClientProtocolVersion: 1,
    platform,
    arch,
    displayServer: null,
    screenLocked: false,
    capabilities: {
      backgroundPointer: true,
      backgroundKeyboard: true,
      backgroundChords: platform === "darwin",
      accessibilityTree: true,
      elementActions: true,
      occludedCapture: true,
      foregroundInput: true,
      launchApp: true,
      stableWindowIds: platform === "darwin",
    },
    permissions: { accessibility: "denied", screenRecording: "denied" },
    lockedUse: { supported: platform === "darwin", signed: false, paused: false, active: false },
    notes: [],
  };
}

function hostdHello(platform, arch) {
  return {
    helper: "poracode-hostd",
    helperVersion: "0.2.0",
    protocolVersion: 1,
    remoteProtocolVersion: 17,
    platform,
    arch,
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
}

void test("only cross-architecture macOS handshakes allow time for Rosetta translation", () => {
  const other = process.arch === "arm64" ? "x64" : "arm64";
  for (const [platform, arch, timeout] of [
    ["darwin", process.arch, 5_000],
    ["darwin", other, 30_000],
    ["linux", other, 5_000],
    ["win32", "x64", 5_000],
  ]) {
    const calls = [];
    const run = (file, args, options) => {
      calls.push([file, ...args, options.timeout]);
      return JSON.stringify(hostdHello(platform, arch));
    };
    inspectHandshake("hostd", "hostd", platform, arch, run);
    const prefix =
      platform === "darwin" ? ["/usr/bin/arch", arch === "x64" ? "-x86_64" : "-arm64"] : [];
    assert.deepEqual(calls, [[...prefix, "hostd", "--hello", timeout]]);
  }
});

void test("both execd probes use the Rosetta deadline and preserve nested failures", () => {
  const arch = process.arch === "arm64" ? "x64" : "arm64";
  const calls = [];
  const failure = Object.assign(new Error("private stderr"), { code: "ETIMEDOUT" });
  const run = (_file, args, options) => {
    calls.push([args.at(-1), options.timeout]);
    if (args.at(-1) === "--hello-v6") throw failure;
    return "{}";
  };
  assert.throws(
    () => inspectHandshake("execd", "execd", "darwin", arch, run),
    (error) => {
      assert.equal(error.cause.cause, failure);
      assert.equal(
        error.message,
        `Blood execd handshake failed for darwin-${arch}: code=ETIMEDOUT`,
      );
      return true;
    },
  );
  assert.deepEqual(calls, [
    ["--hello", 30_000],
    ["--hello-v6", 30_000],
  ]);
});

void test("handshake errors retain the cause and report only safe failure details", () => {
  const launchError = (fields) => Object.assign(new Error("private stderr"), fields);
  for (const [failure, detail] of [
    [
      launchError({ code: "ETIMEDOUT", signal: "SIGTERM", status: null }),
      "code=ETIMEDOUT signal=SIGTERM",
    ],
    [launchError({ signal: "SIGKILL" }), "signal=SIGKILL"],
    [launchError({ status: 7 }), "status=7"],
    [new assert.AssertionError({ message: "private payload" }), "invalid handshake response"],
    [null, "invalid handshake response"],
  ]) {
    const run = () => {
      throw failure;
    };
    assert.throws(
      () => inspectHandshake("hostd", "hostd", "darwin", "x64", run),
      (error) => {
        assert.equal(error.cause, failure);
        assert.equal(error.message, `Blood hostd handshake failed for darwin-x64: ${detail}`);
        return true;
      },
    );
  }
  assert.throws(
    () => inspectHandshake("hostd", "hostd", "darwin", "x64", () => "private output"),
    (error) => {
      assert.equal(error.message, "Blood hostd handshake failed for darwin-x64: invalid JSON");
      assert(error.cause instanceof SyntaxError);
      return true;
    },
  );
});

void test("the hostd handshake produces a separate versioned Blood manifest", () => {
  const hello = hostdHello("darwin", "arm64");
  const check = (frame) => validateBloodHello("hostd", frame, "fixture", "darwin", "arm64");
  assert.deepEqual(check(hello), {
    helper: "poracode-hostd",
    helperVersion: "0.2.0",
    protocolVersion: 1,
    clientProtocolVersion: 1,
    remoteProtocolVersion: 17,
    capabilities: hello.capabilities,
  });
  for (const patch of [
    { helper: "poracode-relay" },
    { protocolVersion: 2 },
    { remoteProtocolVersion: 16 },
    { helperVersion: "0.1.9" },
    { platform: "linux" },
    { arch: "x64" },
    { capabilities: hello.capabilities.slice(0, -1) },
  ])
    assert.throws(() => check({ ...hello, ...patch }));
});

void test("the original computer-use handshake produces a separate versioned Blood manifest", () => {
  const hello = computerUseHello("darwin", "arm64");
  const check = (frame) => validateBloodHello("computer-use", frame, "fixture", "darwin", "arm64");
  assert.deepEqual(check(hello), {
    helper: "poracode-computer-use",
    helperVersion: "0.5.1",
    protocolVersion: 4,
    minClientProtocolVersion: 1,
    clientProtocolVersion: 4,
  });
  assert.equal(hello.helper, undefined);
  for (const patch of [
    { protocolVersion: 3 },
    { helperVersion: "0.5.0" },
    { minClientProtocolVersion: 2 },
    { lockedUse: {} },
    { capabilities: {} },
  ])
    assert.throws(() => check({ ...hello, ...patch }));
});

function fixture(root, platform, arches, entries = blood.layout(platform, arches)) {
  const evidence = platform === "win32" ? "windows" : platform;
  for (const { slot, dir, pinned, files } of entries) {
    const primaryFiles = files.filter(({ role }) => !role);
    const roleFiles = files.filter(({ role }) => role);
    const records = {};
    const roleArtifacts = {};
    for (const { target, filename, role } of files) {
      mkdirSync(join(root, dir, target), { recursive: true });
      const path = join(root, dir, target, filename);
      const isGui = blood.windowsGui.has(slot) || blood.windowsGuiRoles.has(filename);
      writeFileSync(
        path,
        platform === "win32" ? pe(isGui ? 2 : 3) : Buffer.from(slot + target + filename),
      );
      if (role) {
        roleArtifacts[target + "/" + filename] = blood.fingerprint(path);
      } else {
        records[target] = {
          ...blood.fingerprint(path),
          ...(pinned ? { relativePath: target + "/" + filename } : {}),
        };
      }
    }
    // The ledger names each identity, also of a helper that has no receipt for a system yet.
    const helper = { relay: "relay-server", cli: "poracode-cli" }[slot] ?? slot;
    const synthetic = pinned || slot === "computer-use" || slot === "hostd";
    const contract = synthetic ? {} : ledger.helpers[helper].contract;
    const hello = { ...contract.hello, ...contract.platformHello?.[evidence], platform };
    const manifest = pinned
      ? { ...pinnedManifests[slot], sourceSha256: "a".repeat(64), targets: records }
      : {
          ...validateBloodHello(
            slot,
            slot === "computer-use"
              ? computerUseHello(platform, arches[0])
              : slot === "hostd"
                ? hostdHello(platform, arches[0])
                : { ...hello, arch: arches[0] },
            primaryFiles[0].filename,
            platform,
            arches[0],
          ),
          targets: primaryFiles.map(({ target }) => target),
          artifacts: records,
          ...(roleFiles.length ? { roleArtifacts } : {}),
        };
    writeFileSync(join(root, dir, "manifest.json"), JSON.stringify(manifest));
  }
}

void test(
  "checks the packaged universal macOS host before any thin override",
  { skip: process.platform === "win32" },
  (t) => {
    const root = scratch(t);
    const dir = join(root, "hostd", "darwin-universal");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "poracode-hostd"),
      `#!/bin/sh
echo '{"status":{"activeBackend":"blood"}}'
`,
      { mode: 0o755 },
    );
    checkHostSelection(root, "darwin", "arm64");
  },
);

// The stand-in for the packaged host is a shell script.
void test(
  "a package is refused when its own host does not select the set",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const root = scratch(t);
    const dir = join(root, "hostd", process.platform + "-" + process.arch);
    mkdirSync(dir, { recursive: true });
    const host = (first, later) => {
      rmSync(join(root, "started"), { force: true });
      const reply = (status) => `echo '${JSON.stringify({ status })}'`;
      writeFileSync(
        join(dir, "poracode-hostd"),
        `#!/bin/sh
[ "$1" = --helper-plan-v1 ] || exit 1
if [ -e "$2/started" ]; then ${reply(later)}; else : > "$2/started"; ${reply(first)}; fi
`,
        { mode: 0o755 },
      );
      return () => checkHostSelection(root);
    };
    const selected = { activeBackend: "blood" };
    const rust = (fallbackReason) => ({ activeBackend: "rust", fallbackReason });
    host(selected, rust("invalid"))();
    host(rust("timeout"), selected)();
    assert.throws(host(rust("timeout"), rust("timeout")), /"fallbackReason":"timeout"/u);
    assert.throws(host(rust("invalid"), selected), /"fallbackReason":"invalid"/u);
  },
);

void test("only Nightly and explicit opt-in package Blood, alongside Rust", () => {
  assert.equal(blood.includeBlood({}), false);
  assert.equal(blood.includeBlood({ PORACODE_CHANNEL: "stable" }), false);
  assert.equal(blood.includeBlood({ PORACODE_CHANNEL: "nightly" }), true);
  assert.equal(blood.includeBlood({ PORACODE_CHANNEL: "nightly" }, "win32", "arm64"), false);
  assert.equal(blood.includeBlood({ PORACODE_CHANNEL: "nightly" }, "win", "x64"), true);
  assert.equal(
    blood.includeBlood({
      PORACODE_RELEASE_CHANNEL: "nightly",
      PORACODE_INCLUDE_BLOOD_HELPERS: "0",
    }),
    true,
  );
  assert.equal(blood.includeBlood({ PORACODE_INCLUDE_BLOOD_HELPERS: "1" }), true);
  const previous = { ...process.env };
  try {
    delete process.env.PORACODE_INCLUDE_BLOOD_HELPERS;
    for (const channel of ["stable", "nightly"]) {
      process.env.PORACODE_RELEASE_CHANNEL = channel;
      for (const platform of ["linux", "mac", "win"]) {
        const config = parse(buildElectronBuilderConfig("branded", platform));
        const dirs = config.extraResources.map((entry) => entry.to);
        for (const name of ["execd", "credstore", "wsl-helpers"]) assert(dirs.includes(name));
        assert.equal(dirs.includes("blood-helpers"), channel === "nightly");
        if (channel === "nightly") {
          assert(dirs.includes("relay"));
          if (platform === "win") {
            const armOnly = parse(buildElectronBuilderConfig("branded", "win", true, "arm64"));
            assert(!armOnly.extraResources.some(({ to }) => to === "blood-helpers"));
            assert.equal(
              config.win.signExts.filter((item) => item.startsWith("!blood-helpers")).length,
              blood
                .layout("win32", ["x64"])
                .filter(({ slot }) => slot !== "execd")
                .flatMap(({ files }) => files).length,
            );
            assert(
              config.win.signExts.includes(
                "!blood-helpers\\hostd\\win32-x64\\poracode-profile-owner.exe",
              ),
            );
            assert(
              config.win.signExts.includes(
                "!blood-helpers\\hostd\\win32-x64\\poracode-shell-listener.exe",
              ),
            );
            assert(config.win.signExts.includes("!execd-v1.exe"));
            assert(!config.win.signExts.includes("!poracode-git-helper.exe"));
          }
          if (platform === "mac") {
            const patterns = config.mac.signIgnore.map((pattern) => new RegExp(pattern, "u"));
            assert(
              patterns.some((pattern) =>
                pattern.test("/Contents/Resources/blood-helpers/execd/darwin-arm64/execd-v1"),
              ),
            );
          }
        }
      }
    }
  } finally {
    process.env = previous;
  }
});

void test("publication preserves Rust, keeps the previous Blood tree on failure and refuses extra files", (t) => {
  const root = scratch(t);
  const legacy = join(root, "computer-use-helper");
  mkdirSync(legacy);
  const old = JSON.stringify({
    helperVersion: "0.5.1",
    protocolVersion: 4,
    minClientProtocolVersion: 1,
  });
  writeFileSync(join(legacy, "manifest.json"), old);
  const rust = join(root, "execd");
  mkdirSync(rust);
  writeFileSync(join(rust, "manifest.json"), "rust generation");
  const dest = join(root, "blood-helpers");
  publishBlood(root, (next) => fixture(next, "linux", ["x64"]));
  assert.equal(checkBlood(dest, "linux", ["x64"]).length, 14);
  assert.throws(
    () =>
      publishBlood(root, () => {
        throw new Error("failed stage");
      }),
    /failed stage/u,
  );
  assert.equal(checkBlood(dest, "linux", ["x64"]).length, 14);
  assert.equal(readFileSync(join(legacy, "manifest.json"), "utf8"), old);
  assert(existsSync(join(dest, "computer-use-helper", "linux-x64", "poracode-computer-use")));
  assert(existsSync(join(dest, "hostd", "linux-x64", "poracode-hostd")));
  const manifest = join(dest, "computer-use-helper", "manifest.json");
  const current = JSON.parse(readFileSync(manifest, "utf8"));
  for (const patch of [{ helperVersion: "0.5.0" }, { minClientProtocolVersion: 2 }]) {
    writeFileSync(manifest, JSON.stringify({ ...current, ...patch }));
    assert.throws(() => checkBlood(dest, "linux", ["x64"]));
  }
  writeFileSync(manifest, JSON.stringify(current));
  const hostdManifest = join(dest, "hostd", "manifest.json");
  const currentHostd = JSON.parse(readFileSync(hostdManifest, "utf8"));
  for (const patch of [{ helperVersion: "0.1.0" }, { remoteProtocolVersion: 16 }]) {
    writeFileSync(hostdManifest, JSON.stringify({ ...currentHostd, ...patch }));
    assert.throws(() => checkBlood(dest, "linux", ["x64"]));
  }
  writeFileSync(hostdManifest, JSON.stringify(currentHostd));
  assert.equal(checkBlood(dest, "linux", ["x64"]).length, 14);
  writeFileSync(join(dest, "extra"), "unexpected");
  assert.throws(() => checkBlood(dest, "linux", ["x64"]), /Unexpected Blood resources/u);
  assert.equal(readFileSync(join(rust, "manifest.json"), "utf8"), "rust generation");
});

function archive(root, platform, arch) {
  fixture(join(root, platform + "-" + arch), platform, [arch]);
  pack(root, platform + "-" + arch);
}

function pack(root, target) {
  const src = join(root, target);
  execFileSync(...tarCommand(resolveTar(), ["-cf", src + ".tar", "-C", src, "."]), {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
}

void test("each system ships exactly the programs it can run", () => {
  const names = (...args) => blood.layout(...args).map(({ slot }) => slot);
  const shared = names("darwin", ["arm64", "x64"]);
  assert.deepEqual(shared, [
    "credstore",
    "usage-scanner",
    "relay",
    "computer-use",
    "hostd",
    "git-helper",
    "mcp-relay",
    "execd",
    "hook",
    "chrome-native-host",
    "hostdb-writer",
    "cli",
  ]);
  assert.deepEqual(names("linux", ["x64"]), [...shared.slice(0, -1), "wslfs", "wslexec", "cli"]);
  assert.deepEqual(names("win32", ["x64"]), [
    ...shared.slice(0, -1),
    "service-launcher",
    "pty-job-owner",
    "cli",
  ]);
  assert.throws(() => blood.layout("linux", ["x64"], true), /Only a Windows package/u);
  assert.throws(() => blood.layout("win32", ["arm64"]));
  assert.deepEqual(blood.cliLayout("darwin", ["arm64", "x64"])[0].files, [
    { target: "darwin-universal", filename: "poracode-cli" },
  ]);
});

void test("every package takes the CLI from the archives, with or without the other helpers", (t) => {
  const root = scratch(t);
  for (const [platform, arch, more] of [
    ["linux", "x64", true],
    ["linux", "arm64", false],
    ["win32", "x64", false],
  ]) {
    const src = join(root, platform + "-" + arch);
    if (more) fixture(src, platform, [arch]);
    fixture(src, platform, [arch], blood.cliLayout(platform, [arch]));
    assert.equal(checkBlood(src, platform, [arch]).length, more ? 14 : 1);
    pack(root, platform + "-" + arch);
  }
  stageCliFromArchives(root, root, ["linux-x64", "linux-arm64"]);
  const manifest = JSON.parse(readFileSync(join(root, "cli/manifest.json"), "utf8"));
  assert.deepEqual(manifest.targets, ["linux-x64", "linux-arm64"]);
  for (const target of manifest.targets) {
    const path = join(root, "cli", target, "poracode-cli");
    assert.deepEqual(blood.fingerprint(path), manifest.artifacts[target]);
  }
  // A Windows package replaces it, also the one for ARM.
  assert.equal(cliTarget("win32", "arm64"), "win32-x64");
  stageCliFromArchives(root, root, ["win32-x64"]);
  assert.deepEqual(readdirSync(join(root, "cli")).sort(), ["manifest.json", "win32-x64"]);
  // The verified backend copy survives relocation of the public launcher.
  installBlood(root, root, "linux", ["x64"]);
  assert(existsSync(join(root, "blood-helpers/cli/linux-x64/poracode-cli")));
  rmSync(join(root, "blood-helpers/cli"), { recursive: true });
  assert.throws(() => checkBlood(join(root, "blood-helpers"), "linux", ["x64"]), /cli/u);
  appendFileSync(join(root, "linux-arm64/cli/linux-arm64/poracode-cli"), "changed");
  pack(root, "linux-arm64");
  assert.throws(() => stageCliFromArchives(root, root, ["linux-arm64"]), /Wrong Blood size/u);
  assert.deepEqual(readdirSync(join(root, "cli")).sort(), ["manifest.json", "win32-x64"]);
});

void test("a Windows package adds the WSL programs of both Linux archives", (t) => {
  const root = scratch(t);
  archive(root, "win32", "x64");
  for (const arch of ["x64", "arm64"]) archive(root, "linux", arch);
  installBlood(root, root, "win32", ["x64"]);
  const dest = join(root, "blood-helpers");
  const files = checkBlood(dest, "win32", ["x64"]);
  const guest = files.filter((path) => !path.endsWith(".exe"));
  assert.equal(files.length, 22);
  assert(existsSync(join(dest, "hostd/win32-x64/poracode-profile-owner.exe")));
  assert(existsSync(join(dest, "hostd/win32-x64/poracode-shell-listener.exe")));
  assert.deepEqual(
    guest.map((path) => path.slice(dest.length + 1).replaceAll("\\", "/")).sort(),
    ["hook", "wslexec", "wslfs"].flatMap((slot) =>
      ["arm64", "x64"].map((arch) => `wsl-helpers/${slot}/linux-${arch}/poracode-${slot}`),
    ),
  );
  // One missing program refuses the whole package.
  rmSync(guest[0]);
  assert.throws(() => checkBlood(dest, "win32", ["x64"]));
  rmSync(join(root, "linux-arm64.tar"));
  assert.throws(() => installBlood(root, root, "win32", ["x64"]));
});

void test("Linux server combines exact x64 and arm64 manifests without losing either executor", (t) => {
  const root = scratch(t);
  for (const arch of ["x64", "arm64"]) archive(root, "linux", arch);
  installBlood(root, root, "linux", ["arm64", "x64"]);
  const dest = join(root, "blood-helpers");
  const files = checkBlood(dest, "linux", ["x64", "arm64"]);
  assert.equal(files.length, 28);
  appendFileSync(files[0], "changed");
  assert.throws(() => checkBlood(dest, "linux", ["x64", "arm64"]), /Wrong Blood size/u);
});

void test("rejects foreign identities, CPU, protocol, versions and missing relay features", () => {
  const { hello } = JSON.parse(
    readFileSync("blood-helpers/parity/evidence/linux/mcp-relay.json", "utf8"),
  );
  for (const patch of [
    { arch: "x64" },
    { platform: "darwin" },
    { helper: "poracode-relay" },
    { helperVersion: "0.0.1" },
    { relayConfigVersion: 2 },
    { probe: false },
    { scopedLaunch: false },
    { httpRelay: false },
  ]) {
    assert.throws(() =>
      validateBloodHello("mcp-relay", { ...hello, ...patch }, "fixture", "linux", "arm64"),
    );
  }
});

void test("macOS signs all twelve files and the CLI and refreshes the byte inventory", (t) => {
  const root = scratch(t);
  fixture(root, "darwin", ["arm64", "x64"]);
  fixture(root, "darwin", ["arm64", "x64"], blood.cliLayout("darwin", ["arm64", "x64"]));
  const signed = [];
  signMacBlood(root, (path) => {
    signed.push(path);
    appendFileSync(path, "signed");
  });
  assert.deepEqual(checkBlood(root, "darwin", ["arm64", "x64"]), signed);
  assert.equal(signed.length, 13);
  const signature = [
    "Authority=Developer ID Application: Fixture",
    "TeamIdentifier=FIXTURE",
    "Timestamp=now",
    "flags=0x10000(runtime)",
  ];
  verifySignature(signature.join("\n"), "FIXTURE");
  for (const field of signature)
    assert.throws(() =>
      verifySignature(signature.filter((value) => value !== field).join("\n"), "FIXTURE"),
    );
  const inspect = (intel) => (_tool, args) => {
    if (args[0] === "--verify") {
      assert.deepEqual(args, ["--verify", "--strict", "--all-architectures", "binary"]);
      return { status: 0 };
    }
    if (args[0] === "-archs") return { status: 0, stdout: "arm64 x86_64\n" };
    assert.equal(args[2], "--arch");
    return args[3] === "x86_64" ? intel : { status: 0, stderr: signature.join("\n") };
  };
  verifyMacCodeSignature("binary", "FIXTURE", inspect({ status: 0, stderr: signature.join("\n") }));
  assert.throws(
    () => verifyMacCodeSignature("binary", "FIXTURE", inspect({ status: 1 })),
    /--display/u,
  );
  assert.throws(
    () => verifyMacCodeSignature("binary", "FIXTURE", inspect({ status: 0, stderr: "adhoc" })),
    /Developer ID/u,
  );
});

void test("Windows uses GUI programs without a console and rejects changed bytes", (t) => {
  const root = scratch(t);
  fixture(root, "win32", ["x64"]);
  const files = checkBlood(root, "win32", ["x64"]);
  assert.equal(files.length, 16);
  for (const slot of blood.windowsGui) {
    const file = join(root, slot + ".exe");
    writeFileSync(file, pe(3));
    assert.throws(() => checkLinks(file, "win32", "x64", slot), /GUI image/u);
    rmSync(file);
  }
  for (const roleFile of blood.windowsGuiRoles) {
    const file = join(root, roleFile);
    writeFileSync(file, pe(3));
    assert.throws(() => checkLinks(file, "win32", "x64", "hostd", roleFile), /GUI image/u);
    rmSync(file);
  }
  const hostdConsole = join(root, "poracode-hostd-console.exe");
  writeFileSync(hostdConsole, pe(3));
  checkLinks(hostdConsole, "win32", "x64", "hostd", "poracode-hostd.exe");
  rmSync(hostdConsole);
  const roleBin = join(root, "hostd/win32-x64/poracode-profile-owner.exe");
  appendFileSync(roleBin, "tampered");
  assert.throws(() => checkBlood(root, "win32", ["x64"]), /Wrong Blood size/u);
  writeFileSync(roleBin, pe(2));
  assert.equal(checkBlood(root, "win32", ["x64"]).length, 16);
  appendFileSync(files[0], "changed");
  assert.throws(() => checkBlood(root, "win32", ["x64"]), /Wrong Blood size/u);
  assert(!existsSync(join(root, "execd", "win32-arm64")));
});

void test(
  "verify both macOS hostd slices with the installed lipo",
  { skip: process.platform !== "darwin" },
  (t) => {
    const root = scratch(t);
    const object = join(root, "universal.o");
    const thin = join(root, "thin.o");
    execFileSync(
      "clang",
      ["-arch", "arm64", "-arch", "x86_64", "-x", "c", "-c", "-", "-o", object],
      { input: "int fixture;" },
    );
    execFileSync("lipo", [object, "-thin", "arm64", "-output", thin]);
    execFileSync("python3", [
      "-c",
      `
import runpy, subprocess, sys
verify = runpy.run_path("scripts/build-blood-helpers.py")["verify_macos_hostd"]
verify(sys.argv[1])
try:
    verify(sys.argv[2])
except subprocess.CalledProcessError:
    pass
else:
    raise AssertionError("accepted hostd without x86_64")
`,
      object,
      thin,
    ]);
  },
);

void test("the Windows build puts the MSVC linker ahead of Git Bash for host and target", (t) => {
  const root = scratch(t);
  const git = join(root, "Git", "usr", "bin");
  const msvc = join(root, "Visual Studio", "bin");
  for (const dir of [git, msvc]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "link.exe"), "", { mode: 0o755 });
  }
  writeFileSync(join(msvc, "cl.exe"), "", { mode: 0o755 });
  execFileSync(process.platform === "win32" ? "python" : "python3", [
    "-c",
    `
import os, runpy, shutil, sys
from pathlib import Path
select = runpy.run_path("scripts/build-blood-helpers.py")["prefer_msvc_linker"]
git, msvc = map(Path, sys.argv[1:])
os.environ["PATH"] = os.pathsep.join(sys.argv[1:])
assert (git / "link.exe").samefile(shutil.which("link.exe"))
select()
assert (msvc / "link.exe").samefile(shutil.which("link.exe"))
(msvc / "link.exe").unlink()
try:
    select()
except RuntimeError:
    pass
else:
    raise AssertionError("the fallback link.exe was accepted")
`,
    git,
    msvc,
  ]);
});

void test("helper-scoped Linux musl validation and CLI prefix unit tests pass", () => {
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-B", "blood-helpers/scripts/test_linux_release.py"],
    { stdio: "pipe" },
  );
});

void test("Blood CI compares every writer part and propagates parallel failures", () => {
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-B", "blood-helpers/scripts/test_ci_writer.py"],
    { stdio: "pipe" },
  );
});

void test("Blood CI uses one Windows writer and checks the combined coverage", () => {
  const { helpers, windows_helpers, windows_writer, writer_shards, writer_coverage } = parse(
    readFileSync(".github/workflows/_blood-helpers.yml", "utf8"),
  ).jobs;
  assert.equal(helpers.needs, undefined);
  assert.equal(windows_writer.if, "${{ !inputs.release && !inputs.cli_only }}");
  assert.equal(windows_helpers.needs, "windows_writer");
  assert.match(
    windows_helpers.if,
    /inputs\.release \|\| inputs\.cli_only \|\| needs\.windows_writer\.result == 'success'/u,
  );
  assert.equal(writer_shards.needs, "windows_writer");
  assert.equal(writer_shards.strategy["fail-fast"], false);
  assert.deepEqual(writer_shards.strategy.matrix.group, [0, 1, 2, 3]);
  assert(
    writer_shards.steps.some((step) =>
      step.run?.includes("--verify-hostdb --writer-shard ${{ matrix.group }}"),
    ),
  );
  assert.equal(writer_coverage.needs, "writer_shards");
  assert.equal(writer_coverage["runs-on"], "ubuntu-24.04");
  assert(
    writer_coverage.steps.some((step) =>
      step.run?.includes("ci_writer.py --platform win32 tmp/writer-results"),
    ),
  );
  const producer = windows_writer.steps.find((step) =>
    step.run?.includes("tar -cf tmp/writer.tar"),
  );
  assert.match(producer.run, /--install --windows-writer/u);
  assert.doesNotMatch(producer.run, /blood-toolchain/u);
  for (const job of [windows_writer, writer_shards]) {
    assert.equal(job.env.BUN_INSTALL_GLOBAL_STORE, undefined);
    assert(!job.steps.some((step) => /setup-(bun|node)/u.test(step.uses ?? "")));
    const folders = job.steps.findIndex(
      (step) => step.uses === "./.github/actions/windows-defender-exclusions",
    );
    assert(folders >= 0 && folders < job.steps.findIndex((step) => step.id === "rust-cache"));
  }
  for (const job of [windows_helpers, writer_shards]) {
    assert(
      job.steps.some(
        (step) =>
          step.uses?.startsWith("actions/download-artifact@") &&
          step.with.name === "windows-writer",
      ),
    );
  }
});

void test("Blood caches isolate Cargo targets and discard partial linking inputs", () => {
  const { helpers, windows_helpers, windows_writer, writer_shards } = parse(
    readFileSync(".github/workflows/_blood-helpers.yml", "utf8"),
  ).jobs;
  const targets = [
    "target",
    "target-blood-deps",
    "target-blood-cli",
    "target-blood-hostdb",
    "target-blood-hostd",
  ];
  for (const job of [windows_writer, writer_shards, helpers, windows_helpers]) {
    const writer = job === windows_writer || job === writer_shards;
    const index = job.steps.findIndex((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
    const cache = job.steps[index];
    assert.equal(cache.id, "rust-cache");
    assert.equal(cache.with["prefix-key"], writer ? "blood-writer-v1" : "blood-v1");
    assert.equal(cache.with["shared-key"], writer ? "blood-writer" : undefined);
    assert.deepEqual(
      cache.with.workspaces.trim().split("\n"),
      (writer ? ["target-blood-hostdb"] : targets).map((target) => "native -> " + target),
    );
    assert.equal(
      cache.with["save-if"],
      job === writer_shards
        ? false
        : writer
          ? "${{ github.ref == 'refs/heads/master' }}"
          : "${{ github.ref == 'refs/heads/master' && !inputs.release }}",
    );
    if (!writer) assert.equal(cache.if, "${{ !inputs.cli_only }}");
    const cleanup = job.steps[index + 1];
    assert.equal(
      cleanup.if,
      "${{ !inputs.cli_only && steps.rust-cache.outputs.cache-hit != 'true' }}",
    );
    assert.equal(cleanup.shell, "bash");
    assert.equal(
      cleanup.run,
      "rm -rf native/target-blood-deps native/target-blood-cli native/target-blood-hostdb",
    );
    const compiler = job.steps.filter(
      (step) =>
        step.uses?.startsWith("actions/cache@") && step.with.path.includes("blood-toolchain"),
    );
    assert.equal(compiler.length, 1);
    assert.equal(
      compiler[0].with.key,
      "blood-toolchain-0.0.28-${{ runner.os }}-${{ runner.arch }}",
    );
    assert.deepEqual(compiler[0].with.path.trim().split("\n"), [
      "tmp/blood-toolchain/*.tar.gz",
      "tmp/blood-toolchain/*.zip",
    ]);
  }
});

void test("computer-use reference and contract edits qualify the Blood helper", () => {
  for (const path of [
    "native/computer-use-helper/src/host/dispatcher.rs",
    "native/computer-use-helper/tests/protocol_roundtrip.rs",
    "scripts/prepare-computer-use-helper.mjs",
    "src/shared/contracts/computerUse.ts",
  ]) {
    assert.equal(affectsBloodHelpers([path]), true, path);
  }
  for (const path of [
    "native/computer-use-helper-other/src/lib.rs",
    "scripts/prepare-computer-use-helper-preview.mjs",
    "src/shared/contracts/computerUse.test.ts",
  ]) {
    assert.equal(affectsBloodHelpers([path]), false, path);
  }
});

void test("computer-use qualification runs on the Nightly inputs before signing", () => {
  const { steps } = parse(readFileSync(".github/workflows/_blood-helpers.yml", "utf8")).jobs
    .helpers;
  const stage = steps.findIndex((step) => step.run?.includes("--computer-use"));
  const verify = steps.findIndex((step) =>
    step.run?.includes("computer-use-helper/tests/test_evidence.py"),
  );
  const sign = steps.findIndex((step) => step.run?.includes("sign-mac-execd.mjs"));
  assert(stage >= 0 && verify > stage && sign > verify);
  // Only a build of the CLI alone, which holds no computer use, leaves them out.
  assert.equal(steps[stage].if, "${{ !inputs.cli_only }}");
  assert.doesNotMatch(steps[stage].run, /inputs\.release/u);
  assert.match(steps[stage].run, /--verify --receipt/u);
  assert.equal(steps[stage].env.QUALIFY, "${{ !inputs.release }}");
  assert.match(
    readFileSync("scripts/build-blood-helpers.py", "utf8"),
    /computer-use-helper\/stage\.py"[\s\S]*?"--installed", \*args\.computer_use/u,
  );
  assert.equal(steps[verify].if, "${{ !inputs.cli_only }}");
  assert.match(steps[verify].run, /check_parity\.py --recorded --platform darwin computer-use/u);
});

void test("CI builds real Linux x64 and arm64 images, Windows x64 and both macOS slices only on relevant changes", () => {
  for (const path of [
    "blood/scripts/desktop.py",
    "blood/tests/test_desktop_helpers.py",
    "blood/packages/shell_desktop/registry.blood",
    "native/hostd/src/remote_settings_defaults.json",
    "blood-helpers/execd/main.blood",
    "blood-helpers/computer-use-helper/backend/windows/uia_tree.cpp",
    "blood-helpers/scripts/verify_computer_use.py",
    "scripts/prepare-blood-helpers.mjs",
    "scripts/build-blood-helpers.py",
    "scripts/prepare-credstore.mjs",
    "scripts/prepare-hostd.mjs",
    "build/blood-frontend.cjs",
    "scripts/prepare-blood-frontend.mjs",
    "scripts/prepare-relay.mjs",
    "scripts/prepare-cli.mjs",
    "scripts/lib/native-helper-prepare.mjs",
    "src/shared/runtimeResourceInventory.ts",
    "src/shared/windowsGuiExecutable.ts",
    "build/blood-helpers.cjs",
    "scripts/prepare-hook.mjs",
    "scripts/prepare-hostdb-writer.mjs",
    "native/hostdb-writer/src/writer.rs",
    "scripts/prepare-chrome-native-host.mjs",
    "src/shared/contracts/ptyJobOwner.ts",
    "src/shared/serverServiceLauncherArtifact.ts",
    "native/poracode-cli/src/args.rs",
    "native/Cargo.lock",
    "native/Cargo.toml",
    "native/rust-toolchain.toml",
  ])
    assert(affectsBloodHelpers([path]));
  assert(
    !affectsBloodHelpers([
      "src/renderer/app.tsx",
      "native/hostd/src/main.rs",
      "blood-helpers/HANDOVER.md",
      "blood-helpers/upstream/index.md",
    ]),
  );
  const workflow = (file) => parse(readFileSync(".github/workflows/" + file + ".yml", "utf8"));
  const { helpers: build, windows_helpers: windows } = workflow("_blood-helpers").jobs;
  assert.deepEqual(windows.steps, build.steps);
  const rows = [...build.strategy.matrix.include.matchAll(/'(\[[^']+\])'/gu)].map((match) =>
    [...JSON.parse(match[1]), ...windows.strategy.matrix.include].map((row) => row.target),
  );
  assert.deepEqual(rows, [
    ["linux-x64", "darwin-universal", "win32-x64"],
    ["linux-x64", "linux-arm64", "darwin-universal", "win32-x64"],
  ]);
  // A pull request packages the server for these systems, so each needs its CLI.
  const packaging = Object.values(workflow("_server-artifact").jobs)
    .filter((job) => job.name?.startsWith("Build and qualify"))
    .flatMap((job) => job.strategy.matrix.include.map((row) => row.target));
  assert.deepEqual(
    packaging.map((target) => target.replace(/^darwin-.*/u, "darwin-universal")).toSorted(),
    rows[0].toSorted(),
  );
  assert(build.steps.some((step) => step.run?.includes("build-blood-helpers.py --install")));
  const desktop = build.steps.find((step) => step.run?.includes("--computer-use"));
  assert.match(desktop.run, /--verify --receipt/u);
  assert(desktop.run.indexOf("--computer-use") < desktop.run.indexOf("--from-bin"));
  const resolver = build.steps.findIndex((step) =>
    step.run?.includes("build-blood-helpers.py --verify-staged"),
  );
  const verifyHostd = build.steps.findIndex((step) => step.run?.includes("--qualify"));
  assert(
    verifyHostd >= 0 &&
      verifyHostd < build.steps.findIndex((step) => step.run?.includes("tar -cf")),
  );
  assert(resolver > build.steps.findIndex((step) => step.run?.includes("sign-mac-execd.mjs")));
  assert(resolver < build.steps.findIndex((step) => step.run?.includes("tar -cf")));
  const ci = workflow("ci").jobs;
  assert(
    ci.lint.steps.some((step) => step.run?.includes("scripts/prepare-blood-helpers.test.mjs")),
  );
  const relay = workflow("_build").jobs.build.steps.find((step) =>
    step.run?.includes("node scripts/install-blood-helpers.mjs"),
  );
  assert.match(relay.run, /prepare-relay\.mjs --platform/u);
  // The Windows job also leaves an arm64 package, which has no Blood set.
  const packaged = workflow("_build").jobs.build.steps.flatMap((step) =>
    [...(step.run ?? "").matchAll(/--check-host (\S+)/gu)].map((match) => match[1]),
  );
  assert.deepEqual(packaged, [
    "release/win-unpacked/resources",
    "release/linux*-unpacked/resources",
  ]);
  // Both Windows packages also need the Linux archives, for WSL.
  for (const job of [workflow("_build").jobs.build, workflow("_server-artifact").jobs.build]) {
    const patterns = job.steps.map((step) => step.with?.pattern ?? "");
    assert(patterns.some((pattern) => pattern.includes("{win32-x64,linux-x64,linux-arm64}")));
  }
  assert(ci.ci_gate.needs.includes("blood_helpers"));
  assert.equal(ci.blood_helpers.secrets, undefined);
  assert.equal(workflow("release-nightly").jobs.blood_helpers.with.release, true);
  // Stable packages take only the CLI, from the same signed build.
  const stable = workflow("release").jobs;
  assert.equal(stable.blood_helpers, undefined);
  assert.deepEqual([stable.cli.with.release, stable.cli.with.cli_only], [true, true]);
  for (const job of [stable.build, stable.server_artifact]) assert(job.needs.includes("cli"));
  const cacheStep = build.steps.find(
    (step) => step.uses?.startsWith("actions/cache@") && step.with.path === "tmp/blood-deps",
  );
  assert.match(cacheStep.with.key, /inputs\.cli_only/u);
  assert.doesNotMatch(cacheStep.with.key, /\*release\.py/u);
  const packages = [
    workflow("_build").jobs.build,
    workflow("_build").jobs.mac_prepare,
    workflow("_server-artifact").jobs.build,
  ];
  for (const job of packages) {
    const from = job.steps.findIndex((step) => /blood-helpers-/u.test(step.with?.pattern ?? ""));
    const staged = job.steps.findIndex((step) =>
      step.run?.includes("prepare-cli.mjs --from-archives tmp/blood-archives"),
    );
    assert(from >= 0 && staged > from);
    assert.deepEqual([job.steps[from].if, job.steps[staged].if], [undefined, undefined]);
  }
  // Windows programs ship unsigned. A step that needs a certificate stops the whole Nightly.
  for (const name of ["_blood-helpers", "_build", "_server-artifact", "release-nightly"])
    assert.doesNotMatch(JSON.stringify(workflow(name)), /AZURE_|sign-windows/u);
  for (const job of [
    workflow("_build").jobs.build,
    workflow("_build").jobs.mac_prepare,
    workflow("_server-artifact").jobs.build,
  ]) {
    assert.equal(
      job.steps.find((step) => step.run?.includes("node scripts/install-blood-helpers.mjs")).if,
      "inputs.channel == 'nightly'",
    );
  }
});

void test("the Blood CLI names the same contract versions as the parts it talks to", () => {
  const number = (path, pattern) => Number(pattern.exec(readFileSync(path, "utf8"))[1]);
  assert.equal(
    number("blood-helpers/poracode-cli/tui.blood", /const TUI_BOOTSTRAP: u64 = (\d+)/u),
    number("src/shared/tuiBootstrap.ts", /TUI_BOOTSTRAP_VERSION = (\d+)/u),
  );
  assert.equal(
    number("blood-helpers/poracode-cli/desktop.blood", /const DESKTOP_MANIFEST: u64 = (\d+)/u),
    number("packages/poracode-cli/lib/desktopBundle.mjs", /DESKTOP_CLI_[A-Z_]*VERSION = (\d+)/u),
  );
  assert.equal(
    number("blood-helpers/poracode-cli/doctor.blood", /const REMOTE_PROTOCOL: u64 = (\d+)/u),
    number("src/shared/remote/protocol/core.ts", /PORACODE_REMOTE_PROTOCOL_VERSION = (\d+)/u),
  );
});
