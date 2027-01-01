import * as selection from "@/shared/native/bloodPlan";
import * as childProcess from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_ADMIN_PAIRING_DEFAULT_TTL_MS } from "@/shared/hostAdminProtocol";
import { callHostControl } from "@/shared/hostOwnership/hostControlClient";
import { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import {
  createHeadlessRemoteHost,
  resolveLocalProxyBase,
  type HeadlessRemoteHost,
  type HeadlessRemoteHostOptions,
} from "./createHeadlessRemoteHost";

vi.mock("node:child_process", { spy: true });

const roots: string[] = [];
const hosts: HeadlessRemoteHost[] = [];
const leases: HostOwnerLease[] = [];

function scratchProfile(label = "poracode-headless-test-"): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), label)));
  roots.push(root);
  return join(root, "profile");
}

function baseOptions(
  baseDir: string,
  overrides: Partial<HeadlessRemoteHostOptions> = {},
): HeadlessRemoteHostOptions {
  return {
    appVersion: "9.9.9-test",
    baseDir,
    supervisorPath: "/fixture/supervisor.cjs",
    wslHelpersDir: "/fixture/wsl",
    environmentKey: Buffer.alloc(32, 7).toString("base64"),
    host: "127.0.0.1",
    port: 0,
    ...overrides,
  };
}

