import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_CONTROL_DISCOVERY_VERSION,
  hostServiceCapabilities,
} from "@/shared/hostControlProtocol";
import * as control from "@/shared/hostOwnership/hostControlClient";
import * as pairing from "./pairingControl";
import { LATEST_SCHEMA_VERSION } from "@/shared/host/db/databaseRegistry";
import { resolveHostRootPaths, type HostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import {
  collectServerDoctorReport,
  probeLeaseKernelLock,
  redactDiagnosticLine,
  tailTextFile,
} from "./serverDoctor";
import { serverUpgradeJournalPath, writeServerUpgradeJournal } from "./serverUpgradeJournal";

const DEAD_PID = 999_999_999;
const fixtures: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const path of fixtures) rmSync(path, { recursive: true, force: true });
});

interface ProfileFixture {
  readonly root: string;
  readonly namespace: string;
  readonly paths: HostRootPaths;
  readonly prefixLibDir: string;
  readonly secretKeyValue: string;
}

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o600);
}

function buildProfileFixture(options: { withRoot?: boolean } = {}): ProfileFixture {
  const root = mkdtempSync(join(tmpdir(), "poracode-doctor-"));
  fixtures.push(root);
  const namespace = join(root, "profile");
  mkdirSync(namespace, { recursive: true, mode: 0o700 });
  const paths = resolveHostRootPaths(namespace);
  const prefixLibDir = join(root, "install", "lib");
  mkdirSync(prefixLibDir, { recursive: true });
  mkdirSync(join(root, "install", "resources", "wsl-helpers"), { recursive: true });
  writeFileSync(
    join(root, "install", "package.json"),
    `${JSON.stringify({ version: "1.8.1" })}\n`,
    "utf8",
  );

  if (options.withRoot === false) {
    return { root, namespace, paths, prefixLibDir, secretKeyValue: "A".repeat(43) + "=" };
  }
  mkdirSync(paths.dataRoot, { recursive: true, mode: 0o700 });
  const generation = randomUUID();
  const secretKeyValue = Buffer.alloc(32, 9).toString("base64");
  const fingerprint = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");

  writePrivate(
    join(paths.dataRoot, "host-root.json"),
    `${JSON.stringify(
      {
        layoutVersion: 1,
        profileNamespace: paths.profileNamespace,
        dataRoot: paths.dataRoot,
        createdAt: "2026-09-16T00:00:00.000Z",
        source: { kind: "empty", activation: "ready" },
      },
      null,
      2,
    )}\n`,
  );
  writePrivate(
    join(paths.dataRoot, "host-credentials.json"),
    `${JSON.stringify(
      {
        formatVersion: 1,
        profileNamespace: paths.profileNamespace,
        dataRoot: paths.dataRoot,
        mode: "headless-file",
        keyFingerprint: fingerprint,
      },
      null,
      2,
    )}\n`,
  );
  writePrivate(join(paths.dataRoot, "secret-key.headless"), `${secretKeyValue}\n`);
  const database = new Database(join(paths.dataRoot, "state.sqlite"));
  database.exec("CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT)");
  database.close();
  writePrivate(
    paths.ownerRecordPath,
    `${JSON.stringify({
      formatVersion: 1,
      profileNamespace: paths.profileNamespace,
      dataRoot: paths.dataRoot,
      generation,
      pid: DEAD_PID,
      kind: "headless",
      phase: "stopped",
      startedAt: "2026-09-16T00:00:00.000Z",
    })}\n`,
  );
  const lease = new Database(paths.leasePath);
  lease.exec("CREATE TABLE IF NOT EXISTS owner_epoch (generation TEXT NOT NULL)");
  lease.close();

  writePrivate(
    join(paths.dataRoot, "host-control.json"),
    `${JSON.stringify({
      formatVersion: HOST_CONTROL_DISCOVERY_VERSION,
      profileNamespace: paths.profileNamespace,
      dataRoot: paths.dataRoot,
      ownerGeneration: generation,
      transport: { kind: "http-loopback", port: 49199 },
      token: `${"A".repeat(42)}A`,
    })}\n`,
  );
  return { root, namespace, paths, prefixLibDir, secretKeyValue };
}

