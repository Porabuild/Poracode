import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { probeMuseModelCatalog } from "./probe";
import {
  MSP_SCHEMA_FINGERPRINT,
  MSP_SCHEMA_VERSION,
  MSP_TESTED_COMPATIBLE_SCHEMAS,
  parseMspFrame,
} from "./protocol";
import type {
  MuseMspTransport,
  MuseMspTransportCommand,
  MuseMspTransportListener,
} from "./stdioTransport";

const terminate = vi.fn<() => boolean>(() => true);

/** In-memory `muse serve`: answers initialize + model/list like the real host. */
class ScriptedServeHost implements MuseMspTransport {
  readonly written: MuseMspTransportCommand[] = [];
  listener: MuseMspTransportListener | undefined;
  private listIndex = 0;
  private readonly catalogs: ReadonlyArray<Record<string, unknown>>;
  permissionProfiles: Record<string, unknown>[] = [];
  constructor(
    catalog: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>,
    private readonly failHandshake = false,
    private readonly initSchema: Record<string, unknown> = {
      fingerprint: MSP_SCHEMA_FINGERPRINT,
      version: MSP_SCHEMA_VERSION,
    },
    private readonly neverAnswer = false,
    private readonly grantedCapabilities?: string[],
  ) {
    this.catalogs = Array.isArray(catalog) ? catalog : [catalog];
  }

  private catalogForList(): Record<string, unknown> {
    const index = Math.min(this.listIndex, this.catalogs.length - 1);
    this.listIndex += 1;
    return this.catalogs[index] ?? {};
  }

  private deliver(raw: unknown): void {
    const classification = parseMspFrame(raw).kind;
    this.listener?.onMessage({ classification, raw });
  }

  setListener(listener: MuseMspTransportListener): void {
    this.listener = listener;
  }

  write(message: MuseMspTransportCommand): void {
    this.written.push(message);
    if (this.neverAnswer) return;
    if (message.msp !== "request") return;
    const { method } = message;
    if (method !== "initialize" && method !== "model/list" && method !== "permissionProfile/list")
      return;
    const id = message.requestId;
    if (method === "initialize") {
      if (this.failHandshake) {
        queueMicrotask(() =>
          this.deliver({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "bad init", data: { kind: "invalidParams" } },
          }),
        );
      } else {
        queueMicrotask(() =>
          this.deliver({
            jsonrpc: "2.0",
            id,
            result: {
              serverInfo: { name: "muse", version: "1.0.2" },
              schema: this.initSchema,
              ...(this.grantedCapabilities
                ? { grantedCapabilities: this.grantedCapabilities }
                : {}),
            },
          }),
        );
      }
    } else if (method === "model/list") {
      const result = this.catalogForList();
      queueMicrotask(() => this.deliver({ jsonrpc: "2.0", id, result }));
    } else if (method === "permissionProfile/list") {
      queueMicrotask(() =>
        this.deliver({
          jsonrpc: "2.0",
          id,
          result: { profiles: this.permissionProfiles },
        }),
      );
    }
    // `initialized` and anything else need no answer.
  }

  dispose(): void {}
}

const LIVE_CATALOG = {
  models: [
    {
      modelId: "muse-spark-1.3",
      displayLabel: "Muse Spark 1.3",
      contextLimit: 1_048_576,
      cost: null,
      description: null,
      isActive: false,
      isDefault: true,
      providerId: "meta",
      releaseDate: "2026-09-02",
      profileId: null,
    },
    {
      modelId: "muse-spark-1.3-contributor",
      displayLabel: "Muse Spark 1.3 Contributor",
      contextLimit: 1_048_576,
      cost: null,
      description: null,
      isActive: false,
      isDefault: false,
      providerId: "meta",
      releaseDate: "2026-09-02",
      profileId: null,
    },
  ],
  profileId: null,
  providerId: "meta",
  source: "providerCatalog",
};

const location = { kind: "posix", path: "/tmp/proj" } as ProjectLocation;

function spawnHostFor(
  catalog: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>,
  failHandshake = false,
) {
  const host = new ScriptedServeHost(catalog, failHandshake);
  const calls: Array<{ args: unknown }> = [];
  const spawnHost = async (...args: unknown[]) => {
    calls.push({ args });
    return { child: { pid: 4242, kill: terminate } as never, transport: host };
  };
  return { host, calls, spawnHost };
}

