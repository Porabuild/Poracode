import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache, STATUS_CACHE_VERSION } from "@/shared/agentStatusCache";
import { agentCapabilitySchema } from "@/shared/contracts/agent";

const staleLabelCapabilities = agentCapabilitySchema.parse({
  models: [{ id: "gpt-6.1-terra", label: "GPT-6.1 Terra" }],
});

const currentLabelCapabilities = agentCapabilitySchema.parse({
  models: [{ id: "gpt-6.1-terra", label: "6.1 Terra" }],
});

const commandCapabilities = agentCapabilitySchema.parse({
  slashCommands: [{ id: "personality", label: "personality" }],
});

describe("decodeAgentStatusCache", () => {
  it.each(["codex", "codex:work"])(
    "refreshes v81 model labels for %s in native and WSL caches",
    (kind) => {
      const stale = {
        kind,
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: { ...staleLabelCapabilities },
      };
      const unaffected = { ...stale, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({
          version: 81,
          windows: [stale, unaffected],
          wsl: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
        }),
      ).toEqual({
        state: "available",
        version: 81,
        statuses: { windows: [unaffected], wsl: [], fromCache: false },
      });
    },
  );

  it.each(["codex", "codex:work"])("retains current model labels for %s", (kind) => {
    const fresh = {
      kind,
      label: "Codex",
      installed: true,
      authState: "authenticated",
      capabilities: { ...currentLabelCapabilities },
    };
    expect(
      decodeAgentStatusCache({ version: STATUS_CACHE_VERSION, windows: [fresh], wsl: [] }),
    ).toEqual({
      state: "available",
      version: STATUS_CACHE_VERSION,
      statuses: { windows: [fresh], wsl: [], fromCache: true },
    });
  });

  it.each(["codex", "codex:profile"])(
    "refreshes obsolete Codex commands for %s without dropping another provider",
    (kind) => {
      const cached = {
        kind,
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: { ...commandCapabilities },
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({
          version: 76,
          windows: [cached, unaffected],
          wsl: [{ ...cached, envKind: "wsl", envDistro: "Ubuntu" }],
        }),
      ).toEqual({
        state: "available",
        version: 76,
        statuses: { windows: [unaffected], wsl: [], fromCache: false },
      });
    },
  );

  it.each(["codex", "codex:profile"])(
    "retains current commands for %s and other providers",
    (kind) => {
      const cached = {
        kind,
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: { ...commandCapabilities },
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({
          version: STATUS_CACHE_VERSION,
          windows: [cached, unaffected],
          wsl: [],
        }),
      ).toEqual({
        state: "available",
        version: STATUS_CACHE_VERSION,
        statuses: { windows: [cached, unaffected], wsl: [], fromCache: true },
      });
    },
  );

  it.each(["codex", "codex:work"])(
    "refreshes v89 Auto-review default observations for %s while keeping other providers",
    (kind) => {
      const stale = {
        kind,
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({
          defaultApprovalPolicy: "on-request",
          defaultApprovalsReviewer: "auto_review",
          defaultSandboxMode: "workspace-write",
        }),
      };
      const unaffected = { ...stale, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({
          version: 89,
          windows: [stale, unaffected],
          wsl: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
        }),
      ).toEqual({
        state: "available",
        version: 89,
        statuses: { windows: [unaffected], wsl: [], fromCache: false },
      });
    },
  );
});
