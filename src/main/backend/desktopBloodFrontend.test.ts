import { mergeBloodFrontendRuntime } from "@/shared/experimentalRuntime";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bloodFrontendBinaryName, type BloodFrontendTarget } from "@/shared/bloodFrontend";
import {
  DesktopBloodFrontend,
  electronFrontendStatus,
  resolveDesktopBloodFrontend,
  type BloodFrontendFallbackEvent,
  type HelloExecFn,
} from "./desktopBloodFrontend";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function sha256Of(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function hostTarget(): BloodFrontendTarget {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  }
  if (process.platform === "linux") {
    return process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  }
  return "win32-x64";
}

function createFakeLease(overrides: { assertActive?: () => void } = {}) {
  return {
    generation: "gen-blood-test-1",
    paths: {
      dataRoot: "/tmp/poracode-test-root",
      profileNamespace: "profile-ns-test",
      dataFencePath: "/tmp/poracode-test-root/.fence",
      leasePath: "/tmp/poracode-test-root/owner.lease",
      ownerRecordPath: "/tmp/poracode-test-root/owner.json",
    },
    assertActive: overrides.assertActive ?? vi.fn<() => void>(),
  };
}

interface StagedBundleOptions {
  target?: BloodFrontendTarget;
  binaryContent?: string;
  frontendVersion?: string;
  manifestOverrides?: Record<string, unknown>;
  artifactOverrides?: Record<string, unknown>;
}

function stageBundle(resourcesDir: string, options: StagedBundleOptions = {}) {
  const target = options.target ?? hostTarget();
  const binaryName = bloodFrontendBinaryName(target === "win32-x64" ? "win32" : "linux");
  const root = join(resourcesDir, "blood-frontend");
  const targetDir = join(root, target);
  mkdirSync(targetDir, { recursive: true });
  const binaryPath = join(targetDir, binaryName);
  const content = options.binaryContent ?? "stub-blood-frontend-binary-content";
  writeFileSync(binaryPath, content, { mode: 0o755 });
  const bytes = Buffer.byteLength(content, "utf8");
  const sha256 = sha256Of(content);
  const manifest = {
    formatVersion: 1,
    frontend: "poracode-blood-frontend",
    frontendVersion: options.frontendVersion ?? "0.4.0",
    protocolVersion: 1,
    targets: [target],
    artifacts: {
      [target]: {
        relativePath: `${target}/${binaryName}`,
        bytes,
        sha256,
        ...options.artifactOverrides,
      },
    },
    ...options.manifestOverrides,
  };
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { root, target, targetDir, binaryPath, manifest };
}

/**
 * Spawns a real Node child running `scriptPath` instead of executing the dummy
 * staged binary file directly, so tests run deterministically on macOS, Linux,
 * and Windows without shell-shebang quirks.
 */
