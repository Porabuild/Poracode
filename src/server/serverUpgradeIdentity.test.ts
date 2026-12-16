import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, toNamespacedPath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as hostControlClient from "@/shared/hostOwnership/hostControlClient";
import {
  publishHostControlDiscovery,
  removeHostControlDiscovery,
} from "@/shared/hostOwnership/hostControlDiscovery";
import {
  authenticateHostControlRequest,
  createHostControlResponseProof,
} from "@/shared/hostOwnership/hostControlAuth";
import { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { prepareOwnedHostRoot } from "@/shared/hostOwnership/hostRootManifest";
import { resolveHostRootPaths, type HostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { readBoundedNodeRequestBody } from "@/shared/http";
import {
  HOST_CONTROL_MAX_REQUEST_BYTES,
  HOST_CONTROL_PROTOCOL_VERSION,
  hostControlRequestSchema,
  type HostBuildIdentity,
  type HostControlReply,
  type HostDescription,
  type HostControlStatusResult,
} from "@/shared/hostControlProtocol";
import { requestOwnerShutdown } from "./ownerShutdown";
import {
  probeRunningOwner,
  readReleaseBuildIdentity,
  resolveRunningBuildIdentity,
  RunningOwnerRefusedError,
  RunningOwnerUnreachableError,
  stopRunningOwner,
  verifyCandidateStatus,
  type ExpectedCandidateBuild,
  type RunningOwnerProbe,
} from "./serverUpgradeIdentity";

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
      issuePairing: () => string | Promise<string>;
      shutdown?: () => void;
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
    if (input.operation === "shutdown" && !this.options.shutdown) {
      res.writeHead(400, { connection: "close" });
      res.end();
      return;
    }
    const operations: HostDescription["operations"] = ["describe", "issue-pairing"];
    const outcome:
      | {
          ok: true;
          result:
            | HostDescription
            | HostControlStatusResult
            | { pairingUrl: string }
            | { accepted: true };
        }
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
            : input.operation === "shutdown"
              ? { ok: true, result: { accepted: true } }
              : { ok: true, result: { pairingUrl: await this.options.issuePairing() } };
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
    res.end(bytes, () => {
      if (input.operation === "shutdown" && outcome.ok && this.options.shutdown) {
        setImmediate(this.options.shutdown);
      }
    });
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

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const BUILD = {
  version: "1.8.1",
  sourceRevision: null,
  entrypointSha256: "a".repeat(64),
  root: "/opt/poracode/releases/release-fixture",
  layoutKind: "prefix" as const,
};

async function ownerFixture(
  options: {
    kind?: "headless" | "desktop";
    withStatus?: boolean;
    shutdown?: () => void;
  } = {},
): Promise<{ paths: HostRootPaths; lease: HostOwnerLease }> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-upgrade-identity-")));
  const paths = resolveHostRootPaths(join(root, "profile"));
  const lease = HostOwnerLease.acquire(paths, options.kind ?? "headless");
  prepareOwnedHostRoot(lease);
  const control = new FixtureControlServer({
    lease,
    describe: () => ({
      state: "ready",
      remoteProtocolVersion: 12,
      endpoint: "http://127.0.0.1:1/",
      capabilities: {
        ssh: false,
        browserPanel: false,
        chromeBridge: false,
        computerUse: false,
        nativeSecrets: false,
        portForward: false,
        autoUpdate: false,
        osNotifications: false,
      },
    }),
    ...(options.withStatus === false
      ? {}
      : {
          status: () => ({
            state: "ready" as const,
            admission: "open" as const,
            endpoint: "http://127.0.0.1:1/",
            build: BUILD,
          }),
        }),
    issuePairing: () => "https://fixture.test/pair#token=fixture",
    ...(options.shutdown ? { shutdown: options.shutdown } : {}),
  });
  await control.start();
  cleanups.push(async () => {
    await control.dispose();
    lease.release();
    rmSync(root, { recursive: true, force: true });
  });
  return { paths, lease };
}

describe("owner identity probing (D4)", () => {
  it("pins describe and status to the captured owner generation when requested by service administration", async () => {
    const { paths, lease } = await ownerFixture();
    const calls = vi.spyOn(hostControlClient, "callHostControl");
    try {
      await expect(probeRunningOwner(paths, { pinGeneration: true })).resolves.toMatchObject({
        generation: lease.generation,
      });
      for (const operation of ["describe", "status"]) {
        expect(calls).toHaveBeenCalledWith(
          paths,
          operation,
          expect.objectContaining({ expectedGeneration: lease.generation }),
        );
      }
    } finally {
      calls.mockRestore();
    }
  });
  it("returns the authenticated status identity for a D4 owner", async () => {
    const { paths, lease } = await ownerFixture();
    const probe = await probeRunningOwner(paths);
    expect(probe).toMatchObject({
      generation: lease.generation,
      kind: "headless",
      status: { admission: "open", build: BUILD },
    });
  });

  it("treats a pre-D4 owner as drain-only without weakening authentication", async () => {
    const { paths } = await ownerFixture({ withStatus: false });
    const probe = await probeRunningOwner(paths);
    expect(probe?.status).toBeNull();
    expect(probe?.description.operations).toEqual(["describe", "issue-pairing"]);
  });

  it("refuses a desktop owner instead of draining it", async () => {
    const { paths } = await ownerFixture({ kind: "desktop" });
    await expect(probeRunningOwner(paths)).rejects.toBeInstanceOf(RunningOwnerRefusedError);
  });

  it("fails closed when the status reply cannot be authenticated", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-upgrade-forged-")));
    const paths = resolveHostRootPaths(join(root, "profile"));
    const lease = HostOwnerLease.acquire(paths, "headless");
    prepareOwnedHostRoot(lease);
    const secret = randomBytes(32).toString("base64url");
    const server = createServer((request, response) => {
      void (async () => {
        const body = await readBoundedNodeRequestBody(
          request,
          4_096,
          () => new Error("fixture size"),
        );
        const input = hostControlRequestSchema.parse(JSON.parse(body.toString("utf8")));
        if (input.operation === "describe") {
          const bytes = Buffer.from(
            JSON.stringify({
              version: 2,
              requestId: input.requestId,
              ownerGeneration: input.ownerGeneration,
              ok: true,
              result: {
                profileNamespace: paths.profileNamespace,
                dataRoot: paths.dataRoot,
                mode: "headless",
                state: "ready",
                operations: ["describe", "issue-pairing"],
                capabilities: {
                  ssh: false,
                  browserPanel: false,
                  chromeBridge: false,
                  computerUse: false,
                  nativeSecrets: false,
                  portForward: false,
                  autoUpdate: false,
                  osNotifications: false,
                },
                remoteProtocolVersion: 12,
                endpoint: null,
              },
            }),
          );
          response.setHeader(
            "x-poracode-control-proof",
            createHostControlResponseProof(secret, request.headers.authorization!, 200, bytes),
          );
          response.end(bytes);
          return;
        }
        // A forged status reply: correct shape, wrong (unsigned) proof.
        const bytes = Buffer.from(
          JSON.stringify({
            version: 2,
            requestId: input.requestId,
            ownerGeneration: input.ownerGeneration,
            ok: true,
            result: {
              profileNamespace: paths.profileNamespace,
              dataRoot: paths.dataRoot,
              mode: "headless",
              state: "ready",
              admission: "held",
              endpoint: null,
              build: BUILD,
            },
          }),
        );
        response.setHeader("x-poracode-control-proof", randomBytes(32).toString("base64url"));
        response.end(bytes);
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture listen failed");
    publishHostControlDiscovery(lease, address.port, secret);
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      lease.release();
      rmSync(root, { recursive: true, force: true });
    });
    await expect(probeRunningOwner(paths)).rejects.toBeInstanceOf(RunningOwnerUnreachableError);
  });

  it("refuses to signal a probe whose recorded PID was reused", async () => {
    const probe: RunningOwnerProbe = {
      paths: resolveHostRootPaths(
        join(mkdtempSync(join(tmpdir(), "poracode-upgrade-reuse-")), "p"),
      ),
      generation: randomUUID(),
      pid: process.pid,
      processIdentity: "identity-that-cannot-match",
      kind: "headless",
      phase: "ready",
      description: {} as RunningOwnerProbe["description"],
      status: null,
    };
    await expect(stopRunningOwner(probe)).rejects.toBeInstanceOf(RunningOwnerUnreachableError);
  });
});

describe("owner probe null semantics (V6)", () => {
  it("returns null for a profile with no owner record", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-upgrade-null-")));
    cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
    const paths = resolveHostRootPaths(join(root, "profile"));
    await expect(probeRunningOwner(paths)).resolves.toBeNull();
  });

  it("returns null for a stopped record even while its recorded PID is still alive", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-upgrade-stopped-")));
    cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
    const paths = resolveHostRootPaths(join(root, "profile"));
    const lease = HostOwnerLease.acquire(paths, "headless");
    // Same process, so the recorded PID stays alive after the explicit stop;
    // null here means "no live owner", not "process proof absent".
    lease.release();
    await expect(probeRunningOwner(paths)).resolves.toBeNull();
  });
});