describe("collectServerDoctorReport", () => {
  it("describes desktop credential and lifecycle custody without probing server status", async () => {
    const fixture = buildProfileFixture();
    rmSync(join(fixture.paths.dataRoot, "host-credentials.json"));
    const generation = randomUUID();
    vi.spyOn(pairing, "requestHostStatusFromRunningServer").mockResolvedValue({
      requestId: randomUUID(),
      ownerGeneration: generation,
      description: {
        profileNamespace: fixture.paths.profileNamespace,
        dataRoot: fixture.paths.dataRoot,
        mode: "desktop",
        state: "ready",
        endpoint: null,
        operations: ["describe", "issue-pairing"],
        capabilities: hostServiceCapabilities(),
        remoteProtocolVersion: 14,
      },
    });
    const probe = vi.spyOn(control, "callHostControl").mockRejectedValue(new Error("unsupported"));
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      libDir: fixture.prefixLibDir,
      controlTimeoutMs: 300,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(report.credentials.mode).toBeNull();
    expect(report.remoteAccess.liveStatus).toMatchObject({
      reachable: true,
      mode: "desktop",
      ownerGeneration: generation,
      statusSupported: false,
      build: null,
    });
    const credentials = report.checks.find((check) => check.name === "credentials");
    expect(credentials).toMatchObject({ status: "ok" });
    expect(credentials?.detail).toContain("desktop owner");
    expect(credentials?.detail).toContain("not inspected");
    expect(credentials?.detail).not.toContain("not initialized");
    const upgrade = report.checks.find((check) => check.name === "upgrade-identity");
    expect(upgrade).toMatchObject({ status: "ok" });
    expect(upgrade?.detail).toContain("desktop app");
    expect(upgrade?.detail).toContain("do not apply");
    expect(upgrade?.detail).not.toMatch(/predates|drained/);
  });

  it("pins the headless identity probe and does not mistake failed verification for an old owner", async () => {
    const fixture = buildProfileFixture();
    rmSync(join(fixture.paths.dataRoot, "host-credentials.json"));
    const generation = randomUUID();
    vi.spyOn(pairing, "requestHostStatusFromRunningServer").mockResolvedValue({
      requestId: randomUUID(),
      ownerGeneration: generation,
      description: {
        profileNamespace: fixture.paths.profileNamespace,
        dataRoot: fixture.paths.dataRoot,
        mode: "headless",
        state: "ready",
        endpoint: null,
        operations: ["describe", "issue-pairing"],
        capabilities: hostServiceCapabilities(),
        remoteProtocolVersion: 14,
      },
    });
    const probe = vi
      .spyOn(control, "callHostControl")
      .mockRejectedValue(new Error("Host owner changed"));
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      libDir: fixture.prefixLibDir,
      controlTimeoutMs: 300,
    });
    expect(probe).toHaveBeenCalledExactlyOnceWith(fixture.paths, "status", {
      timeoutMs: 300,
      expectedGeneration: generation,
    });
    const credentials = report.checks.find((check) => check.name === "credentials");
    expect(credentials).toMatchObject({ status: "warn" });
    expect(credentials?.detail).toContain("not initialized");
    const upgrade = report.checks.find((check) => check.name === "upgrade-identity");
    expect(upgrade).toMatchObject({ status: "warn" });
    expect(upgrade?.detail).toContain("not verified");
    expect(upgrade?.detail).not.toMatch(/predates|drained/);
  });

  it.each(["headless", "desktop"] as const)(
    "accepts detailed identity only when status keeps the described headless mode (%s)",
    async (statusMode) => {
      const fixture = buildProfileFixture();
      const generation = randomUUID();
      const description = {
        profileNamespace: fixture.paths.profileNamespace,
        dataRoot: fixture.paths.dataRoot,
        mode: "headless" as const,
        state: "ready" as const,
        endpoint: null,
        operations: ["describe" as const, "issue-pairing" as const],
        capabilities: hostServiceCapabilities(),
        remoteProtocolVersion: 14,
      };
      vi.spyOn(pairing, "requestHostStatusFromRunningServer").mockResolvedValue({
        requestId: randomUUID(),
        ownerGeneration: generation,
        description,
      });
      const build = {
        version: "2.0.0",
        sourceRevision: null,
        entrypointSha256: "c".repeat(64),
        root: fixture.root,
        layoutKind: "prefix" as const,
      };
      vi.spyOn(control, "callHostControl").mockResolvedValue({
        requestId: randomUUID(),
        ownerGeneration: generation,
        result: {
          profileNamespace: fixture.paths.profileNamespace,
          dataRoot: fixture.paths.dataRoot,
          mode: statusMode,
          state: "ready",
          admission: "held",
          endpoint: null,
          build,
        },
      });
      const report = await collectServerDoctorReport({
        profileNamespace: fixture.namespace,
        libDir: fixture.prefixLibDir,
        controlTimeoutMs: 300,
      });
      expect(report.remoteAccess.liveStatus).toMatchObject({
        reachable: true,
        mode: "headless",
        statusSupported: statusMode === "headless",
        build: statusMode === "headless" ? build : null,
      });
      const upgrade = report.checks.find((check) => check.name === "upgrade-identity");
      expect(upgrade?.status).toBe("warn");
      expect(upgrade?.detail).toContain(
        statusMode === "headless" ? "admission held" : "not verified",
      );
    },
  );

  it("reports profile, lease, credentials and discovery without secrets", async () => {
    const fixture = buildProfileFixture();
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: fixture.prefixLibDir,
      now: new Date("2026-09-16T12:00:00.000Z"),
    });

    expect(report.formatVersion).toBe(1);
    expect(report.profile).toMatchObject({
      namespaceInput: fixture.namespace,
      profileNamespace: fixture.paths.profileNamespace,
      dataRoot: fixture.paths.dataRoot,
      leasePath: fixture.paths.leasePath,
      dataRootPresent: true,
      stateDatabasePresent: true,
    });
    expect(report.rootManifest).toEqual({
      source: "empty",
      activation: "ready",
      createdAt: "2026-09-16T00:00:00.000Z",
    });
    expect(report.lease.ownerRecord).toMatchObject({
      kind: "headless",
      phase: "stopped",
      pid: DEAD_PID,
      pidAlive: false,
    });
    expect(report.lease.kernelLock.state).toBe("free");
    expect(report.credentials).toMatchObject({
      mode: "headless-file",
      keyFile: "secret-key.headless",
      fingerprintPrefix: expect.stringMatching(/^[a-f0-9]{8}$/u),
      environmentKeyConfigured: false,
      error: null,
    });
    expect(report.remoteAccess.discovery).toEqual({
      port: 49199,
      ownerGeneration: report.lease.ownerRecord!.generation,
    });
    expect(report.remoteAccess.liveStatus.reachable).toBe(false);
    expect(report.versions.layout).toMatchObject({ kind: "prefix" });
    expect(report.versions.remoteProtocolVersion).toBeGreaterThan(0);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(fixture.secretKeyValue);
    const statuses = Object.fromEntries(report.checks.map((check) => [check.name, check.status]));
    expect(statuses["install-layout"]).toBe("ok");
    expect(statuses["ssh-capability"]).toBe("warn");
    expect(statuses["computer-use-capability"]).toBe("warn");
    expect(report.hostServices.ssh.enabled).toBe(false);
    expect(report.hostServices.computerUse.enabled).toBe(false);
    expect(statuses["owned-root"]).toBe("ok");
    expect(statuses["owner-lease"]).toBe("warn");
    expect(statuses["credentials"]).toBe("ok");
    expect(statuses["remote-access"]).toBe("warn");
    expect(statuses["recent-errors"]).toBe("warn");
  });

  it("reports the D4 migration rollback policy and never invents a dev version", async () => {
    const fixture = buildProfileFixture();
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: fixture.prefixLibDir,
      env: { PORACODE_APP_VERSION: "dev" },
    });
    expect(report.migrations.latestSchemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(report.migrations.forwardOnly.map((entry) => entry.version)).toContain(47);
    expect(report.migrations.rollbackCompatibleThrough).toBe(46);
    expect(report.versions.versionSource).toBe("artifact");
    expect(report.versions.appVersion).not.toBe("dev");
    const statuses = Object.fromEntries(report.checks.map((check) => [check.name, check.status]));
    expect(statuses["migration-policy"]).toBe("warn");
    expect(report.checks.find((check) => check.name === "migration-policy")?.detail).toContain(
      "forward-only",
    );
  });

  it("reports the interrupted upgrade journal with actionable guidance (F4)", async () => {
    const fixture = buildProfileFixture();
    // A prefix-shaped release under <prefix>/releases so the doctor can derive
    // the upgrade prefix from the running bundle directory.
    const prefix = join(fixture.root, "install");
    const releaseDir = join(prefix, "releases", "release-x");
    const releaseLibDir = join(releaseDir, "lib");
    mkdirSync(releaseLibDir, { recursive: true });
    mkdirSync(join(releaseDir, "resources", "wsl-helpers"), { recursive: true });
    writeFileSync(join(releaseDir, "package.json"), `${JSON.stringify({ version: "1.1.0" })}\n`);
    writeServerUpgradeJournal(prefix, {
      prefix,
      releaseId: "release-x",
      releaseDir,
      previousTarget: null,
      phase: "swapped",
      detail: null,
      backupPath: join(prefix, "backups", "pre-migration"),
      expectedVersion: "1.1.0",
      expectedEntrypointSha256: "a".repeat(64),
      forwardOnlyMigration: true,
    });
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: releaseLibDir,
    });
    expect(report.upgradeJournal).toMatchObject({
      state: "ok",
      phase: "swapped",
      releaseId: "release-x",
      expectedVersion: "1.1.0",
      forwardOnlyMigration: true,
      terminal: false,
    });
    const check = report.checks.find((entry) => entry.name === "upgrade-journal");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("--resume --confirm");
    expect(check?.detail).toContain("--abandon-journal --confirm");

    // A present-but-corrupt journal is an error: releases under the prefix
    // hold admission until it is resolved.
    writeFileSync(serverUpgradeJournalPath(prefix), "{not json\n");
    const corrupt = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: releaseLibDir,
    });
    expect(corrupt.upgradeJournal).toMatchObject({ state: "invalid" });
    expect(corrupt.checks.find((entry) => entry.name === "upgrade-journal")?.status).toBe("error");
  });

  it("names the effective bind exposure and warns or refuses on plaintext lan", async () => {
    const fixture = buildProfileFixture();
    const base = {
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: fixture.prefixLibDir,
    };

    // Default: loopback exposure, reported as ok.
    const loopback = await collectServerDoctorReport({ ...base, env: {} });
    expect(loopback.remoteAccess.bind).toEqual({
      mode: "loopback",
      effectiveHost: "127.0.0.1",
      source: "default",
      plaintextLanAcknowledged: false,
      refusal: null,
    });
    expect(
      Object.fromEntries(loopback.checks.map((c) => [c.name, c.status]))["bind-exposure"],
    ).toBe("ok");

    // lan mode without the acknowledgement: the doctor (a reporter, never an
    // enforcer) reports the refusal as an error check.
    const refused = await collectServerDoctorReport({
      ...base,
      env: { PORACODE_REMOTE_BIND_MODE: "lan" },
    });
    expect(refused.remoteAccess.bind).toMatchObject({
      mode: "lan",
      effectiveHost: "0.0.0.0",
      plaintextLanAcknowledged: false,
    });
    expect(refused.remoteAccess.bind.refusal).toContain("PORACODE_ALLOW_PLAINTEXT_LAN=1");
    expect(
      Object.fromEntries(refused.checks.map((c) => [c.name, c.detail] as const))["bind-exposure"],
    ).toContain("PORACODE_ALLOW_PLAINTEXT_LAN=1");
    expect(Object.fromEntries(refused.checks.map((c) => [c.name, c.status]))["bind-exposure"]).toBe(
      "error",
    );

    // Acknowledged lan: still plaintext, so the exposure check stays a warning.
    const acknowledged = await collectServerDoctorReport({
      ...base,
      env: { PORACODE_REMOTE_BIND_MODE: "lan", PORACODE_ALLOW_PLAINTEXT_LAN: "1" },
    });
    expect(acknowledged.remoteAccess.bind).toMatchObject({
      mode: "lan",
      plaintextLanAcknowledged: true,
      refusal: null,
    });
    expect(
      Object.fromEntries(acknowledged.checks.map((c) => [c.name, c.status]))["bind-exposure"],
    ).toBe("warn");

    // An explicit tailnet address classifies as tailnet exposure.
    const tailnet = await collectServerDoctorReport({
      ...base,
      env: { PORACODE_REMOTE_ACCESS_HOST: "100.84.12.7" },
    });
    expect(tailnet.remoteAccess.bind).toMatchObject({
      mode: "tailnet",
      effectiveHost: "100.84.12.7",
      source: "explicit-host",
      refusal: null,
    });

    const explicitLan = await collectServerDoctorReport({
      ...base,
      env: { PORACODE_REMOTE_ACCESS_HOST: "192.168.1.5" },
    });
    expect(explicitLan.remoteAccess.bind).toMatchObject({
      mode: "lan",
      effectiveHost: "192.168.1.5",
      source: "explicit-host",
    });
    expect(explicitLan.remoteAccess.bind.refusal).toContain("PORACODE_ALLOW_PLAINTEXT_LAN=1");
    expect(
      Object.fromEntries(explicitLan.checks.map((c) => [c.name, c.status]))["bind-exposure"],
    ).toBe("error");
  });

  it("includes a redacted log tail when a log file is passed", async () => {
    const fixture = buildProfileFixture();
    const logPath = join(fixture.root, "server.log");
    const token = Buffer.alloc(32, 3).toString("base64");
    writeFileSync(
      logPath,
      `[poracode-server] started\n[poracode-server] key ${token} rejected\n`,
      "utf8",
    );
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      logFile: logPath,
      libDir: fixture.prefixLibDir,
    });
    expect(report.recentErrors.source).toBe(logPath);
    expect(report.recentErrors.lines[0]).toBe("[poracode-server] started");
    expect(report.recentErrors.lines[1]).not.toContain(token);
    expect(report.recentErrors.lines[1]).toContain("[redacted]");
  });

  it("classifies a never-started profile without failing", async () => {
    const fixture = buildProfileFixture({ withRoot: false });
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: fixture.prefixLibDir,
    });
    expect(report.profile.dataRootPresent).toBe(false);
    expect(report.lease.ownerRecord).toBeNull();
    expect(report.lease.kernelLock.state).toBe("free");
    expect(report.credentials.mode).toBeNull();
    expect(report.rootManifest).toBeNull();
    const statuses = Object.fromEntries(report.checks.map((check) => [check.name, check.status]));
    expect(statuses["owned-root"]).toBe("warn");
    expect(statuses["owner-lease"]).toBe("ok");
    expect(statuses["credentials"]).toBe("warn");
  });

  it("reports an unsupported install layout as an error check", async () => {
    const fixture = buildProfileFixture();
    const report = await collectServerDoctorReport({
      profileNamespace: fixture.namespace,
      controlTimeoutMs: 300,
      libDir: fixture.root,
    });
    const layoutCheck = report.checks.find((check) => check.name === "install-layout");
    expect(layoutCheck?.status).toBe("error");
    expect(report.versions.layout).toMatchObject({
      error: expect.stringContaining("Supported layouts"),
    });
  });
});

