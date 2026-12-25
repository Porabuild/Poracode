import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache } from "./agentStatusCache";

describe("decodeAgentStatusCache", () => {
  it.each([
    32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55,
    56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66,
  ])("invalidates pre-integration v%i status snapshots", (version) => {
    const cache = {
      version,
      windows: [{ kind: "example", installed: true, capabilities: {} }],
      wsl: [],
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v11 caches produced before successful ACP sessions established auth", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 11,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v9 caches produced without the Grok login-shell environment", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 9,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v13 caches whose terminal auth methods lack baseSpawnEnv-derived env", () => {
    // Pre-v14 statuses assembled terminal auth methods WITHOUT the provider's
    // baseSpawnEnv (antigravity's `AGY_CLI_DISABLE_AUTO_UPDATE` did not exist
    // on the method). Serving that stale status would build the `agy` login
    // command without the opt-out — the stray-updater window the v14
    // derivation exists to prevent.
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 13,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v14 caches produced before ACP thinking capabilities", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 14,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v17 caches that grouped Cursor Grok under Other models", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 17,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v18 caches holding Command Code's curated fallback models", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 18,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v19 caches probed under kind-global agent settings", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 19,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v20 terminal-only Antigravity caches", () => {
    const cache = {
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
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 20,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("invalidates v23 ACP labels in both native and WSL caches", () => {
    const staleStatus = {
      kind: "acp-generic:example",
      label: "Example ACP",
      installed: true,
      capabilities: { models: [{ id: "gemini-2.5-pro", label: "2.5 Pro" }] },
    };
    const cache = {
      version: 23,
      windows: [{ ...staleStatus, envKind: "windows" }],
      wsl: [{ ...staleStatus, envKind: "wsl", wslDistro: "Ubuntu" }],
    };
    expect(decodeAgentStatusCache(cache)).toEqual({
      state: "incompatible",
      version: 23,
      statuses: { windows: [], wsl: [], fromCache: false },
    });
  });

  it("re-probes v88 rows of providers that declare an Auto permission posture", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: {
        approvalPolicies: [
          { id: "default", label: "Default" },
          { id: "auto", label: "Auto" },
          { id: "bypassPermissions", label: "Bypass Permissions" },
        ],
        defaultApprovalPolicy: "auto",
      },
    });
    const decoded = decodeAgentStatusCache({
      version: 88,
      windows: [
        "claude",
        "codex",
        "factory",
        "qwen",
        "fx",
        "deepseek",
        "kimi:work",
        "qoder",
        "opencode",
        "unaffected",
      ].map(row),
      wsl: [],
    });
    expect(decoded.state).toBe("available");
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["unaffected"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });

  it("re-probes v89 Antigravity and Qoder rows that hide their Auto mode", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: {
        approvalPolicies: [
          { id: "default", label: "Default" },
          { id: "auto", label: "Auto" },
          { id: "never", label: "Trusted" },
        ],
        defaultApprovalPolicy: "never",
      },
    });
    const decoded = decodeAgentStatusCache({
      version: 89,
      windows: ["antigravity", "qoder", "qoder:work", "kimi", "opencode", "unaffected"].map(row),
      wsl: [],
    });
    expect(decoded.state).toBe("available");
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["unaffected"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });

  it("re-probes v90 rows of providers whose default posture moved to Trusted", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: {
        approvalPolicies: [
          { id: "default", label: "Default" },
          { id: "never", label: "Trusted" },
        ],
        defaultApprovalPolicy: "default",
      },
    });
    const decoded = decodeAgentStatusCache({
      version: 90,
      windows: [
        "claude",
        "codex",
        "codex:work",
        "qwen",
        "devin",
        "deepseek",
        "fx",
        "acp-generic:example",
        "antigravity",
        "qoder",
        "opencode",
        "kimi:work",
        "unaffected",
      ].map(row),
      wsl: [],
    });
    expect(decoded.state).toBe("available");
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["unaffected"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });

  it("re-probes v92 rows to pick up v93 agentInstances, remaining providers, and WSL fixes", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: { models: [] },
    });
    const decoded = decodeAgentStatusCache({
      version: 92,
      windows: ["pi", "qwen", "qoder", "copilot", "fx", "acp-generic:custom", "unaffected"].map(
        row,
      ),
      wsl: [],
    });
    expect(decoded.state).toBe("available");
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["unaffected"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });

  it("re-probes v95 devin rows to restore collapsed modelFamilies and SWE grouping while keeping other providers", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: { models: [] },
    });
    const decoded = decodeAgentStatusCache({
      version: 95,
      windows: ["devin", "devin:work", "opencode", "copilot"].map(row),
      wsl: ["devin", "opencode"].map((kind) => ({ ...row(kind), envKind: "wsl" })),
    });
    expect(decoded.state).toBe("available");
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["opencode", "copilot"]);
    expect(decoded.statuses.wsl.map((status) => status.kind)).toEqual(["opencode"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });

  it("re-probes v96 Claude rows so they offer the read-only one-shot workspace", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: { models: [] },
    });
    const decoded = decodeAgentStatusCache({
      version: 96,
      windows: ["claude", "claude:work", "devin"].map(row),
      wsl: ["claude", "opencode"].map((kind) => ({ ...row(kind), envKind: "wsl" })),
    });
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["devin"]);
    expect(decoded.statuses.wsl.map((status) => status.kind)).toEqual(["opencode"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });

  it("re-probes v99 antigravity rows so dynamic models and thinking levels refresh while keeping other providers", () => {
    const row = (kind: string) => ({
      kind,
      label: kind,
      installed: true,
      authState: "authenticated",
      capabilities: { models: [] },
    });
    const decoded = decodeAgentStatusCache({
      version: 99,
      windows: ["antigravity", "claude", "codex"].map(row),
      wsl: ["antigravity", "codex"].map((kind) => ({ ...row(kind), envKind: "wsl" })),
    });
    expect(decoded.state).toBe("available");
    expect(decoded.statuses.windows.map((status) => status.kind)).toEqual(["claude", "codex"]);
    expect(decoded.statuses.wsl.map((status) => status.kind)).toEqual(["codex"]);
    expect(decoded.statuses.fromCache).toBe(false);
  });
});
