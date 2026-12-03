import { STATUS_CACHE_VERSION } from "@/shared/agentStatusCache";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus } from "@/shared/contracts";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import type { AgentAdapter } from "../agents/base";
import { detectWslAgentStatuses, SupervisorRuntime } from "../supervisorRuntime";

const tempDirs: string[] = [];
const runtimesToDispose: SupervisorRuntime[] = [];
const poracodeDataDirBeforeTests = process.env.PORACODE_DATA_DIR;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "poracode-runtime-status-"));
  tempDirs.push(dir);
  return dir;
}

async function makeRuntime(
  emit: ConstructorParameters<typeof SupervisorRuntime>[0],
): Promise<SupervisorRuntime> {
  const runtime = new SupervisorRuntime(emit);
  runtimesToDispose.push(runtime);
  await runtime.whenReady();
  return runtime;
}

afterEach(async () => {
  for (const runtime of runtimesToDispose.splice(0)) {
    await runtime.disposeAsync();
  }
  if (poracodeDataDirBeforeTests === undefined) {
    delete process.env.PORACODE_DATA_DIR;
  } else {
    process.env.PORACODE_DATA_DIR = poracodeDataDirBeforeTests;
  }
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("agent status cache", () => {
  it("re-probes the previous built-in inventory after an upgrade", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(statusCachePath, JSON.stringify({ version: 64, windows: [], wsl: [] }));
    let service: {
      readCachedStatuses(): unknown;
    };
    service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
    expect(service.readCachedStatuses()).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it.each([40, 41, 47])(
    "invalidates v%i catalogs that omitted confirmed empty effort ladders",
    async (version) => {
      const dataDir = makeTempDir();
      process.env.PORACODE_DATA_DIR = dataDir;
      const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
      mkdirSync(cacheDir, { recursive: true });
      const snapshot = {
        windows: [
          {
            kind: "example",
            label: "Example",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [{ id: "plain", label: "Plain" }],
              efforts: ["high"],
              modelEfforts: {},
              modes: ["agent"],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "server",
              presentationMode: "gui",
              settingDefs: [],
            },
          },
        ],
        wsl: [],
      };
      let service: {
        readCachedStatuses(distros: string[]): unknown;
      };
      // This missing per-model key is valid data: only its old producer version
      // identifies the catalog that needs re-probing after integration.
      writeFileSync(
        statusCachePath,
        JSON.stringify({ ...snapshot, version: STATUS_CACHE_VERSION }),
      );
      service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
      expect(service.readCachedStatuses([])).toMatchObject({
        fromCache: true,
        windows: snapshot.windows,
      });
      writeFileSync(statusCachePath, JSON.stringify({ ...snapshot, version }));
      service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
      expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
    },
  );

  it("invalidates the previous negotiated-control inventory", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    const snapshot = {
      windows: [
        {
          kind: "example",
          label: "Example",
          installed: true,
          authState: "authenticated",
          capabilities: {
            models: [{ id: "model-a", label: "Model A" }],
            efforts: ["high"],
            modelEfforts: { "model-a": [] },
            modes: ["agent"],
            approvalPolicies: [],
            sandboxModes: [],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: "server",
            presentationMode: "gui",
            settingDefs: [],
          },
        },
      ],
      wsl: [],
    };
    let service: {
      readCachedStatuses: (distros: readonly string[]) => {
        windows: AgentStatus[];
        fromCache: boolean;
      };
    };
    // The fixture is valid today; invalidation depends on its version, not parsing.
    writeFileSync(statusCachePath, JSON.stringify({ ...snapshot, version: STATUS_CACHE_VERSION }));
    service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
    expect(service.readCachedStatuses([])).toMatchObject({
      fromCache: true,
      windows: snapshot.windows,
    });
    writeFileSync(statusCachePath, JSON.stringify({ ...snapshot, version: 42 }));
    service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
    expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v43 caches holding the raw flat composite inventory and legacy composite Fast declaration", async () => {
    // Family-relation projection derives from fresh capability data and no
    // longer declares composite Fast on the raw capability path. A v43 cache
    // still carries the flat composite rows — one row per encoded tuple
    // (628 entries in the captured inventory) — plus the legacy composite
    // Fast declaration, so it must re-probe instead of hydrating as current.
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    const staleStatus = {
      kind: "example",
      label: "Example",
      installed: true,
      authState: "authenticated",
      capabilities: {
        models: [
          { id: "regular-a", label: "Regular A" },
          { id: "pair-a-medium-fast-b-high", label: "Pair A Medium + B High" },
          { id: "pair-a-high-b-high", label: "Pair A High + B High" },
          { id: "pair-a-medium-fast-b-low", label: "Pair A Medium + B Low" },
        ],
        fastModels: ["pair-a-medium-fast-b-high", "pair-a-medium-fast-b-low"],
        efforts: ["medium", "high"],
        modelEfforts: {},
        modes: ["agent"],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "terminal",
        presentationMode: "terminal",
        settingDefs: [],
      },
    };
    let service: {
      readCachedStatuses: (distros: readonly string[]) => {
        windows: AgentStatus[];
        fromCache: boolean;
      };
    };
    // The fixture is valid today; invalidation depends on its version, not parsing.
    writeFileSync(
      statusCachePath,
      JSON.stringify({ windows: [staleStatus], wsl: [], version: STATUS_CACHE_VERSION }),
    );
    service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
    expect(service.readCachedStatuses([])).toMatchObject({
      fromCache: true,
      windows: [staleStatus],
    });
    writeFileSync(
      statusCachePath,
      JSON.stringify({ windows: [staleStatus], wsl: [], version: 43 }),
    );
    service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
    expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it.each([44, 45, 46])(
    "invalidates v%s fallback inventories before surface-scoped family intent refresh",
    async (version) => {
      const dataDir = makeTempDir();
      process.env.PORACODE_DATA_DIR = dataDir;
      const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
      mkdirSync(cacheDir, { recursive: true });
      const models = [{ id: "pair-one", label: "Pair One" }];
      const relation = {
        model: "pair-one",
        label: "Pair",
        selectors: [
          {
            id: "mate",
            labelKey: "modelSelection.sidekick",
            options: [{ id: "one", label: "One" }],
          },
        ],
        bindings: { effort: "model", fast: "model" },
        members: [
          { model: "pair-one", selections: { mate: "one" }, effort: "medium", fast: false },
        ],
      };
      const staleStatus = {
        kind: "example",
        label: "Example",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models,
          efforts: [],
          modelEfforts: {},
          modes: [],
          approvalPolicies: [],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "terminal",
          presentationMode: "terminal",
          settingDefs: [],
          modelFamilies: [relation],
          presentationCapabilities: {
            gui: { models, efforts: ["low", "high"], modelFamilies: [relation] },
          },
        },
      };
      let service: {
        readCachedStatuses: (distros: readonly string[]) => {
          windows: AgentStatus[];
          fromCache: boolean;
        };
      };
      writeFileSync(
        statusCachePath,
        JSON.stringify({ windows: [staleStatus], wsl: [], version: STATUS_CACHE_VERSION }),
      );
      service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
      expect(service.readCachedStatuses([])).toMatchObject({
        fromCache: true,
        windows: [staleStatus],
      });
      writeFileSync(statusCachePath, JSON.stringify({ windows: [staleStatus], wsl: [], version }));
      service = (await makeRuntime(() => {})).agentStatusService as unknown as typeof service;
      expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
    },
  );

  it("invalidates v37 snapshots before derived model capability refresh", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 37,
        windows: [
          {
            kind: "example",
            installed: true,
            capabilities: {
              models: [
                { id: "standard", label: "Standard" },
                { id: "accelerated", label: "Accelerated" },
              ],
            },
          },
        ],
        wsl: [],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const service = runtime.agentStatusService as unknown as {
      readCachedStatuses(distros: string[]): unknown;
    };
    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
  });
  it("invalidates v32 snapshots so connected accounts and credentials are re-probed", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 32,
        // Cached before OpenCode 2 reported its connected AI providers: the
        // settings panel would show "no providers connected" until a refresh.
        windows: [{ kind: "example", installed: true, authState: "authenticated" }],
        wsl: [],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const service = runtime.agentStatusService as unknown as {
      readCachedStatuses(distros: string[]): unknown;
    };
    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it.each([
    32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55,
    56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66,
  ])("invalidates pre-integration v%i status snapshots", async (version) => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version,
        windows: [{ kind: "example", installed: true, capabilities: {} }],
        wsl: [],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const service = runtime.agentStatusService as unknown as {
      readCachedStatuses(distros: string[]): unknown;
    };
    expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v33 snapshots so skill invocations are re-probed", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 33,
        // Cached while a provider still sent its skills as a sentence, which
        // cannot start a skill the model is not allowed to invoke.
        windows: [
          {
            kind: "example",
            installed: true,
            capabilities: {
              slashCommands: [
                {
                  id: "review",
                  label: "review",
                  section: "skills",
                  skillName: "review",
                  skillInvocation: "Use the review skill.",
                  skillProvider: "Example",
                  skillScope: "global",
                },
              ],
            },
          },
        ],
        wsl: [],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const service = runtime.agentStatusService as unknown as {
      readCachedStatuses(distros: string[]): unknown;
    };
    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(service.readCachedStatuses([])).toEqual({ windows: [], wsl: [], fromCache: false });
  });
  it("invalidates v11 caches produced before successful ACP sessions established auth", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 11,
        windows: [
          {
            kind: "acp-generic:example",
            label: "Example ACP",
            installed: true,
            authState: "missing",
            authMethods: [{ id: "login", name: "Login" }],
            capabilities: { models: [] },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v9 caches produced without the Grok login-shell environment", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 9,
        windows: [
          {
            kind: "grok",
            label: "Grok Build",
            installed: true,
            authState: "authenticated",
            capabilities: { models: [] },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v13 caches whose terminal auth methods lack baseSpawnEnv-derived env", async () => {
    // Pre-v14 statuses assembled terminal auth methods WITHOUT the provider's
    // baseSpawnEnv (antigravity's `AGY_CLI_DISABLE_AUTO_UPDATE` did not exist
    // on the method). Serving that stale status would build the `agy` login
    // command without the opt-out — the stray-updater window the v14
    // derivation exists to prevent.
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 13,
        windows: [
          {
            kind: "antigravity",
            label: "Antigravity",
            installed: true,
            authState: "missing",
            authMethods: [{ id: "antigravity-login", name: "Antigravity login", type: "terminal" }],
            capabilities: { models: [] },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v14 caches produced before ACP thinking capabilities", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 14,
        windows: [
          {
            kind: "qwen",
            label: "Qwen Code",
            installed: true,
            authState: "authenticated",
            capabilities: { models: [{ id: "qwen3.7-plus", label: "Qwen3.7 Plus" }] },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v17 caches that grouped Cursor Grok under Other models", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 17,
        windows: [
          {
            kind: "cursor",
            label: "Cursor",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [{ id: "grok-4.6", label: "Cursor Grok 4.6" }],
              modelSubProvider: { "grok-4.6": "other" },
            },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v18 caches holding Command Code's curated fallback models", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 18,
        windows: [
          {
            kind: "commandcode",
            label: "Command Code",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [
                { id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro" },
                { id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash" },
              ],
              modelEfforts: { "deepseek/deepseek-v4-flash": ["high", "max"] },
              defaultEffort: "high",
            },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v19 caches probed under kind-global agent settings", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "poracode-cache-"));
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 19,
        windows: [
          {
            kind: "cursor",
            label: "Cursor",
            installed: true,
            authState: "authenticated",
            capabilities: { models: [] },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    // Detection now resolves per-machine agent-setting overrides
    // (machineSettings), so pre-v20 statuses must be re-probed.
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v20 terminal-only Antigravity caches", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 20,
        windows: [
          {
            kind: "antigravity",
            label: "Antigravity",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [{ id: "auto", label: "Auto" }],
              presentationModes: ["terminal"],
            },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v22 native terminal-only Muse statuses", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 22,
        windows: [
          {
            kind: "muse",
            label: "Muse Code",
            installed: false,
            capabilities: { presentationModes: ["terminal"] },
            envKind: "windows",
          },
        ],
        wsl: [
          {
            kind: "muse",
            label: "Muse Code",
            installed: true,
            authState: "authenticated",
            capabilities: { presentationModes: ["terminal"] },
            envKind: "wsl",
            wslDistro: "Ubuntu",
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses(["Ubuntu"]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v35 Muse statuses cached under WSL-routed Windows detection", async () => {
    // Pre-v36 detection routed native Windows projects into WSL for Muse, so
    // the Windows status always reported `installed: false`. v36 probes the
    // Windows host natively; the stale negative must be re-probed.
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 35,
        windows: [
          {
            kind: "muse",
            label: "Muse Code",
            installed: false,
            authState: "missing",
            capabilities: { presentationModes: ["terminal", "gui"] },
            envKind: "windows",
          },
        ],
        wsl: [
          {
            kind: "muse",
            label: "Muse Code",
            installed: true,
            authState: "authenticated",
            capabilities: { presentationModes: ["terminal", "gui"] },
            envKind: "wsl",
            wslDistro: "Ubuntu",
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses(["Ubuntu"]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v38 Muse statuses cached without thread title commands", async () => {
    // Pre-v39 statuses lack `threadTitleCommands`, so a cached Muse status
    // would keep titling `/goal <objective>` threads from the raw command.
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 38,
        windows: [
          {
            kind: "muse",
            label: "Muse Code",
            installed: true,
            authState: "authenticated",
            capabilities: { presentationModes: ["terminal", "gui"] },
            envKind: "windows",
          },
        ],
        wsl: [],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v69 Claude statuses cached with 1M as the default window", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 69,
        windows: [
          {
            kind: "claude",
            label: "Claude Code",
            installed: true,
            authState: "authenticated",
            capabilities: {
              presentationModes: ["terminal", "gui"],
              modelContextSizes: { "claude-opus-5": ["1m", "400k"] },
            },
            envKind: "windows",
          },
        ],
        wsl: [],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it.each(["claude:z-ai", "claude"])(
    "invalidates v82 %s statuses cached without a working window for a [1m] picker model",
    async (kind) => {
      const dataDir = makeTempDir();
      process.env.PORACODE_DATA_DIR = dataDir;
      const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(
        statusCachePath,
        JSON.stringify({
          version: 82,
          windows: [
            {
              kind,
              label: "Claude Z.AI",
              installed: true,
              authState: "authenticated",
              // What v82 published for a picker-only `glm-5.4[1m]`: listed as a
              // model with no context window, so every thread defaulted to 200k.
              capabilities: {
                presentationModes: ["terminal", "gui"],
                models: [{ id: "glm-5.4[1m]", label: "GLM 5.4" }],
                modelContextSizes: { "claude-opus-5": ["400k", "1m"] },
              },
              envKind: "windows",
            },
            // A provider whose policy accepts v82 keeps its row.
            {
              kind: "kimi",
              label: "Kimi",
              installed: true,
              authState: "authenticated",
              capabilities: { models: [] },
              envKind: "windows",
            },
          ],
          wsl: [],
        }),
      );

      const runtime = await makeRuntime(() => {});
      const cached = (
        runtime.agentStatusService as unknown as {
          readCachedStatuses: (wslDistros: readonly string[]) => {
            windows: AgentStatus[];
            wsl: AgentStatus[];
            fromCache: boolean;
          };
        }
      ).readCachedStatuses([]);

      expect(STATUS_CACHE_VERSION).toBe(88);
      expect(cached).toEqual({
        windows: [expect.objectContaining({ kind: "kimi" })],
        wsl: [],
        fromCache: false,
      });
    },
  );

  it("invalidates v68 Devin statuses cached without thread title commands", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 68,
        windows: [
          {
            kind: "devin",
            label: "Devin",
            installed: true,
            authState: "authenticated",
            capabilities: { presentationModes: ["terminal", "gui"] },
            envKind: "windows",
          },
        ],
        wsl: [],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v59 Muse statuses cached without launch MCP scope", async () => {
    // Pre-v60 statuses declared `mcpScope: none` for Muse, so a cached
    // status would keep hiding its MCP toggles after launch MCP wiring.
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 59,
        windows: [
          {
            kind: "muse",
            label: "Muse Code",
            installed: true,
            authState: "authenticated",
            capabilities: {
              presentationModes: ["terminal", "gui"],
              mcpScope: { terminal: "none", gui: "none" },
            },
            envKind: "windows",
          },
        ],
        wsl: [],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v36 Cursor ACP statuses cached before parameterized picker", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 36,
        windows: [
          {
            kind: "cursor",
            label: "Cursor",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [{ id: "gpt-5.5[context=272k,reasoning=medium]", label: "GPT-5.5" }],
              presentationModes: ["terminal", "gui"],
            },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v23 ACP labels in both native and WSL caches", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    const staleStatus = {
      kind: "acp-generic:example",
      label: "Example ACP",
      installed: true,
      capabilities: { models: [{ id: "gemini-2.5-pro", label: "2.5 Pro" }] },
    };
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 23,
        windows: [{ ...staleStatus, envKind: "windows" }],
        wsl: [{ ...staleStatus, envKind: "wsl", wslDistro: "Ubuntu" }],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (distros: readonly string[]) => unknown;
      }
    ).readCachedStatuses(["Ubuntu"]);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v24 terminal auth environments in native and WSL caches", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    const staleStatus = {
      kind: "acp-generic:example",
      label: "Example ACP",
      installed: true,
      authState: "missing",
      capabilities: { models: [] },
      authMethods: [
        { type: "terminal", id: "login", name: "Login", env: { DISABLE_AUTO_UPDATE: "1" } },
      ],
    };
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 24,
        windows: [{ ...staleStatus, envKind: "windows" }],
        wsl: [{ ...staleStatus, envKind: "wsl", envDistro: "Ubuntu" }],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (distros: readonly string[]) => unknown;
      }
    ).readCachedStatuses(["Ubuntu"]);
    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v33 caches carrying a Cursor SDK install derived from PATH", async () => {
    // Pre-v34 detection re-derived the SDK install location on every pass by
    // asking a package manager for its global root, so a cached
    // `sdk.installed: false` could describe an installation that was intact on
    // disk and merely unresolvable from that process. Serving it would keep the
    // tile red until something forced a re-probe; v34 re-probes once so the
    // resolved root is recorded instead.
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 33,
        windows: [
          {
            kind: "cursor",
            label: "Cursor",
            installed: true,
            authState: "authenticated",
            capabilities: { models: [] },
            runtimeVariants: {
              acp: { installed: true, presentationMode: "gui" },
              sdk: { installed: false, presentationMode: "gui", authState: "unknown" },
            },
          },
        ],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (distros: readonly string[]) => unknown;
      }
    ).readCachedStatuses([]);
    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v67 Claude statuses cached before the read-only one-shot workspace capability", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 67,
        windows: [
          {
            kind: "claude",
            label: "Claude Code",
            installed: true,
            authState: "authenticated",
            capabilities: { models: [] },
          },
        ],
        wsl: [],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (distros: readonly string[]) => unknown;
      }
    ).readCachedStatuses([]);
    expect(STATUS_CACHE_VERSION).toBe(88);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it("invalidates v74 Devin statuses before the catalog-backed Fusion relation", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;
    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: 74,
        windows: [
          {
            kind: "devin",
            label: "Devin",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [
                { id: "fusion-claude-opus-5-5-medium-sidekick-swe-2-medium", label: "Fusion" },
              ],
              modelFamilies: [],
            },
          },
        ],
        wsl: [],
      }),
    );
    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (distros: readonly string[]) => unknown;
      }
    ).readCachedStatuses([]);
    expect(cached).toEqual({ windows: [], wsl: [], fromCache: false });
  });

  it.each(["gemini", "gemini:work"])(
    "invalidates v80 %s observations across native and WSL while retaining unaffected providers",
    async (kind) => {
      const dataDir = makeTempDir();
      process.env.PORACODE_DATA_DIR = dataDir;
      const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
      mkdirSync(cacheDir, { recursive: true });
      const baseCaps = {
        models: [],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "terminal",
        presentationMode: "terminal",
        settingDefs: [],
      };
      const staleNative = {
        kind,
        label: "Gemini",
        installed: true,
        authState: "missing",
        capabilities: baseCaps,
        envKind: "windows",
      };
      // Kimi's policy (v79) still accepts v80; Claude's (v83) does not.
      const retainedNative = {
        kind: "kimi",
        label: "Kimi",
        installed: true,
        authState: "authenticated",
        capabilities: baseCaps,
        envKind: "windows",
      };
      const staleWsl = {
        kind,
        label: "Gemini",
        installed: true,
        authState: "missing",
        capabilities: baseCaps,
        envKind: "wsl",
        envDistro: "Ubuntu",
      };
      const retainedWsl = {
        kind: "kimi",
        label: "Kimi",
        installed: true,
        authState: "authenticated",
        capabilities: baseCaps,
        envKind: "wsl",
        envDistro: "Ubuntu",
      };
      writeFileSync(
        statusCachePath,
        JSON.stringify({
          version: 80,
          windows: [staleNative, retainedNative],
          wsl: [staleWsl, retainedWsl],
        }),
      );

      const runtime = await makeRuntime(() => {});
      const cached = (
        runtime.agentStatusService as unknown as {
          readCachedStatuses: (wslDistros: readonly string[]) => {
            windows: AgentStatus[];
            wsl: AgentStatus[];
            fromCache: boolean;
          };
        }
      ).readCachedStatuses(["Ubuntu"]);

      expect(STATUS_CACHE_VERSION).toBe(88);
      expect(cached.fromCache).toBe(false);
      expect(cached.windows.map((status) => status.kind)).toEqual(["kimi"]);
      expect(cached.wsl.map((status) => status.kind)).toEqual(["kimi"]);
    },
  );

  it.each(["antigravity", "antigravity:profile"])(
    "invalidates v86 %s statuses cached before synthetic Bypass Permissions and goal capabilities",
    async (kind) => {
      const dataDir = makeTempDir();
      process.env.PORACODE_DATA_DIR = dataDir;

      const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
      mkdirSync(cacheDir, { recursive: true });
      const baseCaps = {
        models: [],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [
          { id: "default", label: "Default" },
          { id: "accept-edits", label: "Accept edits" },
          { id: "auto", label: "Auto" },
        ],
        defaultApprovalPolicy: "default",
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "server",
        presentationMode: "gui",
        settingDefs: [],
      };
      writeFileSync(
        statusCachePath,
        JSON.stringify({
          version: 86,
          windows: [
            {
              kind,
              label: "Antigravity",
              installed: true,
              authState: "authenticated",
              capabilities: baseCaps,
              envKind: "windows",
            },
            {
              kind: "kimi",
              label: "Kimi",
              installed: true,
              authState: "authenticated",
              capabilities: baseCaps,
              envKind: "windows",
            },
          ],
          wsl: [
            {
              kind,
              label: "Antigravity",
              installed: true,
              authState: "authenticated",
              capabilities: baseCaps,
              envKind: "wsl",
              envDistro: "Ubuntu",
            },
            {
              kind: "kimi",
              label: "Kimi",
              installed: true,
              authState: "authenticated",
              capabilities: baseCaps,
              envKind: "wsl",
              envDistro: "Ubuntu",
            },
          ],
        }),
      );

      const runtime = await makeRuntime(() => {});
      const cached = (
        runtime.agentStatusService as unknown as {
          readCachedStatuses: (wslDistros: readonly string[]) => {
            windows: AgentStatus[];
            wsl: AgentStatus[];
            fromCache: boolean;
          };
        }
      ).readCachedStatuses(["Ubuntu"]);

      expect(STATUS_CACHE_VERSION).toBe(88);
      expect(cached.fromCache).toBe(false);
      expect(cached.windows.map((status) => status.kind)).toEqual(["kimi"]);
      expect(cached.wsl.map((status) => status.kind)).toEqual(["kimi"]);
    },
  );

  it("migrates stale cached settingDefs to current schema", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: STATUS_CACHE_VERSION,
        windows: [
          {
            kind: "claude",
            label: "Claude Code",
            installed: true,
            authState: "unknown",
            providerMetadata: {
              connectedProviders: [{ label: 123 }],
            },
            capabilities: {
              models: [{ id: "sonnet", label: "Sonnet" }],
              efforts: [],
              modelEfforts: {},
              modes: [],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "terminal",
              presentationMode: "terminal",
              settingDefs: [
                {
                  key: "legacy-toggle",
                  envVar: "CLAUDE_LEGACY_TOGGLE",
                  label: "Legacy toggle",
                  description: "Old format: no type, envVar string",
                  default: true,
                },
                {
                  key: "verbose-logging",
                  type: "toggle",
                  env: { CLAUDE_VERBOSE_LOGGING: "1" },
                  label: "Verbose logging",
                  description: "Already current format",
                  default: false,
                },
              ],
            },
          },
        ],
      }),
    );

    const emitted: unknown[] = [];
    const runtime = await makeRuntime((event) => {
      emitted.push(event);
    });

    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: unknown[];
          wsl: unknown[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(emitted).toEqual([]);
    expect(cached).toEqual({
      fromCache: true,
      windows: [
        {
          kind: "claude",
          label: "Claude Code",
          installed: true,
          authState: "unknown",
          update: {
            npm: "@anthropic-ai/claude-code",
            winget: "Anthropic.ClaudeCode",
            brew: "claude",
            builtIn: {
              binary: "claude",
              args: ["update"],
            },
          },
          capabilities: {
            models: [{ id: "sonnet", label: "Sonnet" }],
            efforts: [],
            modelEfforts: {},
            modes: [],
            approvalPolicies: [],
            sandboxModes: [],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: "terminal",
            presentationMode: "terminal",
            settingDefs: [
              {
                key: "legacy-toggle",
                type: "toggle",
                env: { CLAUDE_LEGACY_TOGGLE: "1" },
                label: "Legacy toggle",
                description: "Old format: no type, envVar string",
                default: true,
              },
              {
                key: "verbose-logging",
                type: "toggle",
                env: { CLAUDE_VERBOSE_LOGGING: "1" },
                label: "Verbose logging",
                description: "Already current format",
                default: false,
              },
            ],
            slashCommands: [
              {
                id: "goal",
                label: "goal — Set a goal — keep working until the condition is met",
                description: "Set a goal — keep working until the condition is met",
              },
            ],
          },
        },
      ],
      wsl: [],
    });
  });

  it("adds adapter default slash commands to stale cached statuses", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: STATUS_CACHE_VERSION,
        windows: [
          {
            kind: "codex",
            label: "Codex",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [{ id: "gpt-5.5", label: "5.5" }],
              efforts: ["low", "medium"],
              modelEfforts: {},
              modes: ["agent", "plan"],
              approvalPolicies: [],
              sandboxModes: [],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "terminal",
              presentationMode: "terminal",
              presentationModes: ["terminal", "gui"],
              settingDefs: [],
            },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached.windows[0]?.capabilities.slashCommands?.map((command) => command.id)).toEqual(
      expect.arrayContaining(["status", "model", "review", "compact", "permissions"]),
    );
  });

  it("round-trips runtime variants and session routing through the disk cache schema", async () => {
    const dataDir = makeTempDir();
    process.env.PORACODE_DATA_DIR = dataDir;

    const { cacheDir, statusCachePath } = resolvePoracodePaths(dataDir);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: STATUS_CACHE_VERSION,
        windows: [
          {
            kind: "grok",
            label: "Grok Build",
            installed: true,
            authState: "authenticated",
            capabilities: {},
            runtimeVariants: {
              sdk: {
                presentationMode: "gui",
                installed: false,
                authState: "unknown",
                authUsesProviderLogin: false,
                capabilities: {
                  models: [{ id: "sdk-model", label: "SDK Model" }],
                  liveInputMode: "server",
                  presentationMode: "gui",
                },
              },
            },
            sessionRuntimeRouting: {
              prefixes: { "sdk:": "sdk" },
              fallbackRuntime: "acp",
            },
          },
        ],
      }),
    );

    const runtime = await makeRuntime(() => {});
    const cached = (
      runtime.agentStatusService as unknown as {
        readCachedStatuses: (wslDistros: readonly string[]) => {
          windows: AgentStatus[];
          wsl: AgentStatus[];
          fromCache: boolean;
        };
      }
    ).readCachedStatuses([]);

    expect(cached.windows[0]?.runtimeVariants?.sdk).toMatchObject({
      presentationMode: "gui",
      installed: false,
      authState: "unknown",
      authUsesProviderLogin: false,
      capabilities: {
        models: [{ id: "sdk-model", label: "SDK Model" }],
        liveInputMode: "server",
        presentationMode: "gui",
        settingDefs: [],
      },
    });
    expect(cached.windows[0]?.sessionRuntimeRouting).toEqual({
      prefixes: { "sdk:": "sdk" },
      fallbackRuntime: "acp",
    });
  });
});

describe("detectWslAgentStatuses", () => {
  const capabilities: AgentStatus["capabilities"] = {
    models: [],
    efforts: [],
    modelEfforts: {},
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "terminal",
    settingDefs: [],
  };

  it("detects statuses for every adapter in every distro", async () => {
    const detectInstall = vi.fn<
      (ctx?: { envKind: "windows" | "wsl"; wslDistro?: string }) => Promise<{
        kind: "codex";
        label: string;
        installed: boolean;
        authState: "unknown";
        capabilities: {
          models: [];
          efforts: [];
          modelEfforts: {};
          modes: [];
          approvalPolicies: [];
          sandboxModes: [];
          supportsResume: true;
          supportsDirectInput: true;
          liveInputMode: "server";
          presentationMode: "terminal";
          settingDefs: [];
        };
      }>
    >(async (ctx?: { envKind: "windows" | "wsl"; wslDistro?: string }) => ({
      kind: "codex" as const,
      label: `Codex ${ctx?.wslDistro ?? "windows"}`,
      installed: ctx?.wslDistro === "Ubuntu",
      authState: "unknown" as const,
      capabilities: {
        models: [],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "server" as const,
        presentationMode: "terminal" as const,
        settingDefs: [],
      },
    }));

    const statuses = await detectWslAgentStatuses(
      [
        {
          kind: "codex",
          label: "Codex",
          capabilities: {
            models: [],
            efforts: [],
            modelEfforts: {},
            modes: [],
            approvalPolicies: [],
            sandboxModes: [],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: "server",
            presentationMode: "terminal",
            settingDefs: [],
          },
          detectInstall,
          buildLaunchArgv: vi
            .fn<() => { binary: string; args: string[] }>()
            .mockReturnValue({ binary: "codex", args: [] }),
          buildResumeArgv: vi
            .fn<() => { binary: string; args: string[] }>()
            .mockReturnValue({ binary: "codex", args: [] }),
          createInitialSessionRef: vi
            .fn<() => { providerSessionId: string; discoveredAt: string } | undefined>()
            .mockReturnValue(undefined),
        },
      ],
      ["Ubuntu", "Debian"],
    );

    expect(detectInstall).toHaveBeenCalledTimes(2);
    expect(detectInstall).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        envKind: "wsl",
        wslDistro: "Ubuntu",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(detectInstall).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        envKind: "wsl",
        wslDistro: "Debian",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(statuses).toEqual([
      expect.objectContaining({ envKind: "wsl", envDistro: "Ubuntu", installed: true }),
      expect.objectContaining({ envKind: "wsl", envDistro: "Debian", installed: false }),
    ]);
  });

  it("times out a stalled WSL adapter without blocking the status batch", async () => {
    vi.useFakeTimers();
    const stalledDetect = vi.fn<AgentAdapter["detectInstall"]>(
      () => new Promise<AgentStatus>(() => {}),
    );
    const readyDetect = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue({
      kind: "codex",
      label: "Codex",
      installed: true,
      authState: "authenticated",
      capabilities,
    });
    const onStatus = vi.fn<(status: AgentStatus) => void>();

    const statusesPromise = detectWslAgentStatuses(
      [
        {
          kind: "opencode",
          label: "OpenCode",
          capabilities,
          detectInstall: stalledDetect,
          buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
          buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
          createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(),
        } as AgentAdapter,
        {
          kind: "codex",
          label: "Codex",
          capabilities,
          detectInstall: readyDetect,
          buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
          buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
          createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(),
        } as AgentAdapter,
      ],
      ["Ubuntu"],
      undefined,
      onStatus,
    );

    await vi.advanceTimersByTimeAsync(60_000);

    const statuses = await statusesPromise;
    expect(statuses).toEqual([
      expect.objectContaining({
        kind: "opencode",
        envKind: "wsl",
        envDistro: "Ubuntu",
        installed: false,
      }),
      expect.objectContaining({
        kind: "codex",
        envKind: "wsl",
        envDistro: "Ubuntu",
        installed: true,
      }),
    ]);
    expect(onStatus).toHaveBeenCalledTimes(2);
  });
});