describe("candidate identity verification (D4)", () => {
  const expected: ExpectedCandidateBuild = {
    profileNamespace: "/profile",
    dataRoot: "/profile.host-v1",
    releaseRoot: BUILD.root,
    version: BUILD.version,
    entrypointSha256: BUILD.entrypointSha256,
  };
  const status = {
    profileNamespace: "/profile",
    dataRoot: "/profile.host-v1",
    mode: "headless" as const,
    state: "starting" as const,
    admission: "held" as const,
    endpoint: null,
    build: BUILD,
  };

  it("accepts the exact build and reports every mismatch otherwise", () => {
    expect(verifyCandidateStatus(status, expected, { requireAdmission: "held" })).toEqual([]);
    expect(
      verifyCandidateStatus(
        { ...status, build: { ...BUILD, root: `${BUILD.root}/other` } },
        expected,
      ),
    ).toMatchObject([{ field: "build.root" }]);
    expect(
      verifyCandidateStatus({ ...status, build: { ...BUILD, version: "9.9.9" } }, expected, {
        requireAdmission: "held",
      }),
    ).toMatchObject([{ field: "build.version", expected: "1.8.1", actual: "9.9.9" }]);
    expect(
      verifyCandidateStatus({ ...status, build: { ...BUILD, entrypointSha256: null } }, expected, {
        requireAdmission: "held",
      }),
    ).toMatchObject([{ field: "build.entrypointSha256" }]);
    expect(
      verifyCandidateStatus({ ...status, dataRoot: "/other.host-v1" }, expected, {
        requireAdmission: "held",
      }),
    ).toMatchObject([{ field: "dataRoot" }]);
    expect(
      verifyCandidateStatus({ ...status, admission: "open" }, expected, {
        requireAdmission: "held",
      }),
    ).toMatchObject([{ field: "admission" }]);
    expect(verifyCandidateStatus(status, expected, { requireAdmission: "open" })).toMatchObject([
      { field: "admission" },
    ]);
  });
});

