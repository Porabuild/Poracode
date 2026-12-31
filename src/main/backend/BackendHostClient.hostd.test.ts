import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKEND_HOST_PROTOCOL_VERSION,
  isBackendHostOutboundMessage,
} from "@/shared/backendHostProtocol";
import { tcpDesktopReadyChannel } from "@/shared/ipc/transport/framedChild";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { resolveDesktopHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { NativeProfile } from "@/shared/hostOwnership/nativeProfile";
import { resolveDesktopHelpers } from "./desktopHelperBackend";
import { BackendHostClient } from "./BackendHostClient";

const realHostdBinary = tryResolveHostdBinary();
const tempDirs: string[] = [];

async function prepareRoot(root: string) {
  await writeFile(
    join(root, "host-root.json"),
    JSON.stringify({
      layoutVersion: 1,
      profileNamespace: root,
      dataRoot: root,
      createdAt: new Date().toISOString(),
      source: { kind: "empty", activation: "ready" },
    }),
  );
}

beforeEach(() => {
  vi.stubEnv("PORACODE_MOCK_AGENTS", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!realHostdBinary)("BackendHostClient (real hostd)", () => {
  it("holds the desktop profile exclusively until the owner pipe closes", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-desktop-lease-"));
    tempDirs.push(root);
    const paths = resolveDesktopHostRootPaths(join(root, "profile"));
    const acquire = () => NativeProfile.acquire(paths, "desktop", () => new Error("profile busy"));
    const first = await acquire();
    try {
      await expect(acquire()).rejects.toThrow("profile busy");
    } finally {
      await first.profile.close();
    }
    const second = await acquire();
    await second.profile.close();
    expect(second.generation).not.toBe(first.generation);
  });

  it("preserves Rust fallback across the native verifier and desktop IPC settings read", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-missing-helpers-"));
    tempDirs.push(root);
    await prepareRoot(root);
    vi.stubEnv("PORACODE_HELPER_BACKEND", "blood");
    const helpers = await resolveDesktopHelpers(realHostdBinary!, root, "rust");
    expect(helpers.blood).toBe(false);
    const client = new BackendHostClient({
      backendHostPath: realHostdBinary!,
      helperBackend: helpers,
      initialize: {
        baseDir: root,
        dbPath: join(root, "state.sqlite"),
        desktop: { channel: "stable", settingsPath: join(root, "settings.json") },
        supervisor: {
          appVersion: "2.0.0-test",
          isDev: true,
          supervisorPath: join(root, "sidecarEntry.cjs"),
          wslHelpersDir: join(root, "wsl"),
          secretStorageKey: Buffer.alloc(32, 7).toString("base64"),
          preferUiResponsiveness: false,
        },
      },
      resolveExtraEnv: () => ({}),
      onReset: () => undefined,
    });
    try {
      await client.startSupervisor();
      const settings = await client.callService("getSharedSettings", {});
      expect(settings.experimentalRuntime).toMatchObject({
        requestedBackend: "blood",
        activeBackend: "rust",
        environmentOverride: true,
        fallbackReason: "missing",
        helpers: [],
      });
    } finally {
      await client.disposeAsync();
    }
  });

  it("completes the desktop-ipc handshake, initializes, queries DB and SSH, and disposes cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-backend-hostd-"));
    tempDirs.push(root);
    const dbPath = join(root, "state.sqlite");
    await prepareRoot(root);
    const sshConfigPath = join(root, "ssh_config");
    await writeFile(sshConfigPath, "Host devbox\n  HostName 127.0.0.1\n", "utf8");

    const client = new BackendHostClient({
      backendHostPath: realHostdBinary!,
      initialize: {
        baseDir: root,
        dbPath,
        desktop: {
          channel: "stable",
          settingsPath: join(root, "settings.json"),
          environmentAssets: {
            agentPluginsDir: join(root, "agent-plugins"),
            sshConfigFile: sshConfigPath,
          },
        },
        supervisor: {
          appVersion: "2.0.0-test",
          isDev: true,
          supervisorPath: join(root, "supervisor.cjs"),
          wslHelpersDir: join(root, "wsl"),
          secretStorageKey: Buffer.alloc(32, 7).toString("base64"),
          preferUiResponsiveness: false,
        },
      },
      resolveExtraEnv: () => ({}),
      onReset: () => undefined,
    });

    try {
      const projects = await client.callDatabase("dbGetProjects", {});
      expect(Array.isArray(projects)).toBe(true);
      const hosts = await client.callService("sshDiscoverHosts", {});
      expect(hosts).toEqual([{ alias: "devbox" }]);
      await client.callService("sshDisconnect", {
        connectionId: "1a2f655a-e274-4213-9a2b-029f29062fd7",
      });
      await client.startSupervisor();
    } finally {
      await client.disposeAsync();
    }
  }, 30_000);

  it("completes the Windows loopback TCP framed IPC handshake against real hostd --desktop-ipc", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-backend-hostd-tcp-"));
    tempDirs.push(root);
    const dbPath = join(root, "state.sqlite");
    await prepareRoot(root);

    const child = spawn(
      realHostdBinary!,
      [
        "--desktop-ipc",
        "--delegated-owner",
        "--root",
        root,
        "--database",
        dbPath,
        "--exit-on-stdin-eof",
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
        windowsHide: true,
      },
    );

    const channel = tcpDesktopReadyChannel(child);
    try {
      const initReply = await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
        const stopMsg = channel.onMessage((raw) => {
          if (!isBackendHostOutboundMessage(raw)) return;
          if (raw.kind === "reply" && raw.replyTo === "tcp-init-1") {
            stopMsg();
            stopClose();
            resolve(raw.ok ? { ok: true } : { ok: false, error: raw.error });
          }
        });
        const stopClose = channel.onClose((error) => {
          stopMsg();
          stopClose();
          reject(error ?? new Error("TCP desktop IPC channel closed before initialize reply."));
        });
        channel.send({
          version: BACKEND_HOST_PROTOCOL_VERSION,
          id: "tcp-init-1",
          operation: "initialize",
          payload: {
            baseDir: root,
            dbPath,
            supervisor: {
              appVersion: "2.0.0-test",
              isDev: true,
              supervisorPath: join(root, "supervisor.cjs"),
              wslHelpersDir: join(root, "wsl"),
              secretStorageKey: Buffer.alloc(32, 7).toString("base64"),
              preferUiResponsiveness: false,
            },
          },
        });
      });
      expect(initReply).toEqual({ ok: true });

      await new Promise<void>((resolve, reject) => {
        const stopMsg = channel.onMessage((raw) => {
          if (!isBackendHostOutboundMessage(raw)) return;
          if (raw.kind === "reply" && raw.replyTo === "tcp-dispose-1") {
            stopMsg();
            stopClose();
            resolve();
          }
        });
        const stopClose = channel.onClose((error) => {
          stopMsg();
          stopClose();
          if (error) reject(error);
          else resolve();
        });
        channel.send({
          version: BACKEND_HOST_PROTOCOL_VERSION,
          id: "tcp-dispose-1",
          operation: "dispose",
        });
      });
    } finally {
      channel.close();
      child.stdin?.end();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 5_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
  }, 30_000);
});