function createNodeStubSpawner(scriptPath: string) {
  const calls: Array<{
    binary: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv | undefined;
  }> = [];
  const children: ChildProcess[] = [];
  const spawner = ((binary: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
    calls.push({ binary, args: [...args], env: options.env });
    const child = spawn(process.execPath, [scriptPath, ...args], {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  }) as unknown as typeof spawn;
  return { spawner, calls, children };
}

function controlOwner() {
  return {
    call: vi.fn<() => Promise<never>>(),
    callDatabase: vi.fn<() => Promise<never>>(),
    callService: vi.fn<() => Promise<never>>(),
  };
}

async function stagedController(prefix: string, script: string) {
  const dir = createTempDir(prefix);
  stageBundle(dir);
  const stubScript = join(dir, "stub.cjs");
  writeFileSync(stubScript, script.replaceAll("$DIR", JSON.stringify(dir)), "utf8");
  const stub = createNodeStubSpawner(stubScript);
  const controller = await resolveDesktopBloodFrontend({
    resourcesDir: dir,
    savedBloodFrontend: true,
    env: {},
    execHello: validHelloReply(),
    spawnProcess: stub.spawner,
  });
  return { dir, controller, calls: stub.calls };
}

const controlLaunch = {
  rootDir: "/tmp/poracode-root",
  channel: "nightly",
  pairingUrl: "http://127.0.0.1:4100/#token=abc",
} as const;

function refused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("error", () => resolve(true));
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function validHelloReply(
  overrides: Partial<{
    frontend: string;
    frontendVersion: string;
    protocolVersion: number;
    platform: string;
    arch: string;
  }> = {},
) {
  return async () => ({
    stdout: JSON.stringify({
      frontend: "poracode-blood-frontend",
      frontendVersion: "0.4.0",
      protocolVersion: 1,
      platform: process.platform,
      arch: process.arch,
      ...overrides,
    }),
  });
}

describe("resolveDesktopBloodFrontend discovery & validation", () => {
  it("reports unavailable without fallback when resources/blood-frontend is absent and saved is false", async () => {
    const resourcesDir = createTempDir("bf-missing-");
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: false,
      env: {},
    });

    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.isActive).toBe(false);
    expect(controller.status()).toEqual({
      frontendAvailable: false,
      requestedFrontend: "electron",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
    });
  });

  it("latches missing fallback when resources/blood-frontend is absent and saved is true", async () => {
    const resourcesDir = createTempDir("bf-missing-saved-");
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
    });

    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status()).toMatchObject({
      frontendAvailable: false,
      requestedFrontend: "blood",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
      frontendFallbackReason: "missing",
    });
    expect(controller.status().frontendFallbackDetail).toMatch(/not present/i);
  });

  it("reports installation synchronously on Electron without reading the full binary or assets", () => {
    const dir = createTempDir("bf-installed-");
    expect(electronFrontendStatus(dir, {}).frontendAvailable).toBe(false);
    const { binaryPath, root } = stageBundle(dir, {
      artifactOverrides: { sha256: "0".repeat(64) },
    });
    writeFileSync(join(root, "assets"), "invalid asset directory");
    expect(electronFrontendStatus(dir, {})).toEqual({
      frontendAvailable: true,
      requestedFrontend: "electron",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
      frontendVersion: "0.4.0",
    });
    expect(
      electronFrontendStatus(dir, { PORACODE_FRONTEND: "electron" }).frontendEnvironmentOverride,
    ).toBe(true);
    expect(electronFrontendStatus(dir, { PORACODE_BLOOD_FRONTEND_BIN: binaryPath })).toStrictEqual({
      frontendAvailable: true,
      requestedFrontend: "electron",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
    });
    expect(
      electronFrontendStatus(dir, { PORACODE_BLOOD_FRONTEND_BIN: join(dir, "missing") })
        .frontendAvailable,
    ).toBe(false);
    rmSync(binaryPath);
    expect(electronFrontendStatus(dir, {}).frontendAvailable).toBe(false);
  });

  it("rejects a corrupt frontend on explicit verification even when saved is false", async () => {
    const resourcesDir = createTempDir("bf-probe-");
    stageBundle(resourcesDir, { artifactOverrides: { sha256: "0".repeat(64) } });
    const execHello = vi.fn<HelloExecFn>(validHelloReply());
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: false,
      env: {},
      execHello,
    });

    expect(execHello).not.toHaveBeenCalled();
    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status()).toEqual({
      frontendAvailable: false,
      requestedFrontend: "electron",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
    });
  });

  it("accepts darwin-universal when native darwin target is absent", async () => {
    const resourcesDir = createTempDir("bf-universal-");
    const root = join(resourcesDir, "blood-frontend");
    const targetDir = join(root, "darwin-universal");
    mkdirSync(targetDir, { recursive: true });
    const binaryPath = join(targetDir, "poracode-blood-frontend");
    const content = "universal-binary";
    writeFileSync(binaryPath, content, { mode: 0o755 });
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        frontend: "poracode-blood-frontend",
        frontendVersion: "0.5.0",
        protocolVersion: 1,
        targets: ["darwin-universal"],
        artifacts: {
          "darwin-universal": {
            relativePath: "darwin-universal/poracode-blood-frontend",
            bytes: Buffer.byteLength(content),
            sha256: sha256Of(content),
          },
        },
      }),
      "utf8",
    );

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      platform: "darwin",
      arch: "arm64",
      env: {},
      execHello: validHelloReply({
        frontendVersion: "0.5.0",
        platform: "darwin",
        arch: "universal",
      }),
    });

    expect(controller.shouldLaunch()).toBe(true);
    expect(controller.status()).toMatchObject({
      frontendAvailable: true,
      requestedFrontend: "blood",
      frontendVersion: "0.5.0",
    });
  });

  it("rejects duplicate targets and paths pointing at another directory before probing", async () => {
    for (const duplicate of [true, false]) {
      const dir = createTempDir("bf-target-");
      const { root, target, binaryPath, manifest } = stageBundle(dir);
      if (duplicate) manifest.targets.push(target);
      else {
        const name = bloodFrontendBinaryName(process.platform);
        mkdirSync(join(root, "assets"));
        writeFileSync(join(root, "assets", name), readFileSync(binaryPath), { mode: 0o755 });
        manifest.artifacts[target]!.relativePath = `assets/${name}`;
      }
      writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
      const execHello = vi.fn<HelloExecFn>(validHelloReply());
      const controller = await resolveDesktopBloodFrontend({
        resourcesDir: dir,
        savedBloodFrontend: true,
        env: {},
        execHello,
      });
      expect(controller.status().frontendFallbackReason).toBe("invalid");
      expect(execHello).not.toHaveBeenCalled();
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not advertise a non-executable frontend even before opt-in",
    async () => {
      const dir = createTempDir("bf-permissions-");
      const { binaryPath } = stageBundle(dir);
      chmodSync(binaryPath, 0o644);
      for (const env of [{}, { PORACODE_BLOOD_FRONTEND_BIN: binaryPath }]) {
        const controller = await resolveDesktopBloodFrontend({
          resourcesDir: dir,
          savedBloodFrontend: false,
          env,
        });
        expect(controller.status().frontendAvailable).toBe(false);
      }
    },
  );

  it("rejects corrupt SHA-256 digest", async () => {
    const resourcesDir = createTempDir("bf-sha-");
    stageBundle(resourcesDir, { artifactOverrides: { sha256: "0".repeat(64) } });
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
    });

    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status().frontendFallbackReason).toBe("invalid");
    expect(controller.status().frontendFallbackDetail).toMatch(/SHA-256/i);
  });

  it("rejects binary size mismatch", async () => {
    const resourcesDir = createTempDir("bf-size-");
    stageBundle(resourcesDir, { artifactOverrides: { bytes: 99999 } });
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
    });

    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status().frontendFallbackReason).toBe("invalid");
    expect(controller.status().frontendFallbackDetail).toMatch(/size/i);
  });

  it.each([
    ["path traversal", "../poracode-blood-frontend"],
    ["absolute path", "/usr/local/bin/poracode-blood-frontend"],
    ["wrong filename", `${hostTarget()}/not-the-frontend`],
  ])("rejects unsafe relativePath (%s)", async (_label, relativePath) => {
    const resourcesDir = createTempDir("bf-path-");
    stageBundle(resourcesDir, { artifactOverrides: { relativePath } });
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
    });

    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status().frontendFallbackReason).toBe("invalid");
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinks inside staged resources/blood-frontend",
    async () => {
      const resourcesDir = createTempDir("bf-symlink-");
      const { binaryPath } = stageBundle(resourcesDir);
      const external = join(resourcesDir, "external-bin");
      const content = readFileSync(binaryPath);
      writeFileSync(external, content);
      rmSync(binaryPath);
      symlinkSync(external, binaryPath);

      const controller = await resolveDesktopBloodFrontend({
        resourcesDir,
        savedBloodFrontend: true,
        env: {},
        execHello: validHelloReply(),
      });

      expect(controller.shouldLaunch()).toBe(false);
      expect(controller.status().frontendFallbackReason).toBe("invalid");
      expect(controller.status().frontendFallbackDetail).toMatch(/symlink/i);
    },
  );

  it("rejects malformed manifest JSON and incompatible manifest target", async () => {
    const badJsonDir = createTempDir("bf-badjson-");
    mkdirSync(join(badJsonDir, "blood-frontend"), { recursive: true });
    writeFileSync(join(badJsonDir, "blood-frontend", "manifest.json"), "{not-json", "utf8");
    const badJson = await resolveDesktopBloodFrontend({
      resourcesDir: badJsonDir,
      savedBloodFrontend: true,
      env: {},
    });
    expect(badJson.status().frontendFallbackReason).toBe("invalid");

    const wrongTargetDir = createTempDir("bf-wrongtarget-");
    stageBundle(wrongTargetDir, { target: "linux-arm64" });
    const wrongTarget = await resolveDesktopBloodFrontend({
      resourcesDir: wrongTargetDir,
      savedBloodFrontend: true,
      platform: "win32",
      arch: "x64",
      env: {},
    });
    expect(wrongTarget.status().frontendFallbackReason).toBe("unavailable");
  });

  it("maps --hello validation failures (wrong arch, bad JSON, timeout, version mismatch)", async () => {
    const resourcesDir = createTempDir("bf-hello-");
    stageBundle(resourcesDir);

    const wrongArch = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      platform: "darwin",
      arch: "arm64",
      env: {},
      execHello: validHelloReply({ platform: "darwin", arch: "x64" }),
    });
    expect(wrongArch.status().frontendFallbackReason).toBe("unavailable");

    const badJson = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
      execHello: async () => ({ stdout: "not json" }),
    });
    expect(badJson.status().frontendFallbackReason).toBe("invalid");

    const versionMismatch = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply({ frontendVersion: "9.9.9" }),
    });
    expect(versionMismatch.status().frontendFallbackReason).toBe("invalid");

    const timeout = await resolveDesktopBloodFrontend({
      resourcesDir,
      savedBloodFrontend: true,
      env: {},
      execHello: async () => {
        const err = Object.assign(new Error("timed out"), { killed: true, signal: "SIGKILL" });
        throw err;
      },
    });
    expect(timeout.status().frontendFallbackReason).toBe("timeout");
  });

  it("honors PORACODE_BLOOD_FRONTEND_BIN and PORACODE_FRONTEND environment overrides", async () => {
    const dir = createTempDir("bf-env-");
    const overrideFile = join(dir, "custom-blood-frontend");
    writeFileSync(overrideFile, "override-bin", { mode: 0o755 });
    const subdir = join(dir, "a-directory");
    mkdirSync(subdir);

    // Valid PORACODE_BLOOD_FRONTEND_BIN + PORACODE_FRONTEND=blood forces launch even if saved=false
    const forcedBlood = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: false,
      env: { PORACODE_BLOOD_FRONTEND_BIN: overrideFile, PORACODE_FRONTEND: "blood" },
      execHello: validHelloReply({ frontendVersion: "1.0.0-dev" }),
    });
    expect(forcedBlood.shouldLaunch()).toBe(true);
    expect(forcedBlood.status()).toMatchObject({
      frontendAvailable: true,
      requestedFrontend: "blood",
      frontendEnvironmentOverride: true,
      frontendVersion: "1.0.0-dev",
    });

    // PORACODE_FRONTEND=electron forces Electron even if saved=true and binary is valid
    const forcedElectron = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: { PORACODE_BLOOD_FRONTEND_BIN: overrideFile, PORACODE_FRONTEND: "electron" },
      execHello: validHelloReply(),
    });
    expect(forcedElectron.shouldLaunch()).toBe(false);
    expect(forcedElectron.status()).toMatchObject({
      frontendAvailable: true,
      requestedFrontend: "electron",
      activeFrontend: "electron",
      frontendEnvironmentOverride: true,
    });
    expect(forcedElectron.status().frontendFallbackReason).toBeUndefined();

    // Missing PORACODE_BLOOD_FRONTEND_BIN -> missing
    const missingBin = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: { PORACODE_BLOOD_FRONTEND_BIN: join(dir, "does-not-exist") },
    });
    expect(missingBin.status().frontendFallbackReason).toBe("missing");

    // Directory PORACODE_BLOOD_FRONTEND_BIN -> invalid
    const dirBin = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: { PORACODE_BLOOD_FRONTEND_BIN: subdir },
    });
    expect(dirBin.status().frontendFallbackReason).toBe("invalid");
  });

  it.skipIf(process.platform === "win32")(
    "scrubs inherited attach and host secrets from --hello and --managed-desktop",
    async () => {
      const dir = createTempDir("bf-delegated-env-");
      const binary = join(dir, "frontend.cjs");
      const log = join(dir, "child-env.jsonl");
      const keys = [
        "PORACODE_ATTACH_URL",
        "PORACODE_HOOK_NONCE",
        "PORACODE_DEVICE_WORKSPACE_AGENT_KEY",
        "poracode_other_nonce",
      ];
      for (const key of keys)
        vi.stubEnv(
          key,
          key === "PORACODE_ATTACH_URL" ? "http://127.0.0.1/#token=test" : "parent-only",
        );
      vi.stubEnv("PORACODE_BLOOD_FRONTEND_BIN", binary);
      vi.stubEnv("PORACODE_FRONTEND", "blood");
      writeFileSync(
        binary,
        `#!/usr/bin/env node
const mode = process.argv[2];
const inherited = ${JSON.stringify(keys)}.filter(key => key in process.env);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({mode, inherited}) + "\\n");
if (mode === "--hello") {
  console.log(${JSON.stringify((await validHelloReply()()).stdout)});
} else if (mode === "--managed-desktop") {
  console.log(JSON.stringify({ type: "ready", protocolVersion: 1 }));
  process.stdin.resume();
}
`,
        { mode: 0o755 },
      );
      const frontend = await resolveDesktopBloodFrontend({
        resourcesDir: dir,
        savedBloodFrontend: false,
      });
      try {
        const result = await frontend.launch({
          ownerLease: createFakeLease(),
          rootDir: dir,
          channel: "stable",
        });
        expect(result.launched).toBe(true);
        expect(
          readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ).toEqual([
          { mode: "--hello", inherited: [] },
          { mode: "--managed-desktop", inherited: [] },
        ]);
      } finally {
        await frontend.dispose();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "runs real --hello child execution and enforces timeout cleanly",
    async () => {
      const dir = createTempDir("bf-real-hello-");
      const okScript = join(dir, "ok-hello.sh");
      const reply = JSON.stringify({
        frontend: "poracode-blood-frontend",
        frontendVersion: "0.9.0",
        protocolVersion: 1,
        platform: process.platform,
        arch: process.arch,
      });
      writeFileSync(okScript, `#!/bin/sh\necho '${reply}'\n`, "utf8");
      chmodSync(okScript, 0o755);

      const ok = await resolveDesktopBloodFrontend({
        resourcesDir: dir,
        savedBloodFrontend: true,
        env: { PORACODE_BLOOD_FRONTEND_BIN: okScript },
      });
      expect(ok.shouldLaunch()).toBe(true);
      expect(ok.status().frontendVersion).toBe("0.9.0");

      const slowScript = join(dir, "slow-hello.sh");
      writeFileSync(slowScript, "#!/bin/sh\nsleep 10\n", "utf8");
      chmodSync(slowScript, 0o755);

      const timedOut = await resolveDesktopBloodFrontend({
        resourcesDir: dir,
        savedBloodFrontend: true,
        helloTimeoutMs: 120,
        env: { PORACODE_BLOOD_FRONTEND_BIN: slowScript },
      });
      expect(timedOut.shouldLaunch()).toBe(false);
      expect(timedOut.status().frontendFallbackReason).toBe("timeout");
    },
  );
});

