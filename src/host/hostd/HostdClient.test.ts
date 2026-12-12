import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostdClient,
  HostdRpcError,
  parseHostdReadyLine,
  tryResolveHostdBinary,
} from "./HostdClient";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      // A failed assertion must not leak the remaining temp trees.
    }
  }
});

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function tempBinaryFile(): string {
  const directory = tempDir("poracode-hostd-resolver-");
  const path = join(
    directory,
    process.platform === "win32" ? "poracode-hostd.exe" : "poracode-hostd",
  );
  writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
  return path;
}

const READY_LINE = JSON.stringify({
  type: "ready",
  host: "127.0.0.1",
  port: 62182,
  ownerGeneration: "generation-1",
  custody: {
    hostRootId: "a".repeat(64),
    fencingEpoch: 3,
  },
  helpers: {},
  schemaVersion: 84,
  framedIpc: {
    transport: "tcp",
    host: "127.0.0.1",
    port: 62183,
  },
});

describe("tryResolveHostdBinary", () => {
  it("returns an existing PORACODE_HOSTD_BIN override", () => {
    const binary = tempBinaryFile();
    vi.stubEnv("PORACODE_HOSTD_BIN", binary);

    expect(tryResolveHostdBinary()).toBe(binary);
  });

  it("returns undefined when the override does not exist instead of falling through", () => {
    vi.stubEnv("PORACODE_HOSTD_BIN", join(tmpdir(), "poracode-hostd-missing-override"));

    expect(tryResolveHostdBinary()).toBeUndefined();
  });

  it("resolves an existing staged or debug binary when no override is set", () => {
    const resolved = tryResolveHostdBinary();
    if (resolved === undefined) return;

    expect(resolved).toMatch(/poracode-hostd(?:\.exe)?$/);
    expect(existsSync(resolved)).toBe(true);
  });
});

describe("parseHostdReadyLine", () => {
  it("parses the hostd ready line with custody and framed IPC coordinates", () => {
    expect(parseHostdReadyLine(READY_LINE)).toMatchObject({
      type: "ready",
      host: "127.0.0.1",
      port: 62182,
      custody: { hostRootId: "a".repeat(64), fencingEpoch: 3 },
      framedIpc: { transport: "tcp", host: "127.0.0.1", port: 62183 },
    });
  });

  it("rejects non-JSON lines and non-ready documents", () => {
    expect(parseHostdReadyLine("poracode-hostd: starting")).toBeUndefined();
    expect(parseHostdReadyLine(JSON.stringify({ type: "hello" }))).toBeUndefined();
  });

  it("rejects ready lines without custody or framed IPC coordinates", () => {
    const withoutCustody = JSON.parse(READY_LINE) as Record<string, unknown>;
    delete withoutCustody.custody;
    expect(parseHostdReadyLine(JSON.stringify(withoutCustody))).toBeUndefined();

    const withoutFramedIpc = JSON.parse(READY_LINE) as Record<string, unknown>;
    delete withoutFramedIpc.framedIpc;
    expect(parseHostdReadyLine(JSON.stringify(withoutFramedIpc))).toBeUndefined();

    const zeroPort = JSON.parse(READY_LINE) as {
      framedIpc: { port: number };
    };
    zeroPort.framedIpc.port = 0;
    expect(parseHostdReadyLine(JSON.stringify(zeroPort))).toBeUndefined();
  });
});

const hostdBinary = tryResolveHostdBinary();