function extractPairingToken(pairingUrl: string): string {
  const hash = new URL(pairingUrl).hash.replace(/^#/, "");
  const queryStart = hash.indexOf("?");
  const params = new URLSearchParams(queryStart >= 0 ? hash.slice(queryStart + 1) : hash);
  const token = params.get("token");
  if (!token) throw new Error(`Missing token in pairingUrl: ${pairingUrl}`);
  return token;
}

afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) {
    await host.dispose();
  }
  for (const lease of leases.splice(0).reverse()) {
    lease.release();
  }
  for (const root of roots.splice(0).reverse()) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("createHeadlessRemoteHost", () => {
  it("joins a failed Blood launch and clears the full plan before a Rust retry", async () => {
    const { spawn } = await vi.importActual<typeof childProcess>("node:child_process");
    const plan = vi.spyOn(selection, "verifiedBloodPlan").mockResolvedValue({
      paths: {
        hostd: "blood/hostd",
        "hostdb-writer": "blood/writer",
        "computer-use": "blood/cu/target/bin",
        cli: "blood/cli",
        execd: "blood/execd",
        credstore: "blood/credstore",
        "mcp-relay": "blood/mcp",
        "git-helper": "blood/git",
        "usage-scanner": "blood/scan",
        hook: "blood/hook",
        "chrome-native-host": "blood/chrome",
        relay: "blood/relay",
      },
    });
    vi.stubEnv("PORACODE_HELPER_BACKEND", "blood");
    vi.stubEnv("PORACODE_HOSTD_BIN", process.execPath);
    vi.stubEnv("PORACODE_PAIRING_URL", "private-marker");
    const start = vi.mocked(childProcess.spawn);
    start.mockClear();
    start
      .mockImplementationOnce(() =>
        spawn(process.execPath, ["-e", 'console.error("nonce=private-marker");process.exit(1)'], {
          stdio: "pipe",
        }),
      )
      .mockImplementationOnce(() =>
        spawn(
          process.execPath,
          [
            "-e",
            'console.log(JSON.stringify({type:"ready",host:"127.0.0.1",port:1234}));process.stdin.resume()',
          ],
          { stdio: "pipe" },
        ),
      );
    try {
      const host = await createHeadlessRemoteHost(baseOptions(scratchProfile()));
      hosts.push(host);
      expect(start).toHaveBeenCalledTimes(2);
      const [first, second] = start.mock.calls;
      expect(first![0]).toBe("blood/hostd");
      expect(first![1]).toContain("blood/writer");
      expect(first![2]?.env?.PORACODE_CLI_BIN).toBeUndefined();
      expect(first![2]?.env?.PORACODE_HOSTD_BIN).toBeUndefined();
      expect(first![2]?.env?.PORACODE_COMPUTER_USE_HELPER_ROOT).toBe(join("blood", "cu"));
      expect(second![0]).toBe(process.execPath);
      expect(second![2]?.env?.PORACODE_HELPER_FALLBACK).toBe("initialization");
      expect(second![2]?.env?.PORACODE_CLI_BIN).toBeUndefined();
      expect(second![2]?.env?.PORACODE_HOSTDB_WRITER_BIN).toBeUndefined();
      expect(JSON.stringify(start.mock.calls)).not.toContain("private-marker");
    } finally {
      plan.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("rejects a bad ready record after staging and joins the host on disposal", async () => {
    const { spawn } = await vi.importActual<typeof childProcess>("node:child_process");
    const plan = vi.spyOn(selection, "verifiedBloodPlan").mockResolvedValue({
      paths: {
        hostd: "blood/hostd",
        execd: "execd",
        credstore: "credstore",
        "mcp-relay": "mcp",
        "git-helper": "git",
        "usage-scanner": "scan",
        hook: "hook",
        "chrome-native-host": "chrome",
        relay: "relay",
      },
    });
    vi.stubEnv("PORACODE_HELPER_BACKEND", "blood");
    vi.stubEnv("PORACODE_HOSTD_BIN", process.execPath);
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      console.log(JSON.stringify({type:"staging",ownerGeneration:"fixture"}));
      console.log(JSON.stringify({type:"ready",host:"127.0.0.1",port:1234}));
      process.stdin.resume();
    `,
      ],
      { stdio: "pipe" },
    );
    vi.mocked(childProcess.spawn).mockImplementationOnce(() => child);
    try {
      const host = await createHeadlessRemoteHost(baseOptions(scratchProfile(), { staging: true }));
      hosts.push(host);
      await expect(host.start()).rejects.toThrow("readiness failed validation");
      await vi.waitFor(() => expect(child.exitCode).toBe(0));
      await host.dispose();
    } finally {
      if (child.exitCode === null) child.kill();
      plan.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("forwards operator configuration and provider keys while removing inherited host channels", async () => {
    const settings = {
      OPENAI_API_KEY: "fixture",
      GH_TOKEN: "gh",
      PORACODE_REMOTE_ACCESS_PAIRING_APP_URL: "https://pair.example",
      PORACODE_REMOTE_RELAY_SECRET: "relay",
      PORACODE_SECRET_STORAGE_KEY: "configured",
    };
    for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
    vi.stubEnv("poracode_hostd_hook_secret", "stale");
    vi.stubEnv("poracode_helper_fallback", "missing");
    vi.stubEnv("poracode_cli_bin", "old");
    try {
      const { env } = await hostdSpawn({
        appVersion: "test",
        supervisorPath: "test",
        wslHelpersDir: "test",
        baseDir: scratchProfile(),
        port: 0,
      });
      expect(env).toMatchObject(settings);
      expect(env.poracode_hostd_hook_secret).toBeUndefined();
      expect(env.poracode_helper_fallback).toBeUndefined();
      expect(env.poracode_cli_bin).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes the configured sidecar entry to hostd", async () => {
    const sidecar = join(tmpdir(), "sidecarEntry.cjs");
    vi.stubEnv("PORACODE_HOSTD_BIN", process.execPath);
    vi.mocked(childProcess.spawn).mockClear();
    vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
      throw new Error("synthetic spawn failure");
    });
    try {
      await expect(
        createHeadlessRemoteHost(baseOptions(scratchProfile(), { supervisorPath: sidecar })),
      ).rejects.toThrow("synthetic spawn failure");
      const args = vi.mocked(childProcess.spawn).mock.calls[0]?.[1];
      expect(args).toContain("--supervisor-entry");
      expect(args?.[args.indexOf("--supervisor-entry") + 1]).toBe(sidecar);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  async function hostdSpawn(options: HeadlessRemoteHostOptions) {
    vi.stubEnv("PORACODE_HOSTD_BIN", process.execPath);
    vi.mocked(childProcess.spawn).mockClear();
    vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
      throw new Error("synthetic spawn failure");
    });
    await expect(createHeadlessRemoteHost(options)).rejects.toThrow("synthetic spawn failure");
    const [, args = [], spawnOptions] = vi.mocked(childProcess.spawn).mock.calls[0] ?? [];
    return { args: [...args], env: spawnOptions?.env ?? {} };
  }

  it("hands the relay URL to hostd and keeps the secret out of its arguments", async () => {
    try {
      const { args, env } = await hostdSpawn(
        baseOptions(scratchProfile(), {
          relayUrl: "wss://relay.example/host",
          relaySecret: "relay-secret-value",
        }),
      );
      expect(args[args.indexOf("--relay-url") + 1]).toBe("wss://relay.example/host");
      expect(args).not.toContain("--relay-addr");
      expect(args).not.toContain("relay-secret-value");
      expect(env.PORACODE_REMOTE_RELAY_SECRET).toBe("relay-secret-value");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** No configured address: the launch decides from the environment. */
  function unconfiguredOptions(): HeadlessRemoteHostOptions {
    for (const name of ["HOST", "PORT", "ADVERTISED_HOST"]) {
      vi.stubEnv(`PORACODE_REMOTE_ACCESS_${name}`, "");
    }
    vi.stubEnv("PORACODE_REMOTE_BIND_MODE", "");
    vi.stubEnv("PORACODE_ALLOW_PLAINTEXT_LAN", "");
    return {
      appVersion: "9.9.9-test",
      baseDir: scratchProfile(),
      supervisorPath: "/fixture/supervisor.cjs",
      wslHelpersDir: "/fixture/wsl",
      environmentKey: Buffer.alloc(32, 7).toString("base64"),
    };
  }

  it("lets hostd return to its remembered port when none is configured", async () => {
    try {
      const { args } = await hostdSpawn(unconfiguredOptions());
      expect(args).not.toContain("--port");
      expect(args).toContain("--server-banner");
      expect(args[args.indexOf("--host") + 1]).toBe("127.0.0.1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("binds according to the bind mode and refuses a plaintext LAN", async () => {
    try {
      const options = unconfiguredOptions();
      vi.stubEnv("PORACODE_REMOTE_BIND_MODE", "lan");
      await expect(createHeadlessRemoteHost(options)).rejects.toThrow(/TLS/u);
      vi.stubEnv("PORACODE_ALLOW_PLAINTEXT_LAN", "1");
      const { args } = await hostdSpawn(options);
      expect(args[args.indexOf("--host") + 1]).toBe("0.0.0.0");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects pre-cancelled construction and invalid localAdministrationOnly combinations", async () => {
    const baseDir = scratchProfile();
    const controller = new AbortController();
    controller.abort(new Error("pre-cancelled"));

    await expect(
      createHeadlessRemoteHost(baseOptions(baseDir, { signal: controller.signal })),
    ).rejects.toThrow("pre-cancelled");

    await expect(
      createHeadlessRemoteHost(
        baseOptions(baseDir, { localAdministrationOnly: true, staging: true }),
      ),
    ).rejects.toThrow(/Local task ownership cannot stage/u);
  });

  it("refuses a second active headless host in the same process and recovers after a busy lease", async () => {
    const baseDir = scratchProfile();
    const otherBaseDir = scratchProfile("poracode-headless-other-");
    const paths = resolveHostRootPaths(baseDir);

    const occupiedLease = HostOwnerLease.acquire(paths, "desktop");
    leases.push(occupiedLease);
    await expect(createHeadlessRemoteHost(baseOptions(baseDir))).rejects.toThrow(/poracode-hostd/u);
    occupiedLease.release();

    const first = await createHeadlessRemoteHost(baseOptions(baseDir));
    hosts.push(first);
    await expect(createHeadlessRemoteHost(baseOptions(otherBaseDir))).rejects.toThrow(
      "This process already owns a headless host.",
    );

    await first.dispose();
    const second = await createHeadlessRemoteHost(baseOptions(baseDir));
    hosts.push(second);
    expect(second.ownerGeneration).not.toBe(first.ownerGeneration);
    await second.dispose();
  }, 30_000);

  it("starts HTTP healthz, supports localAdministrationOnly, and manages two concurrent paired clients", async () => {
    const adminDir = scratchProfile("poracode-headless-admin-");
    const adminHost = await createHeadlessRemoteHost(
      baseOptions(adminDir, { localAdministrationOnly: true }),
    );
    hosts.push(adminHost);
    await adminHost.startLocalAdministration();
    const adminPaths = resolveHostRootPaths(adminDir);
    const adminDescribe = await callHostControl(adminPaths, "describe", {
      expectedGeneration: adminHost.ownerGeneration,
    });
    expect(adminDescribe.result).toMatchObject({ mode: "headless", state: "ready" });
    await adminHost.dispose();

    const baseDir = scratchProfile();
    const paths = resolveHostRootPaths(baseDir);
    const host = await createHeadlessRemoteHost(baseOptions(baseDir));
    hosts.push(host);
    const info = await host.start();
    expect(info.tlsEnabled).toBe(false);
    expect(info.port).toBeGreaterThan(0);

    const health = await fetch(`${info.localHttpBaseUrl}/healthz`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ ok: true });

    const createClient = async (label: string) => {
      const reply = await callHostControl(paths, "admin", {
        expectedGeneration: host.ownerGeneration,
        payload: {
          adminVersion: 2,
          command: {
            action: "pairings-create",
            label,
            ttlMs: HOST_ADMIN_PAIRING_DEFAULT_TTL_MS,
          },
        },
      });
      if (!reply.result.outcome.ok) throw new Error(reply.result.outcome.error);
      const data = reply.result.outcome.data as { pairingUrl: string };
      return extractPairingToken(data.pairingUrl);
    };

    const [tokenA, tokenB] = await Promise.all([
      createClient("client-a"),
      createClient("client-b"),
    ]);
    const [exchangeA, exchangeB] = await Promise.all([
      fetch(`${info.localHttpBaseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential: tokenA }),
      }),
      fetch(`${info.localHttpBaseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential: tokenB }),
      }),
    ]);
    expect(exchangeA.status).toBe(200);
    expect(exchangeB.status).toBe(200);
    const sessionA = (await exchangeA.json()) as { accessToken: string; sessionId: string };
    const sessionB = (await exchangeB.json()) as { accessToken: string; sessionId: string };
    expect(sessionA.sessionId).not.toBe(sessionB.sessionId);

    const [describeA, describeB] = await Promise.all([
      fetch(`${info.localHttpBaseUrl}/api/host/describe`, {
        headers: { authorization: `Bearer ${sessionA.accessToken}` },
      }),
      fetch(`${info.localHttpBaseUrl}/api/host/describe`, {
        headers: { authorization: `Bearer ${sessionB.accessToken}` },
      }),
    ]);
    expect(describeA.status).toBe(200);
    expect(describeB.status).toBe(200);

    const listed = await callHostControl(paths, "admin", {
      expectedGeneration: host.ownerGeneration,
      payload: { adminVersion: 1, command: { action: "clients-list" } },
    });
    if (!listed.result.outcome.ok) throw new Error(listed.result.outcome.error);
    const clients = (listed.result.outcome.data as { clients: Array<{ id: string }> }).clients;
    expect(clients.map((c) => c.id)).toEqual(
      expect.arrayContaining([sessionA.sessionId, sessionB.sessionId]),
    );

    const revoked = await callHostControl(paths, "admin", {
      expectedGeneration: host.ownerGeneration,
      payload: {
        adminVersion: 1,
        command: { action: "clients-revoke", sessionId: sessionA.sessionId },
      },
    });
    expect(revoked.result.outcome.ok).toBe(true);

    const afterRevokeA = await fetch(`${info.localHttpBaseUrl}/api/host/describe`, {
      headers: { authorization: `Bearer ${sessionA.accessToken}` },
    });
    const afterRevokeB = await fetch(`${info.localHttpBaseUrl}/api/host/describe`, {
      headers: { authorization: `Bearer ${sessionB.accessToken}` },
    });
    expect(afterRevokeA.status).toBe(401);
    expect(afterRevokeB.status).toBe(200);
  }, 30_000);

  it("rejects oversized readiness lines without exposing even the tail of startup diagnostics", async () => {
    const { spawn } = await vi.importActual<typeof childProcess>("node:child_process");
    const script = [
      'const fs = require("node:fs");',
      'fs.writeSync(2, "stale-prefix" + "x".repeat(128 * 1024) + "tail-marker");',
      'fs.writeSync(1, " ".repeat(128 * 1024));',
      'fs.writeSync(1, JSON.stringify({ type: "ready", host: "127.0.0.1", port: 1 }) + "\\n");',
      "process.exitCode = 1;",
    ].join("\n");
    vi.mocked(childProcess.spawn).mockImplementationOnce(() =>
      spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true }),
    );
    const result = await createHeadlessRemoteHost(baseOptions(scratchProfile())).catch(
      (error: unknown) => error,
    );
    expect(result).toBeInstanceOf(Error);
    const message = (result as Error).message;
    expect(message).not.toContain("tail-marker");
    expect(message).not.toContain("stale-prefix");
    expect(message.length).toBeLessThan(17_000);
  });

  it("holds HTTP readiness under --staging until authenticated admit releases it", async () => {
    const baseDir = scratchProfile("poracode-headless-staging-");
    const paths = resolveHostRootPaths(baseDir);
    const entrypointSha256 = "a".repeat(64);
    const host = await createHeadlessRemoteHost(
      baseOptions(baseDir, {
        staging: true,
        buildIdentity: {
          version: "2.0.0-test",
          sourceRevision: null,
          entrypointSha256,
          root: baseDir,
          layoutKind: "prefix",
        },
      }),
    );
    hosts.push(host);
    await host.startLocalAdministration();

    const heldStatus = await callHostControl(paths, "status", {
      expectedGeneration: host.ownerGeneration,
    });
    expect(heldStatus.result).toMatchObject({
      admission: "held",
      build: { version: "2.0.0-test", entrypointSha256 },
    });

    const admitted = await callHostControl(paths, "admit", {
      expectedGeneration: host.ownerGeneration,
      payload: { expectedVersion: "2.0.0-test", expectedEntrypointSha256: entrypointSha256 },
    });
    expect(admitted.result.admission).toBe("open");

    const info = await host.start();
    const health = await fetch(`${info.localHttpBaseUrl}/healthz`);
    expect(health.status).toBe(200);
  }, 30_000);

  it("binds PORACODE_REMOTE_ACCESS_PORT when options.port is omitted", async () => {
    const reservedPort = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        if (!addr || typeof addr === "string") {
          probe.close();
          reject(new Error("failed to allocate probe port"));
          return;
        }
        const { port } = addr;
        probe.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
    const baseDir = scratchProfile("poracode-headless-env-port-");
    const { port: _omitted, ...optionsWithoutPort } = baseOptions(baseDir);
    const prevPort = process.env.PORACODE_REMOTE_ACCESS_PORT;
    process.env.PORACODE_REMOTE_ACCESS_PORT = String(reservedPort);
    try {
      const host = await createHeadlessRemoteHost(optionsWithoutPort);
      hosts.push(host);
      const info = await host.start();
      expect(info.port).toBe(reservedPort);
      const health = await fetch(`${info.localHttpBaseUrl}/healthz`);
      expect(health.status).toBe(200);
    } finally {
      if (prevPort === undefined) delete process.env.PORACODE_REMOTE_ACCESS_PORT;
      else process.env.PORACODE_REMOTE_ACCESS_PORT = prevPort;
    }
  }, 30_000);

  it("awaits poracode-hostd exit when signal aborts right before dispose()", async () => {
    const baseDir = scratchProfile("poracode-headless-abort-dispose-");
    const controller = new AbortController();
    const first = await createHeadlessRemoteHost(
      baseOptions(baseDir, { signal: controller.signal }),
    );
    hosts.push(first);
    await first.start();

    controller.abort(new Error("shutdown"));
    await first.dispose();
    expect(readFileSync(join(first.dataRoot, "logs", "server.log"), "utf8")).toMatch(
      /\[poracode-hostd\] shutdown\s*$/u,
    );

    const second = await createHeadlessRemoteHost(baseOptions(baseDir));
    hosts.push(second);
    await second.start();
    expect(second.ownerGeneration).not.toBe(first.ownerGeneration);
    await second.dispose();
  }, 30_000);
});

describe("resolveLocalProxyBase", () => {
  it("normalizes wildcard binds to loopback and brackets IPv6 hosts", () => {
    expect(resolveLocalProxyBase(undefined, "http://127.0.0.1:4123")).toBe("http://127.0.0.1:4123");
    expect(resolveLocalProxyBase("0.0.0.0", "http://0.0.0.0:4123")).toBe("http://127.0.0.1:4123");
    expect(resolveLocalProxyBase("::", "http://[::]:4123")).toBe("http://127.0.0.1:4123");
    expect(resolveLocalProxyBase("::0", "http://[::]:4123")).toBe("http://127.0.0.1:4123");
    expect(resolveLocalProxyBase("10.0.0.5", "http://10.0.0.5:4123")).toBe("http://10.0.0.5:4123");
    expect(resolveLocalProxyBase("fd00::1", "http://[fd00::1]:4123")).toBe("http://[fd00::1]:4123");
    expect(resolveLocalProxyBase("[fd00::1]", "http://[fd00::1]:4123")).toBe(
      "http://[fd00::1]:4123",
    );
  });
});
