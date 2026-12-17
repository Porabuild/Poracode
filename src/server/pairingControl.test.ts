import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authenticateHostControlRequest,
  createHostControlResponseProof,
} from "@/shared/hostOwnership/hostControlAuth";
import * as hostControlClient from "@/shared/hostOwnership/hostControlClient";
import {
  publishHostControlDiscovery,
  removeHostControlDiscovery,
} from "@/shared/hostOwnership/hostControlDiscovery";
import { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { prepareOwnedHostRoot } from "@/shared/hostOwnership/hostRootManifest";
import {
  HOST_CONTROL_MAX_REQUEST_BYTES,
  HOST_CONTROL_PROTOCOL_VERSION,
  hostControlRequestSchema,
  type HostBuildIdentity,
  type HostControlReply,
  type HostDescription,
  type HostControlStatusResult,
} from "@/shared/hostControlProtocol";
import { readBoundedNodeRequestBody } from "@/shared/http";
import {
  requestHostStatusFromRunningServer,
  requestHostStatusDetailsFromRunningServer,
  requestPairingFromRunningServer,
} from "./pairingControl";

class FixtureControlServer {
  private readonly secret = randomBytes(32).toString("base64url");
  private readonly server: Server;
  private disposed = false;

  constructor(
    private readonly options: {
      lease: HostOwnerLease;
      describe: () => Omit<
        HostDescription,
        "profileNamespace" | "dataRoot" | "mode" | "operations"
      >;
      status?: () => {
        state: "ready" | "starting" | "stopping";
        admission: "held" | "open";
        endpoint: string | null;
        build: HostBuildIdentity;
      };
      issuePairing: (context: {
        pairingPreset?: "operator" | "viewer";
      }) => string | Promise<string>;
    },
  ) {
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.url !== "/control") {
      res.writeHead(404, { connection: "close" });
      res.end();
      return;
    }
    const body = await readBoundedNodeRequestBody(
      req,
      HOST_CONTROL_MAX_REQUEST_BYTES,
      () => new Error("Host control request too large."),
    );
    const authorization = req.headers.authorization;
    if (
      !authorization ||
      !authenticateHostControlRequest(this.secret, {
        authorization,
        method: req.method,
        path: req.url,
        authority: req.headers.host ?? "",
        body,
      })
    ) {
      res.writeHead(401, { connection: "close" });
      res.end();
      return;
    }
    const input = hostControlRequestSchema.parse(JSON.parse(body.toString("utf8")));
    if (input.operation === "status" && !this.options.status) {
      res.writeHead(400, { connection: "close" });
      res.end();
      return;
    }
    const operations: HostDescription["operations"] = ["describe", "issue-pairing"];
    const outcome:
      | { ok: true; result: HostDescription | HostControlStatusResult | { pairingUrl: string } }
      | { ok: false; error: { code: "generation-mismatch" } } =
      input.ownerGeneration !== this.options.lease.generation
        ? { ok: false, error: { code: "generation-mismatch" } }
        : input.operation === "describe"
          ? {
              ok: true,
              result: {
                profileNamespace: this.options.lease.paths.profileNamespace,
                dataRoot: this.options.lease.paths.dataRoot,
                mode: this.options.lease.kind,
                operations,
                ...this.options.describe(),
              },
            }
          : input.operation === "status"
            ? {
                ok: true,
                result: {
                  profileNamespace: this.options.lease.paths.profileNamespace,
                  dataRoot: this.options.lease.paths.dataRoot,
                  mode: this.options.lease.kind,
                  ...this.options.status!(),
                },
              }
            : {
                ok: true,
                result: {
                  pairingUrl: await this.options.issuePairing({
                    ...(input.operation === "issue-pairing" && input.payload.preset
                      ? { pairingPreset: input.payload.preset }
                      : {}),
                  }),
                },
              };
    const reply: HostControlReply = {
      version: HOST_CONTROL_PROTOCOL_VERSION,
      requestId: input.requestId,
      ownerGeneration: this.options.lease.generation,
      ...outcome,
    };
    const bytes = Buffer.from(JSON.stringify(reply));
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
      "x-poracode-control-proof": createHostControlResponseProof(
        this.secret,
        authorization,
        200,
        bytes,
      ),
    });
    res.end(bytes);
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Control fixture listen failed.");
    publishHostControlDiscovery(this.options.lease, address.port, this.secret);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      removeHostControlDiscovery(this.options.lease);
    } catch {
      // Ignore if lease was already released.
    }
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const cleanup: Array<() => Promise<void>> = [];