describe("DesktopBloodFrontend managed launch, handshake, stability window, and fallback", () => {
  it("launches with delegated-client lease args/env, assigns job PID, focuses via stdin, and disposes cleanly", async () => {
    const dir = createTempDir("bf-launch-ok-");
    stageBundle(dir);
    const focusLog = join(dir, "focus.log");
    const stubScript = join(dir, "stub-ok.cjs");
    writeFileSync(
      stubScript,
      `
const fs = require("node:fs");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid }) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  fs.appendFileSync(${JSON.stringify(focusLog)}, chunk);
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 10000);
`,
      "utf8",
    );

    const { spawner, calls } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: { TEST_MARKER: "1" },
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });

    const lease = createFakeLease();
    const assignWindowsJobPid = vi.fn<(pid: number) => Promise<void>>(async () => undefined);
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();
    const onCleanExit = vi.fn<() => void>();

    const result = await controller.launch({
      ownerLease: lease,
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      assignWindowsJobPid,
      onFallback,
      onCleanExit,
    });

    expect(result.launched).toBe(true);
    expect(lease.assertActive).toHaveBeenCalledOnce();
    expect(assignWindowsJobPid).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
    expect(controller.isActive).toBe(true);
    expect(controller.status()).toMatchObject({
      frontendAvailable: true,
      requestedFrontend: "blood",
      activeFrontend: "blood",
      frontendVersion: "0.4.0",
    });
    expect(controller.status().frontendFallbackReason).toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "--managed-desktop",
      "--protocol-version",
      "1",
      "--parent-pid",
      String(process.pid),
      "--root",
      "/tmp/poracode-root",
      "--owner-generation",
      "gen-blood-test-1",
      "--profile-namespace",
      "profile-ns-test",
      "--channel",
      "nightly",
    ]);
    expect(calls[0]!.env).toMatchObject({
      TEST_MARKER: "1",
      PORACODE_BLOOD_FRONTEND_MANAGED: "1",
      PORACODE_BLOOD_FRONTEND_PROTOCOL_VERSION: "1",
      PORACODE_OWNER_GENERATION: "gen-blood-test-1",
      PORACODE_HOST_OWNER_LEASE: "delegated-client",
    });

    expect(controller.focus()).toBe(true);
    await vi.waitFor(() => {
      expect(readFileSync(focusLog, "utf8")).toContain('{"type":"focus"}\n');
    });

    await controller.dispose();
    // Idempotent dispose
    await controller.dispose();

    expect(controller.isActive).toBe(false);
    expect(controller.focus()).toBe(false);
    expect(onFallback).not.toHaveBeenCalled();
    expect(onCleanExit).not.toHaveBeenCalled();
    expect(controller.status().frontendFallbackReason).toBeUndefined();
  });

  it("does not record a fallback when quitting while desktop control opens", async () => {
    const dir = createTempDir("bf-quit-control-");
    stageBundle(dir);
    const { spawner, calls } = createNodeStubSpawner(join(dir, "unused.cjs"));
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const launching = controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      pairingUrl: "http://127.0.0.1:4100/#token=abc",
      control: controlOwner(),
      onFallback,
    });
    await controller.dispose();

    await expect(launching).resolves.toEqual({ launched: false });
    expect(onFallback).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("sees a host exit while desktop control opens without a saved preference", async () => {
    const { controller, calls } = await stagedController("bf-host-exit-", "process.exit(0);\n");
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const launching = controller.launch({
      ...controlLaunch,
      ownerLease: createFakeLease(),
      control: controlOwner(),
      onFallback,
    });
    expect(controller.isLaunching).toBe(true);
    controller.hostExited();

    await expect(launching).resolves.toMatchObject({ launched: false, reason: "handshake" });
    expect(onFallback).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(0);
  });

  it("refuses to spawn when the lease is lost while desktop control opens", async () => {
    const { controller, calls } = await stagedController("bf-lease-control-", "process.exit(0);\n");
    let checks = 0;
    const lease = createFakeLease({
      assertActive: () => {
        checks += 1;
        if (checks > 1) throw new Error("The Poracode owner generation is no longer active.");
      },
    });

    await expect(
      controller.launch({ ...controlLaunch, ownerLease: lease, control: controlOwner() }),
    ).rejects.toThrow(/no longer active/);
    expect(calls).toHaveLength(0);
  });

  it("closes the control endpoint when the frontend is disposed", async () => {
    const { dir, controller } = await stagedController(
      "bf-control-close-",
      `
const fs = require("node:fs");
const path = require("node:path");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  fs.appendFileSync(path.join($DIR, "stdin.log"), chunk);
});
process.stdin.on("end", () => process.exit(0));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid }) + "\\n");
`,
    );

    await expect(
      controller.launch({
        ...controlLaunch,
        ownerLease: createFakeLease(),
        control: controlOwner(),
      }),
    ).resolves.toMatchObject({ launched: true });
    let port = 0;
    await vi.waitFor(() => {
      const line = readFileSync(join(dir, "stdin.log"), "utf8").split("\n")[0]!;
      port = (JSON.parse(line) as { desktopControl: { port: number } }).desktopControl.port;
    });

    await controller.dispose();

    await expect(refused(port)).resolves.toBe(true);
  });

  it("passes --start-hidden and env flag for start-minimized / login launches", async () => {
    const dir = createTempDir("bf-hidden-");
    stageBundle(dir);
    const stubScript = join(dir, "stub-hidden.cjs");
    writeFileSync(
      stubScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 10000);
`,
      "utf8",
    );
    const { spawner, calls } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      showOnReady: false,
    });
    expect(result.launched).toBe(true);
    expect(calls[0]!.args).toContain("--start-hidden");
    expect(calls[0]!.env?.PORACODE_BLOOD_FRONTEND_START_HIDDEN).toBe("1");

    await controller.dispose();
  });

  it("invokes launch-phase fallback (afterReady: false) when a start-hidden launch fails", async () => {
    const dir = createTempDir("bf-hidden-fallback-");
    stageBundle(dir);
    const stubScript = join(dir, "stub-hidden-fail.cjs");
    writeFileSync(stubScript, "process.exit(1);\n", "utf8");
    const { spawner, calls } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      showOnReady: false,
      onFallback,
    });
    expect(result).toMatchObject({ launched: false, reason: "crashed" });
    expect(calls[0]!.args).toContain("--start-hidden");
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback.mock.calls[0]![0]).toMatchObject({ reason: "crashed", afterReady: false });
  });

  it("refuses to launch when the parent host owner lease is inactive", async () => {
    const dir = createTempDir("bf-lease-");
    stageBundle(dir);
    const stubScript = join(dir, "never-run.cjs");
    writeFileSync(stubScript, "process.exit(0);\n", "utf8");
    const { spawner, calls } = createNodeStubSpawner(stubScript);

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const deadLease = createFakeLease({
      assertActive: () => {
        throw new Error("The Poracode owner generation is no longer active.");
      },
    });

    await expect(
      controller.launch({
        ownerLease: deadLease,
        rootDir: "/tmp/poracode-root",
        channel: "stable",
      }),
    ).rejects.toThrow(/no longer active/);
    expect(calls).toHaveLength(0);
  });

  it("kills child and falls back with timeout when handshake stalls", async () => {
    const dir = createTempDir("bf-timeout-");
    stageBundle(dir);
    const stubScript = join(dir, "stall.cjs");
    writeFileSync(stubScript, "setInterval(() => {}, 10000);\n", "utf8");
    const { spawner, children } = createNodeStubSpawner(stubScript);

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      handshakeTimeoutMs: 120,
      disposeGraceMs: 100,
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
    });

    expect(result).toMatchObject({ launched: false, reason: "timeout" });
    expect(controller.isActive).toBe(false);
    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status().frontendFallbackReason).toBe("timeout");
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback.mock.calls[0]![0]).toMatchObject({ reason: "timeout", afterReady: false });
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
  });

  it("kills child and falls back with handshake error on malformed ready line", async () => {
    const dir = createTempDir("bf-bad-handshake-");
    stageBundle(dir);
    const stubScript = join(dir, "bad-ready.cjs");
    writeFileSync(
      stubScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 99 }) + "\\n");
setInterval(() => {}, 10000);
`,
      "utf8",
    );
    const { spawner, children } = createNodeStubSpawner(stubScript);

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      disposeGraceMs: 100,
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
    });

    expect(result).toMatchObject({ launched: false, reason: "handshake" });
    expect(controller.status().frontendFallbackReason).toBe("handshake");
    expect(onFallback).toHaveBeenCalledOnce();
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
  });

  it("records crashed fallback when child exits before ready", async () => {
    const dir = createTempDir("bf-early-crash-");
    stageBundle(dir);
    const stubScript = join(dir, "early-crash.cjs");
    writeFileSync(
      stubScript,
      `process.stderr.write("nonce=private-marker\\n"); process.exit(2);\n`,
      "utf8",
    );
    const { spawner } = createNodeStubSpawner(stubScript);

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
    });

    expect(result).toMatchObject({ launched: false, reason: "crashed" });
    expect(controller.status().frontendFallbackReason).toBe("crashed");
    expect(controller.status().frontendFallbackDetail).toBe("Blood Frontend exited with code 2.");
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback.mock.calls[0]![0]).toMatchObject({ reason: "crashed", afterReady: false });
  });

  it("latches crashed fallback without restart loop when child exits inside stability window", async () => {
    const dir = createTempDir("bf-stability-crash-");
    stageBundle(dir);
    const stubScript = join(dir, "stability-crash.cjs");
    // Even an exit code 0 within the stability window counts as a startup crash.
    writeFileSync(
      stubScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setTimeout(() => process.exit(0), 40);
`,
      "utf8",
    );
    const { spawner, calls } = createNodeStubSpawner(stubScript);
    let clock = 1000;

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      stabilityWindowMs: 5000,
      execHello: validHelloReply(),
      spawnProcess: spawner,
      now: () => clock,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();
    const onCleanExit = vi.fn<() => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
      onCleanExit,
    });
    expect(result.launched).toBe(true);
    clock = 1500;

    await vi.waitFor(() => {
      expect(onFallback).toHaveBeenCalledOnce();
    });
    expect(onFallback.mock.calls[0]![0]).toMatchObject({ reason: "crashed", afterReady: true });
    expect(onCleanExit).not.toHaveBeenCalled();
    expect(controller.isActive).toBe(false);
    expect(controller.status()).toMatchObject({
      activeFrontend: "electron",
      frontendFallbackReason: "crashed",
    });

    // Latched permanently: calling launch() again must NOT spawn another process.
    expect(controller.shouldLaunch()).toBe(false);
    const secondAttempt = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
    });
    expect(secondAttempt.launched).toBe(false);
    expect(calls).toHaveLength(1);
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it("treats clean exit (code 0) after stability window as clean exit without crash fallback", async () => {
    const dir = createTempDir("bf-clean-exit-");
    stageBundle(dir);
    const stubScript = join(dir, "clean-exit.cjs");
    writeFileSync(
      stubScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.on("data", () => process.exit(0));
`,
      "utf8",
    );
    const { spawner } = createNodeStubSpawner(stubScript);
    let clock = 1000;

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      stabilityWindowMs: 5000,
      execHello: validHelloReply(),
      spawnProcess: spawner,
      now: () => clock,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();
    const onCleanExit = vi.fn<() => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
      onCleanExit,
    });
    expect(result.launched).toBe(true);

    // Advance virtual clock beyond the 5s stability window, then trigger exit 0.
    clock = 10_000;
    expect(controller.focus()).toBe(true);

    await vi.waitFor(() => {
      expect(onCleanExit).toHaveBeenCalledOnce();
    });
    expect(onFallback).not.toHaveBeenCalled();
    expect(controller.isActive).toBe(false);
    expect(controller.status().frontendFallbackReason).toBeUndefined();
    expect(controller.status().activeFrontend).toBe("electron");
  });

  it("latches crashed fallback on non-zero exit after stability window", async () => {
    const dir = createTempDir("bf-late-crash-");
    stageBundle(dir);
    const stubScript = join(dir, "late-crash.cjs");
    writeFileSync(
      stubScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.on("data", () => process.exit(139));
`,
      "utf8",
    );
    const { spawner } = createNodeStubSpawner(stubScript);
    let clock = 1000;

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      stabilityWindowMs: 5000,
      execHello: validHelloReply(),
      spawnProcess: spawner,
      now: () => clock,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();
    const onCleanExit = vi.fn<() => void>();

    await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
      onCleanExit,
    });

    clock = 20_000;
    controller.focus();

    await vi.waitFor(() => {
      expect(onFallback).toHaveBeenCalledOnce();
    });
    expect(onCleanExit).not.toHaveBeenCalled();
    expect(controller.status().frontendFallbackReason).toBe("crashed");
    expect(controller.status().frontendFallbackDetail).toContain("139");
  });

  it("escalates to SIGKILL when a child ignores SIGTERM during dispose", async () => {
    const dir = createTempDir("bf-sigkill-");
    stageBundle(dir);
    const stubScript = join(dir, "ignore-sigterm.cjs");
    writeFileSync(
      stubScript,
      `process.on("SIGTERM", () => {});
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setInterval(() => {}, 10000);
`,
      "utf8",
    );
    const { spawner, children } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      disposeGraceMs: 80,
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const launched = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      onFallback,
    });
    expect(launched.launched).toBe(true);

    await controller.dispose();
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
    expect(onFallback).not.toHaveBeenCalled();
    expect(controller.status().frontendFallbackReason).toBeUndefined();
  });

  it("closes stdin first during dispose so active children exit cleanly without SIGTERM", async () => {
    const dir = createTempDir("bf-graceful-eof-");
    stageBundle(dir);
    const signalLog = join(dir, "signals.log");
    const stubScript = join(dir, "eof-exit.cjs");
    writeFileSync(
      stubScript,
      `
const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.appendFileSync(${JSON.stringify(signalLog)}, "SIGTERM\\n");
  process.exit(143);
});
process.stdin.resume();
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(signalLog)}, "STDIN_EOF\\n");
  process.exit(0);
});
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setInterval(() => {}, 10000);
`,
      "utf8",
    );
    const { spawner, children } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      disposeGraceMs: 600,
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });

    const launched = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
    });
    expect(launched.launched).toBe(true);

    await controller.dispose();
    expect(children[0]!.exitCode).toBe(0);
    expect(children[0]!.signalCode).toBeNull();
    expect(readFileSync(signalLog, "utf8").trim()).toBe("STDIN_EOF");
  });

  it("queues pre-launch focus() to suppress --start-hidden and prevents duplicate windows", async () => {
    const dir = createTempDir("bf-prelaunch-focus-");
    stageBundle(dir);
    const stubScript = join(dir, "ready-keepalive.cjs");
    writeFileSync(
      stubScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
setInterval(() => {}, 10000);
`,
      "utf8",
    );
    const { spawner, calls } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {
        PORACODE_BLOOD_FRONTEND_START_HIDDEN: "1",
        PORACODE_SECRET_STORAGE_KEY: "parent-only",
      },
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });

    expect(controller.shouldLaunch()).toBe(true);
    expect(controller.focus()).toBe(true);

    const launched = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      showOnReady: false,
    });
    expect(launched.launched).toBe(true);
    expect(calls[0]!.args).not.toContain("--start-hidden");
    expect(calls[0]!.env?.PORACODE_BLOOD_FRONTEND_START_HIDDEN).toBeUndefined();
    expect(calls[0]!.env?.PORACODE_SECRET_STORAGE_KEY).toBeUndefined();
    await controller.dispose();
  });

  it("flushes focus() queued during launching immediately upon ready and tracks hidden crash visibility", async () => {
    const dir = createTempDir("bf-launching-focus-");
    stageBundle(dir);
    const stdinLog = join(dir, "focus-flush.log");
    const stubScript = join(dir, "delayed-ready.cjs");
    writeFileSync(
      stubScript,
      `
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => fs.appendFileSync(${JSON.stringify(stdinLog)}, line + "\\n"));
process.stdin.on("end", () => process.exit(0));
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
}, 60);
setInterval(() => {}, 10000);
`,
      "utf8",
    );
    const { spawner } = createNodeStubSpawner(stubScript);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });

    const launchPromise = controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      showOnReady: false,
    });
    expect(controller.isLaunching).toBe(true);
    expect(controller.focus()).toBe(true);

    const launched = await launchPromise;
    expect(launched.launched).toBe(true);
    await vi.waitFor(() => {
      const lines = readFileSync(stdinLog, "utf8").trim().split("\n").filter(Boolean);
      expect(lines.map((l) => JSON.parse(l))).toContainEqual({ type: "focus" });
    });
    await controller.dispose();

    // Separate hidden launch that crashes post-ready before ever being shown reports wasVisible: false.
    const crashScript = join(dir, "hidden-crash.cjs");
    writeFileSync(
      crashScript,
      `process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setTimeout(() => process.exit(2), 40);
`,
      "utf8",
    );
    const { spawner: crashSpawner } = createNodeStubSpawner(crashScript);
    const hiddenController = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: crashSpawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();
    await hiddenController.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      showOnReady: false,
      onFallback,
    });
    await vi.waitFor(() => {
      expect(onFallback).toHaveBeenCalledOnce();
    });
    expect(onFallback.mock.calls[0]![0]).toMatchObject({
      reason: "crashed",
      afterReady: true,
      wasVisible: false,
    });
  });

  it("multiplexes same-chunk ready, update actions and bounded settings until host loss", async () => {
    const dir = createTempDir("poracode-bf-settings-");
    stageBundle(dir);
    const input = join(dir, "input.log");
    const stub = join(dir, "client.cjs");
    writeFileSync(
      stub,
      `
const fs=require("node:fs");
const rl=require("node:readline").createInterface({input:process.stdin});
const log=${JSON.stringify(input)};
const json=JSON.stringify;
const action=json({type:"updateAction",action:"check"});
const read=json({type:"privacy-v1",id:12,mutation:null});
const picker=json({type:"picker-v1",id:14,change:null});
rl.on("line",line=>{
 const msg=JSON.parse(line);
 if(msg.type==="bootstrap"){
  process.stdout.write([
   json({type:"ready",protocolVersion:1,pid:process.pid}),
   action.padEnd(1025),action,
   read.replace("12","11").padEnd(16385), read.padEnd(16384),
   json({type:"picker-v1",id:13,change:null})
  ].join("\\n")+"\\n");
  return;
 }
 fs.appendFileSync(log,line+"\\n");
 if(msg.type==="picker-v1"&&msg.id===0)process.stdout.write(picker.padEnd(2048)+"\\n");
});
rl.on("close",()=>process.exit(0));
`,
    );
    const { spawner, calls, children } = createNodeStubSpawner(stub);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const snapshot = { authorityId: "owner", revisions: {}, settings: { favoriteModels: [] } };
    const first = Promise.withResolvers<typeof snapshot>();
    const late = Promise.withResolvers<typeof snapshot>();
    const read = vi
      .fn<() => Promise<typeof snapshot>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockReturnValue(late.promise);
    const actions: string[] = [];
    const replies = () =>
      readFileSync(input, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; id: number; ok: boolean });
    try {
      const started = await controller.launch({
        ownerLease: createFakeLease(),
        rootDir: dir,
        channel: "stable",
        pairingUrl: "http://127.0.0.1:43210/#token=mock",
        onUpdateAction: (action) => actions.push(action),
        privacy: {
          read,
          mutate: async () => {
            throw new Error("unexpected write");
          },
        },
      });
      expect(started.launched).toBe(true);
      expect(calls[0]?.env?.PORACODE_BLOOD_PRIVACY_V1).toBe("1");
      await vi.waitFor(() => expect(replies().map((r) => r.id)).toEqual([13, 12]));
      expect(replies()[0]).toEqual({ type: "picker-v1", id: 13, ok: false });
      expect(replies()[1]).toMatchObject({ type: "privacy-v1", id: 12, ok: true });
      first.resolve(snapshot);
      await vi.waitFor(() => expect(replies().map((r) => r.id)).toEqual([13, 12, 0, 14]));
      expect(actions).toEqual(["check"]);
      const pipe = children[0]!.stdout!;
      pipe.emit("data", '{"type":"privacy-v1","id":15,"mutation":null}\n');
      expect(read).toHaveBeenCalledTimes(4);
      controller.hostExited();
      pipe.emit(
        "data",
        '{"type":"privacy-v1","id":16,"mutation":null}\n{"type":"updateAction","action":"download"}\n',
      );
      late.resolve(snapshot);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(read).toHaveBeenCalledTimes(4);
      expect(actions).toEqual(["check"]);
      expect(replies().map((r) => r.id)).toEqual([13, 12, 0, 14]);
    } finally {
      first.resolve(snapshot);
      late.resolve(snapshot);
      await controller.dispose();
    }
  });

  it.each([false, true])(
    "delivers private bootstrap and ignores invalid optional status (invalid=%s)",
    async (invalid) => {
      const dir = createTempDir("bf-bootstrap-");
      stageBundle(dir);
      const stdinLog = join(dir, "stdin.log");
      const stubScript = join(dir, "stub-bootstrap.cjs");
      writeFileSync(
        stubScript,
        `
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let readySent = false;
rl.on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(stdinLog)}, line + "\\n");
  if (!readySent) {
    const msg = JSON.parse(line);
    if (msg.type === "bootstrap" && msg.protocolVersion === 1 && msg.pairingUrl) {
      readySent = true;
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid }) + "\\n");
      console.log("invalid");
      console.log("x".repeat(4096)+JSON.stringify({type:"updateAction",action:"install"}));
      console.log(JSON.stringify({type:"updateAction",action:"install",extra:true}));
      for(const action of ["check","download","install"]) console.log(JSON.stringify({type:"updateAction",action}));
    }
  }
});
rl.on("close",()=>process.exit(0));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 10000);
`,
        "utf8",
      );

      const pairingUrl = "http://127.0.0.1:43210/#token=private-single-use-secret";
      const { spawner, calls } = createNodeStubSpawner(stubScript);
      const controller = await resolveDesktopBloodFrontend({
        resourcesDir: dir,
        savedBloodFrontend: true,
        env: {},
        execHello: validHelloReply(),
        spawnProcess: spawner,
      });

      const actions: string[] = [];
      const status = invalid
        ? ({
            type: "downloading",
            percent: 20,
            bytesPerSecond: Infinity,
            total: -1,
            transferred: 1.3,
          } as const)
        : ({ type: "checking" } as const);
      const result = await controller.launch({
        appVersion: "2.0.0",
        getUpdateStatus: () => status,
        onUpdateAction: (action) => actions.push(action),
        ownerLease: createFakeLease(),
        rootDir: "/tmp/poracode-root",
        channel: "nightly",
        pairingUrl,
      });

      expect(result.launched).toBe(true);
      expect(controller.isActive).toBe(true);

      expect(calls[0]?.env?.PORACODE_BLOOD_PRIVACY_V1).toBe("0");
      // pairingUrl must NEVER leak into argv or environment variables.
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args.join(" ")).not.toContain("private-single-use-secret");
      expect(calls[0]!.args.join(" ")).not.toContain("127.0.0.1:43210");
      expect(JSON.stringify(calls[0]!.env ?? {})).not.toContain("private-single-use-secret");
      expect(JSON.stringify(calls[0]!.env ?? {})).not.toContain("127.0.0.1:43210");

      // stdin stays open after bootstrap so subsequent focus commands arrive cleanly.
      const progress = {
        type: "downloading",
        percent: 50,
        bytesPerSecond: 10,
        transferred: 50,
        total: 100,
      } as const;
      controller.sendUpdateStatus(progress);
      expect(controller.focus()).toBe(true);
      await vi.waitFor(() => {
        expect(actions).toEqual(["check", "download", "install"]);
        const lines = readFileSync(stdinLog, "utf8").trim().split("\n");
        expect(lines).toEqual([
          JSON.stringify({
            type: "bootstrap",
            protocolVersion: 1,
            appVersion: "2.0.0",
            channel: "nightly",
            ...(invalid ? {} : { updateStatus: status }),
            experimentalRuntime: {
              frontendAvailable: true,
              activeFrontend: "blood",
              requestedFrontend: "blood",
              frontendEnvironmentOverride: false,
              frontendVersion: "0.4.0",
            },
            pairingUrl,
          }),
          JSON.stringify({ type: "updateStatus", status: progress }),
          JSON.stringify({ type: "focus" }),
        ]);
      });

      await controller.dispose();
    },
  );

  it.each([
    "https://example.com/#token=x",
    "http://127.0.0.1:3100/#token=",
    "http://localhost/#token=" + "a".repeat(16384),
  ])("rejects invalid or oversized bootstrap before spawn (case %#)", async (pairingUrl) => {
    const dir = createTempDir("bf-bootstrap-validation-");
    stageBundle(dir);
    const spawnProcess = vi.fn<() => never>(() => {
      throw new Error("unexpected spawn");
    });
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess,
    });
    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: dir,
      channel: "stable",
      pairingUrl,
    });
    expect(result).toMatchObject({ launched: false, reason: "handshake" });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("refuses a ready acknowledgement from a different PID", async () => {
    const dir = createTempDir("bf-wrong-pid-");
    stageBundle(dir);
    const script = join(dir, "foreign.cjs");
    writeFileSync(
      script,
      'console.log(JSON.stringify({type:"ready",protocolVersion:1,pid:process.ppid}));process.stdin.resume()',
    );
    const { spawner } = createNodeStubSpawner(script);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    try {
      await expect(
        controller.launch({ ownerLease: createFakeLease(), rootDir: dir, channel: "stable" }),
      ).resolves.toMatchObject({ launched: false, reason: "handshake" });
    } finally {
      await controller.dispose();
    }
  });

  it("keeps bootstrap credentials out of crash details", async () => {
    const dir = createTempDir("bf-redact-");
    stageBundle(dir);
    const script = join(dir, "refuse.cjs");
    writeFileSync(
      script,
      'process.stdin.once("data", data => process.stderr.write(data, () => process.exit(1)))',
    );
    const { spawner } = createNodeStubSpawner(script);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: dir,
      channel: "stable",
      pairingUrl: "http://127.0.0.1:3210/#token=do-not-log",
    });
    expect(result.launched).toBe(false);
    expect(JSON.stringify([result, controller.status()])).not.toContain("do-not-log");
  });

  it("retires the child and focuses the fallback when the focus pipe breaks", async () => {
    const dir = createTempDir("bf-control-");
    stageBundle(dir);
    const script = join(dir, "ready.cjs");
    writeFileSync(
      script,
      'console.log(JSON.stringify({type:"ready",protocolVersion:1}));setInterval(()=>{},10000)',
    );
    const { spawner, children } = createNodeStubSpawner(script);
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
      disposeGraceMs: 100,
    });
    try {
      await controller.launch({
        ownerLease: createFakeLease(),
        rootDir: dir,
        channel: "stable",
        showOnReady: false,
        onFallback,
      });
      const child = children[0]!;
      child.stdin!.destroy();
      expect(controller.focus()).toBe(true);
      await vi.waitFor(() =>
        expect(onFallback).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ afterReady: true, wasVisible: true }),
        ),
      );
      expect(child.signalCode ?? child.exitCode).not.toBeNull();
      expect(controller.isActive).toBe(false);
    } finally {
      await controller.dispose();
    }
  });

  it("latches handshake fallback without spawning when pairingUrl is empty", async () => {
    const dir = createTempDir("bf-empty-pairing-");
    stageBundle(dir);
    const stubScript = join(dir, "never-spawned.cjs");
    writeFileSync(stubScript, "process.exit(0);\n", "utf8");
    const { spawner, calls } = createNodeStubSpawner(stubScript);

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
      spawnProcess: spawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      pairingUrl: "",
      onFallback,
    });

    expect(result).toMatchObject({ launched: false, reason: "handshake" });
    expect(calls).toHaveLength(0);
    expect(controller.shouldLaunch()).toBe(false);
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback.mock.calls[0]![0]).toMatchObject({ reason: "handshake", afterReady: false });
  });

  it("handles stdin write failure safely during bootstrap without unhandled exceptions", async () => {
    const dir = createTempDir("bf-stdin-fail-");
    stageBundle(dir);
    const stubScript = join(dir, "stall-stdin-fail.cjs");
    writeFileSync(stubScript, "setInterval(() => {}, 10000);\n", "utf8");
    const { spawner } = createNodeStubSpawner(stubScript);
    const failingStdinSpawner = ((
      binary: string,
      args: readonly string[] = [],
      opts: SpawnOptions = {},
    ) => {
      const child = spawner(binary, args, opts);
      vi.spyOn(child.stdin!, "write").mockImplementation(() => {
        throw new Error("EPIPE simulated");
      });
      return child;
    }) as unknown as typeof spawn;

    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      disposeGraceMs: 100,
      execHello: validHelloReply(),
      spawnProcess: failingStdinSpawner,
    });
    const onFallback = vi.fn<(event: BloodFrontendFallbackEvent) => void>();

    const result = await controller.launch({
      ownerLease: createFakeLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      pairingUrl: "http://127.0.0.1:43210/#token=abc",
      onFallback,
    });

    expect(result).toMatchObject({ launched: false, reason: "handshake" });
    expect(controller.status().frontendFallbackReason).toBe("handshake");
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it("recordFallback permanently latches fallback and clears shouldLaunch", async () => {
    const dir = createTempDir("bf-record-fallback-");
    stageBundle(dir);
    const controller = await resolveDesktopBloodFrontend({
      resourcesDir: dir,
      savedBloodFrontend: true,
      env: {},
      execHello: validHelloReply(),
    });
    expect(controller.shouldLaunch()).toBe(true);

    controller.recordFallback("handshake", "Managed loopback bootstrap unavailable.");

    expect(controller.shouldLaunch()).toBe(false);
    expect(controller.status()).toMatchObject({
      activeFrontend: "electron",
      frontendFallbackReason: "handshake",
      frontendFallbackDetail: "Managed loopback bootstrap unavailable.",
    });
  });
});