describe("probeLeaseKernelLock", () => {
  it("refuses to open the leased inode from the holding process", () => {
    const fixture = buildProfileFixture();
    const probe = probeLeaseKernelLock(fixture.paths, process.pid);
    expect(probe.state).toBe("skipped-same-process");
  });

  it("classifies a free lease by reading the epoch", () => {
    const fixture = buildProfileFixture();
    const probe = probeLeaseKernelLock(fixture.paths, DEAD_PID);
    expect(probe.state).toBe("free");
  });

  it("classifies a kernel-locked lease from another process", async () => {
    const fixture = buildProfileFixture();
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const {DatabaseSync}=require("node:sqlite");
         const db=new DatabaseSync(process.argv[1],{timeout:0});
         db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
         process.stdout.write("ready\\n");
         process.stdin.resume();`,
        fixture.paths.leasePath,
      ],
      { cwd: process.cwd(), stdio: ["pipe", "pipe", "inherit"] },
    );
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("ready")) resolve();
        });
        child.once("error", reject);
      });
      const probe = probeLeaseKernelLock(fixture.paths, DEAD_PID);
      expect(probe.state).toBe("locked");
    } finally {
      child.stdin.end();
      await closed;
    }
  }, 15_000);
});

describe("redactDiagnosticLine", () => {
  it("masks pairing URLs, bearers, key material and long tokens", () => {
    const token = Buffer.alloc(32, 5).toString("base64");
    expect(redactDiagnosticLine("pair at poracode://pair/device?t=abc")).toBe(
      "pair at poracode://[redacted]",
    );
    expect(redactDiagnosticLine("authorization: Bearer abcdef123")).toBe(
      "authorization: Bearer [redacted]",
    );
    expect(redactDiagnosticLine(`PORACODE_SECRET_STORAGE_KEY=${token} refused`)).toBe(
      "PORACODE_SECRET_STORAGE_KEY=[redacted] refused",
    );
    expect(redactDiagnosticLine(`bad key ${token} in request`)).toBe(
      "bad key [redacted] in request",
    );
  });

  it("keeps ordinary prose and paths intact", () => {
    const line = "[poracode-server] failed to open /Users/dev/work/Poracode/dist/main/server.cjs";
    expect(redactDiagnosticLine(line)).toBe(line);
  });
});

describe("tailTextFile", () => {
  it("returns null for absent or non-regular files", () => {
    expect(tailTextFile(join(tmpdir(), "poracode-doctor-absent-log"))).toBeNull();
  });

  it("returns small files whole and flags truncated large ones", () => {
    const directory = mkdtempSync(join(tmpdir(), "poracode-doctor-tail-"));
    fixtures.push(directory);
    const path = join(directory, "tail.log");
    writeFileSync(path, `${"a".repeat(100)}\n${"b".repeat(100)}\n`, "utf8");
    const whole = tailTextFile(path, 65_536);
    expect(whole).toMatchObject({ truncated: false, totalBytes: 202 });
    const bounded = tailTextFile(path, 100);
    expect(bounded?.truncated).toBe(true);
    expect(bounded?.text).toMatch(/^b+\n?$/u);
    expect(bounded?.text).not.toContain("a");
  });
});