describe("release build identity (D4)", () => {
  it.skipIf(process.platform !== "win32")(
    "publishes the physical release identity for a namespaced Windows entrypoint",
    () => {
      const release = realpathSync.native(
        mkdtempSync(join(tmpdir(), "poracode-upgrade-namespaced-")),
      );
      cleanups.push(async () => {
        expect(dirname(realpathSync.native(release))).toBe(realpathSync.native(tmpdir()));
        rmSync(release, { recursive: true, force: true });
      });
      mkdirSync(join(release, "lib"));
      mkdirSync(join(release, "resources"));
      writeFileSync(join(release, "package.json"), `${JSON.stringify({ version: "2.3.4" })}\n`);
      writeFileSync(join(release, "lib", "server.cjs"), "entrypoint\n");
      const staged = readReleaseBuildIdentity(release);
      const running = resolveRunningBuildIdentity({
        libDir: toNamespacedPath(join(release, "lib")),
        env: {},
      });
      expect(running).toMatchObject({
        root: staged.root,
        layoutKind: staged.layoutKind,
        version: staged.version,
        entrypointSha256: staged.entrypointSha256,
      });
    },
  );

  it("reads the artifact version and entrypoint hash of a staged prefix release", () => {
    const release = mkdtempSync(join(tmpdir(), "poracode-upgrade-release-"));
    cleanups.push(async () => rmSync(release, { recursive: true, force: true }));
    mkdirSync(join(release, "lib"), { recursive: true });
    mkdirSync(join(release, "resources"), { recursive: true });
    writeFileSync(join(release, "package.json"), `${JSON.stringify({ version: "2.3.4" })}\n`);
    writeFileSync(join(release, "lib", "server.cjs"), "entrypoint\n");
    const identity = readReleaseBuildIdentity(release);
    expect(identity).toMatchObject({
      root: release,
      layoutKind: "prefix",
      version: "2.3.4",
    });
    expect(identity.entrypointSha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("reports missing metadata instead of inventing an identity", () => {
    const release = mkdtempSync(join(tmpdir(), "poracode-upgrade-release-bare-"));
    cleanups.push(async () => rmSync(release, { recursive: true, force: true }));
    mkdirSync(join(release, "lib"), { recursive: true });
    writeFileSync(join(release, "lib", "server.cjs"), "entrypoint\n");
    const identity = readReleaseBuildIdentity(release);
    expect(identity.layoutKind).toBeNull();
    expect(identity.version).toBeNull();
  });
});

describe("stopRunningOwner graceful path", () => {
  function probeFor(fixtureOwner: {
    paths: HostRootPaths;
    lease: HostOwnerLease;
  }): RunningOwnerProbe {
    return {
      paths: fixtureOwner.paths,
      generation: fixtureOwner.lease.generation,
      pid: process.pid,
      processIdentity: null,
      kind: "headless",
      phase: "ready",
      description: {} as RunningOwnerProbe["description"],
      status: null,
    };
  }

  it("on win32 asks the owner to drain and never signals the PID", async () => {
    const owner = await ownerFixture();
    const kill = vi.fn<(pid: number, signal: NodeJS.Signals) => void>();
    const requestShutdown = vi.fn<typeof requestOwnerShutdown>(async () => {
      owner.lease.release();
      return "accepted" as const;
    });
    await stopRunningOwner(probeFor(owner), {
      platform: "win32",
      requestShutdown,
      kill,
      sleep: async () => undefined,
    });
    expect(requestShutdown).toHaveBeenCalledExactlyOnceWith(owner.paths, owner.lease.generation);
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([
    ["an owner that predates shutdown", async () => "unsupported" as const],
    [
      "a failed request",
      async (): Promise<"accepted"> => {
        throw new Error("unreachable");
      },
    ],
  ])("on win32 falls back to the signal for %s", async (_name, requestShutdown) => {
    const owner = await ownerFixture();
    const kill = vi.fn<(pid: number, signal: NodeJS.Signals) => void>(() => owner.lease.release());
    await stopRunningOwner(probeFor(owner), {
      platform: "win32",
      requestShutdown,
      kill,
      sleep: async () => undefined,
    });
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, "SIGTERM");
  });

  it("keeps SIGTERM on POSIX without calling the graceful operation", async () => {
    const owner = await ownerFixture();
    const kill = vi.fn<(pid: number, signal: NodeJS.Signals) => void>(() => owner.lease.release());
    const requestShutdown = vi.fn<typeof requestOwnerShutdown>();
    await stopRunningOwner(probeFor(owner), {
      platform: "linux",
      requestShutdown,
      kill,
      sleep: async () => undefined,
    });
    expect(requestShutdown).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, "SIGTERM");
  });

  it("checks process identity before any graceful request", async () => {
    const owner = await ownerFixture();
    const requestShutdown = vi.fn<typeof requestOwnerShutdown>();
    await expect(
      stopRunningOwner(
        { ...probeFor(owner), processIdentity: "identity-that-cannot-match" },
        {
          platform: "win32",
          requestShutdown,
          kill: vi.fn<(pid: number, signal: NodeJS.Signals) => void>(),
        },
      ),
    ).rejects.toBeInstanceOf(RunningOwnerUnreachableError);
    expect(requestShutdown).not.toHaveBeenCalled();
  });
});

describe("requestOwnerShutdown against a live control server", () => {
  it("is accepted by an owner that composes shutdown and drains after the reply", async () => {
    const started = Promise.withResolvers<void>();
    const owner = await ownerFixture({ shutdown: () => started.resolve() });
    await expect(requestOwnerShutdown(owner.paths, owner.lease.generation)).resolves.toBe(
      "accepted",
    );
    await started.promise;
  });

  it("classifies an owner that predates shutdown as unsupported after authenticating it", async () => {
    const owner = await ownerFixture();
    await expect(requestOwnerShutdown(owner.paths, owner.lease.generation)).resolves.toBe(
      "unsupported",
    );
  });

  it("refuses to ask a different generation to stop", async () => {
    const owner = await ownerFixture({ shutdown: vi.fn<() => void>() });
    await expect(requestOwnerShutdown(owner.paths, randomUUID())).rejects.toThrow(
      "generation changed",
    );
  });
});