describe("mergeBloodFrontendRuntime", () => {
  it("merges desktop frontend status onto hostd experimentalRuntime without clobbering backend fields", () => {
    const merged = mergeBloodFrontendRuntime(
      {
        requestedBackend: "blood",
        activeBackend: "blood",
        available: true,
        environmentOverride: false,
        experimentalBuild: true,
        frontendAvailable: false,
        helpers: [
          {
            helper: "poracode-execd",
            helperVersion: "1.0.0",
            protocolVersion: 1,
            arch: "arm64",
            platform: "darwin",
          },
        ],
      },
      {
        frontendAvailable: true,
        requestedFrontend: "blood",
        activeFrontend: "electron",
        frontendEnvironmentOverride: false,
        frontendFallbackReason: "handshake",
        frontendFallbackDetail: "Timed out",
        frontendVersion: "0.4.0",
      },
    );

    expect(merged).toEqual({
      requestedBackend: "blood",
      activeBackend: "blood",
      available: true,
      environmentOverride: false,
      experimentalBuild: true,
      frontendAvailable: true,
      requestedFrontend: "blood",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
      frontendFallbackReason: "handshake",
      frontendFallbackDetail: "Timed out",
      frontendVersion: "0.4.0",
      helpers: [
        {
          helper: "poracode-execd",
          helperVersion: "1.0.0",
          protocolVersion: 1,
          arch: "arm64",
          platform: "darwin",
        },
      ],
    });
  });

  it("keeps undefined when hostd omitted experimentalRuntime and Blood Frontend is inactive/absent", () => {
    const controller = new DesktopBloodFrontend({
      requestedFrontend: "electron",
      frontendEnvironmentOverride: false,
      frontendAvailable: false,
      env: {},
      handshakeTimeoutMs: 1000,
      stabilityWindowMs: 1000,
      disposeGraceMs: 100,
      spawnProcess: spawn,
      now: Date.now,
    });
    expect(mergeBloodFrontendRuntime(undefined, controller.status())).toBeUndefined();
  });

  it("synthesizes a base experimentalRuntime when hostd omitted it but Blood Frontend has active/fallback status", () => {
    const merged = mergeBloodFrontendRuntime(undefined, {
      frontendAvailable: true,
      requestedFrontend: "blood",
      activeFrontend: "blood",
      frontendEnvironmentOverride: false,
      frontendVersion: "0.4.0",
    });
    expect(merged).toMatchObject({
      requestedBackend: "rust",
      activeBackend: "rust",
      available: false,
      environmentOverride: false,
      helpers: [],
      frontendAvailable: true,
      requestedFrontend: "blood",
      activeFrontend: "blood",
      frontendVersion: "0.4.0",
    });
  });
});