function emberRefreshScript(): ReadonlyArray<Record<string, unknown>> {
  const ember = (modelId: string, isDefault = false) => ({
    ...LIVE_CATALOG.models[0],
    modelId,
    displayLabel: modelId,
    isDefault,
  });
  const cached = {
    ...LIVE_CATALOG,
    models: [ember("muse-spark-1.3", true), ember("muse-ember-1.0")],
  };
  const refreshed = {
    ...LIVE_CATALOG,
    models: [ember("muse-spark-1.3", true), ember("muse-ember-1.1"), ember("muse-ember-1.0")],
  };
  return [cached, cached, cached, cached, cached, cached, cached, cached, refreshed];
}

describe("probeMuseModelCatalog", () => {
  it("maps the live catalog and passes serve args through", async () => {
    const { host, calls, spawnHost } = spawnHostFor(LIVE_CATALOG);
    host.permissionProfiles = [{ profileId: ":read-only", available: false }];
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      probeEnv: { MUSE_NO_AUTO_UPDATE: "1" },
      settleMs: 0,
      catalogCacheDir: null,
      refreshWindowMs: 20,
      spawnHost: spawnHost as never,
    });
    expect(result).toEqual({
      models: [
        { id: "muse-spark-1.3", label: "Muse Spark 1.3", contextLimit: 1_048_576, isDefault: true },
        {
          id: "muse-spark-1.3-contributor",
          label: "Muse Spark 1.3 Contributor",
          contextLimit: 1_048_576,
          isDefault: false,
        },
      ],
      source: "providerCatalog",
      providerId: "meta",
      profileId: null,
      sessionMcpSupported: false,
      readOnlyPermissionProfile: ":read-only",
    });
    // Spawned the ephemeral trusted host with the resolved binary + probe env.
    const [spawnLocation, spawnOptions] = calls[0]!.args as [
      ProjectLocation,
      Record<string, unknown>,
    ];
    expect(spawnLocation).toEqual(location);
    expect(spawnOptions).toMatchObject({
      executablePath: "/usr/bin/muse",
      extraEnv: { MUSE_NO_AUTO_UPDATE: "1" },
      serveArgs: ["serve", "--no-session-log", "--trust-workspace"],
    });
    // Handshake, then repeated lists through the refresh window so a stale
    // cached snapshot cannot stick.
    const methods = host.written.map((frame) => ("method" in frame ? frame.method : "<response>"));
    expect(methods.slice(0, 3)).toEqual(["initialize", "initialized", "model/list"]);
    expect(methods.at(-1)).toBe("permissionProfile/list");
    expect(methods.filter((method) => method === "model/list").length).toBeGreaterThan(2);
    expect(host.written[0]).toMatchObject({
      params: {
        capabilities: { experimentalApi: true, requestedCapabilities: ["sessionMcp"] },
      },
    });
  });

  it.each([{ grants: ["sessionMcp"] }, { grants: [] }, { grants: undefined }])(
    "records granted session MCP support even with an empty model catalog (%s)",
    async ({ grants }) => {
      const host = new ScriptedServeHost(
        { ...LIVE_CATALOG, models: [] },
        false,
        { fingerprint: MSP_SCHEMA_FINGERPRINT, version: MSP_SCHEMA_VERSION },
        false,
        grants,
      );
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 0,
        catalogCacheDir: null,
        spawnHost: (async () => ({
          child: { pid: 4242, kill: terminate } as never,
          transport: host,
        })) as never,
      });
      expect(result?.models).toEqual([]);
      expect(result?.sessionMcpSupported).toBe(grants?.includes("sessionMcp") ?? false);
    },
  );

  it("keeps listing until the provider catalog grows past the stale cache", async () => {
    const stale = {
      ...LIVE_CATALOG,
      models: [
        {
          ...LIVE_CATALOG.models[0],
          modelId: "muse-spark-1.2",
          displayLabel: "Muse Spark 1.2",
          isDefault: false,
        },
        {
          ...LIVE_CATALOG.models[1],
          modelId: "muse-spark-1.2-contributor",
          displayLabel: "Muse Spark 1.2 Contributor",
        },
      ],
    };
    const { host, spawnHost } = spawnHostFor([stale, LIVE_CATALOG, LIVE_CATALOG]);
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      spawnHost: spawnHost as never,
    });
    expect(result?.models.map((model) => model.id)).toEqual([
      "muse-spark-1.3",
      "muse-spark-1.3-contributor",
    ]);
    expect(
      host.written.filter((frame) => frame.msp === "request" && frame.method === "model/list"),
    ).toHaveLength(3);
  });

  it("adopts a refreshed catalog that lands after the cached snapshot repeats", async () => {
    const ember = (modelId: string, isDefault = false) => ({
      ...LIVE_CATALOG.models[0],
      modelId,
      displayLabel: modelId,
      isDefault,
    });
    const cached = {
      ...LIVE_CATALOG,
      models: [ember("muse-spark-1.3", true), ember("muse-ember-1.0")],
    };
    const refreshed = {
      ...LIVE_CATALOG,
      models: [ember("muse-spark-1.3", true), ember("muse-ember-1.1"), ember("muse-ember-1.0")],
    };
    // Muse 1.4.x serves the cache for several reads before the network catalog lands.
    const { host, spawnHost } = spawnHostFor([cached, cached, cached, cached, cached, refreshed]);
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      refreshWindowMs: 2_000,
      spawnHost: spawnHost as never,
    });
    expect(result?.models.map((model) => model.id)).toEqual([
      "muse-spark-1.3",
      "muse-ember-1.1",
      "muse-ember-1.0",
    ]);
    // Returned once the refreshed rows held for one interval, not at the window end.
    expect(
      host.written.filter((frame) => frame.msp === "request" && frame.method === "model/list"),
    ).toHaveLength(7);
  });

  it("adopts a refresh that changes row details but not model ids", async () => {
    const updated = {
      ...LIVE_CATALOG,
      models: [{ ...LIVE_CATALOG.models[0], contextLimit: 2_097_152 }, LIVE_CATALOG.models[1]],
    };
    const { spawnHost } = spawnHostFor([LIVE_CATALOG, LIVE_CATALOG, updated]);
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      refreshWindowMs: 2_000,
      spawnHost: spawnHost as never,
    });
    expect(result?.models[0]).toMatchObject({ id: "muse-spark-1.3", contextLimit: 2_097_152 });
  });

  it("keeps the cached catalog when nothing changes within the refresh window", async () => {
    const { host, spawnHost } = spawnHostFor(LIVE_CATALOG);
    const started = Date.now();
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      refreshWindowMs: 30,
      spawnHost: spawnHost as never,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(result?.models.map((model) => model.id)).toEqual([
      "muse-spark-1.3",
      "muse-spark-1.3-contributor",
    ]);
    expect(
      host.written.filter((frame) => frame.msp === "request" && frame.method === "model/list")
        .length,
    ).toBeGreaterThan(2);
  });

  it("extends past the refresh window until Muse's cache refresh lands", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "muse-probe-cache-"));
    try {
      const { spawnHost } = spawnHostFor(emberRefreshScript());
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 10,
        refreshWindowMs: 20,
        extendedRefreshWindowMs: 2_000,
        catalogCacheDir: cacheDir,
        spawnHost: spawnHost as never,
      });
      expect(result?.models.map((model) => model.id)).toContain("muse-ember-1.1");
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("does not extend when the window passes with refreshing disabled", async () => {
    const { spawnHost } = spawnHostFor(emberRefreshScript());
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 10,
      refreshWindowMs: 20,
      extendedRefreshWindowMs: 2_000,
      catalogCacheDir: null,
      spawnHost: spawnHost as never,
    });
    expect(result?.models.map((model) => model.id)).toEqual(["muse-spark-1.3", "muse-ember-1.0"]);
  });

  it("does not extend for a bundled catalog that never refreshes", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "muse-probe-cache-"));
    try {
      const { spawnHost } = spawnHostFor({ ...LIVE_CATALOG, source: "bundledCatalog" });
      const started = Date.now();
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 10,
        refreshWindowMs: 20,
        extendedRefreshWindowMs: 5_000,
        catalogCacheDir: cacheDir,
        spawnHost: spawnHost as never,
      });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(result?.source).toBe("bundledCatalog");
      expect(result?.models.map((model) => model.id)).toEqual([
        "muse-spark-1.3",
        "muse-spark-1.3-contributor",
      ]);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("stops at the window when Muse already rewrote its cache", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "muse-probe-cache-"));
    try {
      const freshJson = join(cacheDir, "x.json");
      await writeFile(freshJson, "{}");
      await utimes(freshJson, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      const { spawnHost } = spawnHostFor(LIVE_CATALOG);
      const started = Date.now();
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 10,
        refreshWindowMs: 20,
        extendedRefreshWindowMs: 5_000,
        catalogCacheDir: cacheDir,
        spawnHost: spawnHost as never,
      });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(result?.models.map((model) => model.id)).toEqual([
        "muse-spark-1.3",
        "muse-spark-1.3-contributor",
      ]);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("stops waiting shortly after the cache write lands during the extension", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "muse-probe-cache-"));
    try {
      const writer = setTimeout(() => {
        void (async () => {
          const landedJson = join(cacheDir, "x.json");
          await writeFile(landedJson, "{}");
          await utimes(landedJson, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
        })().catch(() => undefined);
      }, 100);
      const started = Date.now();
      try {
        const { spawnHost } = spawnHostFor(LIVE_CATALOG);
        const result = await probeMuseModelCatalog(location, {
          executablePath: "/usr/bin/muse",
          settleMs: 10,
          refreshWindowMs: 20,
          extendedRefreshWindowMs: 5_000,
          catalogCacheDir: cacheDir,
          spawnHost: spawnHost as never,
        });
        expect(Date.now() - started).toBeLessThan(1_500);
        expect(result?.models.map((model) => model.id)).toEqual([
          "muse-spark-1.3",
          "muse-spark-1.3-contributor",
        ]);
      } finally {
        clearTimeout(writer);
      }
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("ignores json-less or older cache files", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "muse-probe-cache-"));
    try {
      await writeFile(join(cacheDir, "notes.txt"), "not json");
      const oldJson = join(cacheDir, "old.json");
      await writeFile(oldJson, "{}");
      const hourAgo = new Date(Date.now() - 3_600_000);
      await utimes(oldJson, hourAgo, hourAgo);
      const { spawnHost } = spawnHostFor(LIVE_CATALOG);
      const started = Date.now();
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 10,
        refreshWindowMs: 20,
        extendedRefreshWindowMs: 300,
        catalogCacheDir: cacheDir,
        spawnHost: spawnHost as never,
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(result?.models.map((model) => model.id)).toEqual([
        "muse-spark-1.3",
        "muse-spark-1.3-contributor",
      ]);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("keeps the catalog when the probe timeout budget is shorter than the refresh window", async () => {
    const { spawnHost } = spawnHostFor(LIVE_CATALOG);
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      timeoutMs: 300,
      refreshWindowMs: 5_000,
      extendedRefreshWindowMs: 5_000,
      spawnHost: spawnHost as never,
    });
    expect(result?.models.map((model) => model.id)).toEqual([
      "muse-spark-1.3",
      "muse-spark-1.3-contributor",
    ]);
  });

  it("ignores a transient empty snapshot during the refresh window", async () => {
    const empty = { ...LIVE_CATALOG, models: [] };
    const { spawnHost } = spawnHostFor([LIVE_CATALOG, empty, LIVE_CATALOG]);
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      refreshWindowMs: 20,
      catalogCacheDir: null,
      spawnHost: spawnHost as never,
    });
    expect(result?.models.map((model) => model.id)).toEqual([
      "muse-spark-1.3",
      "muse-spark-1.3-contributor",
    ]);
  });

  it("stops reading the catalog when aborted during the refresh window", async () => {
    const { spawnHost } = spawnHostFor(LIVE_CATALOG);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    await expect(
      probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 0,
        catalogCacheDir: null,
        refreshWindowMs: 5_000,
        signal: controller.signal,
        spawnHost: spawnHost as never,
      }),
    ).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("retains per-model effort metadata from the current host", async () => {
    const { spawnHost } = spawnHostFor({
      ...LIVE_CATALOG,
      models: [
        {
          ...LIVE_CATALOG.models[0],
          modelId: "muse-wonder-1.0",
          displayLabel: "muse-wonder-1.0",
          variants: ["low", "high", "max"],
          defaultReasoningEffort: "high",
        },
      ],
    });
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      refreshWindowMs: 20,
      spawnHost: spawnHost as never,
    });
    expect(result?.models[0]).toMatchObject({
      id: "muse-wonder-1.0",
      efforts: ["low", "high", "max"],
      defaultEffort: "high",
    });
  });

  it("returns empty catalogs (caller decides the fallback)", async () => {
    const { host, spawnHost } = spawnHostFor({
      models: [],
      profileId: "tbh",
      providerId: "meta",
      source: "bundledCatalog",
    });
    const result = await probeMuseModelCatalog(location, {
      executablePath: "/usr/bin/muse",
      settleMs: 0,
      catalogCacheDir: null,
      spawnHost: spawnHost as never,
    });
    expect(result?.models).toEqual([]);
    expect(result?.source).toBe("bundledCatalog");
    expect(
      host.written.filter((frame) => frame.msp === "request" && frame.method === "model/list"),
    ).toHaveLength(1);
  });

  it("resolves undefined when the handshake fails or spawn throws", async () => {
    const failing = spawnHostFor(LIVE_CATALOG, true);
    await expect(
      probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        spawnHost: failing.spawnHost as never,
      }),
    ).resolves.toBeUndefined();

    const throwing = async () => {
      throw new Error("spawn ENOENT");
    };
    await expect(
      probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        spawnHost: throwing as never,
      }),
    ).resolves.toBeUndefined();
  });

  it("never spawns when already aborted", async () => {
    const { calls, spawnHost } = spawnHostFor(LIVE_CATALOG);
    const controller = new AbortController();
    controller.abort();
    await expect(
      probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        signal: controller.signal,
        spawnHost: spawnHost as never,
      }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("warns on schema drift but still returns the catalog", async () => {
    const host = new ScriptedServeHost(LIVE_CATALOG, false, {
      fingerprint: "sha256:drifted",
      version: MSP_SCHEMA_VERSION,
      compatibilityEpoch: 0,
    });
    const spawnHost = (async () => ({
      child: { pid: 4242, kill: terminate } as never,
      transport: host,
    })) as never;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 0,
        catalogCacheDir: null,
        refreshWindowMs: 20,
        spawnHost,
      });
      expect(result?.models).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("MSP schema drift"));
    } finally {
      warn.mockRestore();
    }
  });

  it("accepts the explicitly reviewed 1.4.28 additive schema without warning", async () => {
    const reviewed = MSP_TESTED_COMPATIBLE_SCHEMAS[1];
    const host = new ScriptedServeHost(LIVE_CATALOG, false, {
      fingerprint: reviewed.fingerprint,
      version: reviewed.version,
      compatibilityEpoch: reviewed.compatibilityEpoch,
    });
    const spawnHost = (async () => ({
      child: { pid: 4242, kill: terminate } as never,
      transport: host,
    })) as never;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 0,
        catalogCacheDir: null,
        refreshWindowMs: 20,
        spawnHost,
      });
      expect(result?.models).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("still warns when a reviewed fingerprint reports a different compatibility epoch", async () => {
    const host = new ScriptedServeHost(LIVE_CATALOG, false, {
      fingerprint: MSP_SCHEMA_FINGERPRINT,
      version: MSP_SCHEMA_VERSION,
      compatibilityEpoch: 1,
    });
    const spawnHost = (async () => ({
      child: { pid: 4242, kill: terminate } as never,
      transport: host,
    })) as never;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        settleMs: 0,
        catalogCacheDir: null,
        refreshWindowMs: 20,
        spawnHost,
      });
      expect(result?.models).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("epoch 1"));
    } finally {
      warn.mockRestore();
    }
  });

  it("tears the host down on timeout", async () => {
    terminate.mockClear();
    const host = new ScriptedServeHost(LIVE_CATALOG, false, undefined, true);
    const spawnHost = (async () => ({
      child: { pid: 4242, kill: terminate } as never,
      transport: host,
    })) as never;
    await expect(
      probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        timeoutMs: 100,
        spawnHost,
      }),
    ).resolves.toBeUndefined();
    expect(terminate).toHaveBeenCalled();
  });

  it("tears the host down on mid-flight abort", async () => {
    terminate.mockClear();
    const host = new ScriptedServeHost(LIVE_CATALOG, false, undefined, true);
    const spawnHost = (async () => ({
      child: { pid: 4242, kill: terminate } as never,
      transport: host,
    })) as never;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await expect(
      probeMuseModelCatalog(location, {
        executablePath: "/usr/bin/muse",
        timeoutMs: 5_000,
        signal: controller.signal,
        spawnHost,
      }),
    ).resolves.toBeUndefined();
    expect(terminate).toHaveBeenCalled();
  });
});