async function fixture(details = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-pair-control-")));
  const profile = join(root, "profile");
  const paths = resolveHostRootPaths(profile);
  const lease = HostOwnerLease.acquire(paths, "headless");
  prepareOwnedHostRoot(lease);
  const issuePairing = vi.fn<(context: { pairingPreset?: "operator" | "viewer" }) => string>(
    () => "https://fixture.test/pair#token=fixture",
  );
  const control = new FixtureControlServer({
    lease,
    ...(details
      ? {
          status: () => ({
            state: "ready" as const,
            admission: "held" as const,
            endpoint: "https://fixture.test/base/",
            build: {
              version: "2.0.0",
              sourceRevision: "fixture-revision",
              entrypointSha256: "d".repeat(64),
              root,
              layoutKind: "prefix" as const,
            },
          }),
        }
      : {}),
    describe: () => ({
      state: "ready",
      remoteProtocolVersion: 12,
      endpoint: "https://fixture.test/",
      capabilities: {
        ssh: true,
        browserPanel: false,
        chromeBridge: true,
        computerUse: true,
        nativeSecrets: false,
        portForward: true,
        autoUpdate: false,
        osNotifications: false,
      },
    }),
    issuePairing,
  });
  cleanup.push(async () => {
    await control.dispose();
    lease.release();
    rmSync(root, { recursive: true, force: true });
  });
  return { profile, control, issuePairing };
}

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

describe("pairing CLI owner adapter", () => {
  it("preserves the pair --json result while allowing concurrent local clients", async () => {
    const test = await fixture();
    await test.control.start();
    const replies = await Promise.all([
      requestPairingFromRunningServer(test.profile),
      requestPairingFromRunningServer(test.profile),
    ]);
    for (const reply of replies) {
      expect(Object.keys(reply).sort()).toEqual(["pairingUrl", "requestId"]);
      expect(reply.pairingUrl).toBe("https://fixture.test/pair#token=fixture");
    }
    expect(replies[0]!.requestId).not.toBe(replies[1]!.requestId);
    expect(test.issuePairing).toHaveBeenCalledTimes(2);
  });

  it("forwards a viewer scope preset to the owner", async () => {
    const test = await fixture();
    await test.control.start();
    await requestPairingFromRunningServer(test.profile, { preset: "viewer" });
    expect(test.issuePairing).toHaveBeenCalledWith(
      expect.objectContaining({ pairingPreset: "viewer" }),
    );
  });

  it("reads owner status without rotating or minting a pairing credential", async () => {
    const test = await fixture();
    await test.control.start();
    await expect(requestHostStatusFromRunningServer(test.profile)).resolves.toMatchObject({
      description: {
        mode: "headless",
        state: "ready",
        endpoint: "https://fixture.test/",
      },
    });
    expect(test.issuePairing).not.toHaveBeenCalled();
  });

  it("reads the authenticated running build and admission without issuing a grant", async () => {
    const test = await fixture(true);
    await test.control.start();
    const basic = await requestHostStatusFromRunningServer(test.profile);
    const calls = vi.spyOn(hostControlClient, "callHostControl");
    const details = await requestHostStatusDetailsFromRunningServer(test.profile);
    expect(calls).toHaveBeenNthCalledWith(1, resolveHostRootPaths(test.profile), "describe", {});
    expect(calls).toHaveBeenNthCalledWith(2, resolveHostRootPaths(test.profile), "status", {
      expectedGeneration: basic.ownerGeneration,
    });
    expect(details.ownerGeneration).toBe(basic.ownerGeneration);
    expect(details.status).toMatchObject({
      profileNamespace: basic.description.profileNamespace,
      dataRoot: basic.description.dataRoot,
      mode: "headless",
      admission: "held",
      endpoint: "https://fixture.test/base/",
      build: { version: "2.0.0", entrypointSha256: "d".repeat(64) },
    });
    expect(test.issuePairing).not.toHaveBeenCalled();
  });

  it("refuses unsupported detailed status while leaving basic status available", async () => {
    const test = await fixture();
    await test.control.start();
    await expect(requestHostStatusDetailsFromRunningServer(test.profile)).rejects.toThrow(
      "does not provide detailed status",
    );
    await expect(requestHostStatusFromRunningServer(test.profile)).resolves.toMatchObject({
      description: { state: "ready" },
    });
    expect(test.issuePairing).not.toHaveBeenCalled();
  });

  it("does not signal or repair a legacy PID record when current control is unavailable", async () => {
    const test = await fixture();
    mkdirSync(test.profile);
    const marker = join(test.profile, "server.lock");
    writeFileSync(marker, "4242");
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(requestPairingFromRunningServer(test.profile)).rejects.toThrow("unavailable");
    expect(signal).not.toHaveBeenCalled();
    expect(readFileSync(marker, "utf8")).toBe("4242");
    expect(test.issuePairing).not.toHaveBeenCalled();
  });

  it("refuses pairing after joined control stop", async () => {
    const test = await fixture();
    await test.control.start();
    await test.control.dispose();
    await expect(requestPairingFromRunningServer(test.profile)).rejects.toThrow("unavailable");
    expect(test.issuePairing).not.toHaveBeenCalled();
  });
});