describe.skipIf(!hostdBinary)("HostdClient with a real poracode-hostd binary", () => {
  it("pings, executes db ops, and closes cleanly", { timeout: 20_000 }, async () => {
    const dataDir = tempDir("poracode-hostd-client-");
    const client = await HostdClient.launch({
      dataDir,
      ...(hostdBinary === undefined ? {} : { binaryPath: hostdBinary }),
    });

    try {
      expect(client.readyInfo.framedIpc.transport).toBe("tcp");
      expect(client.readyInfo.framedIpc.port).toBeGreaterThan(0);
      expect(client.readyInfo.port).toBeGreaterThan(0);
      expect(client.custody.hostRootId).toMatch(/^[0-9a-f]{64}$/);
      expect(client.custody.fencingEpoch).toBeGreaterThanOrEqual(1);
      expect(client.isClosed).toBe(false);

      await expect(client.ping()).resolves.toEqual({
        pong: true,
        hostRootId: client.custody.hostRootId,
        fencingEpoch: client.custody.fencingEpoch,
      });

      await client.executeDbOp("set_state", { key: "hostd-client-test", value: "ok" });
      await expect(client.executeDbOp("get_state", { key: "hostd-client-test" })).resolves.toEqual({
        key: "hostd-client-test",
        value: "ok",
      });
      await expect(
        client.callProcedure("dbGetState", { key: "hostd-client-test" }),
      ).resolves.toEqual({ key: "hostd-client-test", value: "ok" });

      const refusal = client.executeDbOp("definitely_not_an_op");
      await expect(refusal).rejects.toBeInstanceOf(HostdRpcError);
      await expect(refusal).rejects.toMatchObject({ code: expect.any(String) });
    } finally {
      await client.close();
    }

    expect(client.isClosed).toBe(true);
    expect(client.exitCode).toBe(0);
  });
});

describe.skipIf(!hostdBinary)("HostdClient supervisor operations on a real binary", () => {
  it(
    "resolves providers and fences the session lifecycle by generation",
    { timeout: 20_000 },
    async () => {
      const dataDir = tempDir("poracode-hostd-supervisor-");
      const client = await HostdClient.launch({
        dataDir,
        ...(hostdBinary === undefined ? {} : { binaryPath: hostdBinary }),
      });
      const threadId = "hostd-client-session-1";
      const generation = "07".repeat(16);
      const replacement = "09".repeat(16);

      try {
        await expect(client.resolveProviderPlan("codex")).resolves.toEqual({
          providerId: "codex",
          instanceId: null,
          class: "class2_native",
          lane: "codex_json_rpc",
          manifest: null,
        });

        await expect(client.resolveProviderPlan("not-a-provider")).rejects.toMatchObject({
          name: "HostdRpcError",
          code: "provider_not_found",
        });

        await expect(client.listSupervisorSessions()).resolves.toEqual([]);

        const registered = await client.registerSupervisorSession({
          threadId,
          providerId: "codex",
          generation,
          startedAtMs: 1_000,
        });
        expect(registered).toEqual({
          threadId,
          providerId: "codex",
          instanceId: null,
          runtimeLane: "codex_json_rpc",
          generation,
          status: "launching",
          attention: "none",
          startedAtMs: 1_000,
          updatedAtMs: 1_000,
        });
        await expect(client.listSupervisorSessions()).resolves.toEqual([registered]);

        await expect(
          client.updateSupervisorSessionState({
            threadId,
            generation: replacement,
            status: "working",
            attention: "working",
            updatedAtMs: 2_000,
          }),
        ).rejects.toMatchObject({ name: "HostdRpcError", code: "generation_mismatch" });
        await expect(client.listSupervisorSessions()).resolves.toEqual([registered]);

        const updated = await client.updateSupervisorSessionState({
          threadId,
          generation,
          status: "needs_approval",
          attention: "needs_approval",
          updatedAtMs: 2_000,
        });
        expect(updated).toEqual({
          ...registered,
          status: "needs_approval",
          attention: "needs_approval",
          updatedAtMs: 2_000,
        });
        await expect(client.removeSupervisorSession(threadId, replacement)).rejects.toMatchObject({
          name: "HostdRpcError",
          code: "generation_mismatch",
        });

        await expect(client.removeSupervisorSession(threadId, generation)).resolves.toEqual(
          updated,
        );
        await expect(client.listSupervisorSessions()).resolves.toEqual([]);
      } finally {
        await client.close();
      }
    },
  );
});
