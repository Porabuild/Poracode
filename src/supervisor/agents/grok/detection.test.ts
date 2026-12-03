import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import { agentCapabilitySchema, type ProjectLocation } from "@/shared/contracts";
import type { readAgentCommandOutput } from "../base";

const authFileMock = vi.hoisted(() => ({ exists: false }));
const readAgentCommandOutputMock = vi.hoisted(() => vi.fn<typeof readAgentCommandOutput>());
const buildAgentCommandMock = vi.hoisted(() =>
  vi.fn<
    (
      location: ProjectLocation,
      command: string,
      args: string[],
      executablePath?: string,
    ) => { command: string; args: string[]; cwd?: string; env?: Record<string, string> }
  >(),
);
const probeAcpCapabilitiesMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(),
);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: import("node:fs").PathLike) =>
      String(path).replaceAll("\\", "/").endsWith("/.grok/auth.json")
        ? authFileMock.exists
        : actual.existsSync(path),
  };
});

vi.mock("../base", async () => {
  const actual = await vi.importActual<typeof import("../base")>("../base");
  return {
    ...actual,
    buildAgentCommand: buildAgentCommandMock,
    readAgentCommandOutput: readAgentCommandOutputMock,
  };
});

vi.mock("../acp", async () => {
  const actual = await vi.importActual<typeof import("../acp")>("../acp");
  return { ...actual, probeAcpCapabilities: probeAcpCapabilitiesMock };
});

import {
  buildGrokProviderMetadata,
  grokDetectionSpec,
  mapGrokEffortCapabilities,
} from "./detection";

// Model `_meta` shapes as returned live by `grok agent stdio` 0.2.118
// (initialize/_meta.modelState and session/new `models.availableModels[]._meta`).
const GROK_45_META = {
  totalContextTokens: 500_000,
  agentType: "grok-build-plan",
  supportsReasoningEffort: true,
  reasoningEffort: "high",
  reasoningEfforts: [
    { id: "high", value: "high", label: "High Effort", default: true },
    { id: "medium", value: "medium", label: "Medium Effort", default: false },
    { id: "low", value: "low", label: "Low Effort", default: false },
  ],
};

// grok-4.6 as returned live by `grok agent stdio` 1.0.5. Note that it flags
// BOTH xhigh and high `default: true`; only `reasoningEffort` names the tier a
// session actually starts on.
const GROK_46_META = {
  totalContextTokens: 500_000,
  agentType: "grok-build-plan",
  supportsReasoningEffort: true,
  reasoningEffort: "high",
  reasoningEfforts: [
    { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: true },
    { id: "high", value: "high", label: "High Effort", default: true },
    { id: "medium", value: "medium", label: "Medium Effort", default: false },
    { id: "low", value: "low", label: "Low Effort", default: false },
  ],
};

const MODEL_WITHOUT_EFFORT_META = {
  totalContextTokens: 200_000,
  agentType: "cursor",
};

beforeEach(() => {
  vi.clearAllMocks();
  buildAgentCommandMock.mockReturnValue({
    command: "/Users/demo/.local/share/fnm/node-versions/v24/bin/grok",
    args: ["--no-auto-update", "agent", "stdio"],
    cwd: "/Users/demo/project",
    env: { PATH: "/Users/demo/.local/share/fnm/node-versions/v24/bin:/usr/bin:/bin" },
  });
  probeAcpCapabilitiesMock.mockResolvedValue(undefined);
});

describe("Grok capability detection", () => {
  it("folds a build-fast sibling into the Fast toggle", async () => {
    probeAcpCapabilitiesMock.mockResolvedValue({
      models: [
        { id: "grok-4.7", label: "Grok 4.7" },
        {
          id: "grok-4.7-build-fast",
          label: "Grok 4.7 Fast",
          description: "Fast variant. 2x the price.",
        },
        { id: "grok-4.6", label: "Grok 4.6" },
      ],
      modelMetadata: {
        "grok-4.7": GROK_46_META,
        "grok-4.7-build-fast": GROK_46_META,
        "grok-4.6": GROK_46_META,
      },
      modelEfforts: {
        "grok-4.7": ["low", "medium", "high", "xhigh"],
        "grok-4.7-build-fast": ["low", "medium", "high", "xhigh"],
        "grok-4.6": ["low", "medium", "high", "xhigh"],
      },
    });

    const result = await grokDetectionSpec.capabilitiesProbe?.({
      location: { kind: "posix", path: "/repo" },
      executablePath: "grok",
    });

    expect(result?.models?.map((model) => model.id)).toEqual(["grok-4.7", "grok-4.6"]);
    expect(result?.models?.map((model) => model.label)).toEqual(["Grok 4.7", "Grok 4.6"]);
    expect(result?.fastModels).toEqual(["grok-4.7"]);
    expect(result?.modelEfforts).not.toHaveProperty("grok-4.7-build-fast");
    expect(result?.modelEfforts?.["grok-4.7"]).toEqual(["low", "medium", "high", "xhigh"]);
    expect(result?.modelContextSizes).toEqual({
      "grok-4.7": ["500K"],
      "grok-4.6": ["500K"],
    });
    const capabilities = agentCapabilitySchema.parse({
      ...grokDetectionSpec.capabilities,
      ...result,
    });
    for (const [mode, label] of [
      ["terminal", "CLI"],
      ["gui", "ACP"],
    ] as const) {
      const surface = capabilitiesForPresentation(capabilities, mode);
      expect(surface.runtimeLabel).toBe(label);
      expect(surface.models.map(({ id }) => id)).toEqual(["grok-4.7", "grok-4.6"]);
      expect(surface.efforts).toEqual(["low", "medium", "high", "xhigh"]);
      expect(surface.modelEfforts["grok-4.7"]).toEqual(["low", "medium", "high", "xhigh"]);
      expect(surface.modelContextSizes?.["grok-4.7"]).toEqual(["500K"]);
      expect(surface.fastModels).toEqual(["grok-4.7"]);
      expect(capabilities.presentationCapabilities?.[mode]).not.toHaveProperty(
        "presentationCapabilities",
      );
    }
  });

  it("preserves ACP thinking model capabilities", async () => {
    probeAcpCapabilitiesMock.mockResolvedValue({
      models: [{ id: "grok-4.6", label: "Grok 4.6" }],
      thinkingModels: ["grok-4.6"],
    });

    const result = await grokDetectionSpec.capabilitiesProbe?.({
      location: { kind: "posix", path: "/repo" },
      executablePath: "grok",
    });

    expect(result?.thinkingModels).toEqual(["grok-4.6"]);
  });

  it("forwards the login-shell environment to the ACP process", async () => {
    const location: ProjectLocation = { kind: "posix", path: "/Users/demo/project" };

    await grokDetectionSpec.capabilitiesProbe?.({
      location,
      executablePath: "/Users/demo/.local/share/fnm/node-versions/v24/bin/grok",
    });

    expect(probeAcpCapabilitiesMock).toHaveBeenCalledWith(
      "/Users/demo/.local/share/fnm/node-versions/v24/bin/grok",
      ["--no-auto-update", "agent", "stdio"],
      expect.any(String),
      expect.objectContaining({
        env: {
          PATH: "/Users/demo/.local/share/fnm/node-versions/v24/bin:/usr/bin:/bin",
        },
        label: "grok:posix",
        timeoutMs: 20_000,
      }),
    );
  });
});

describe("mapGrokEffortCapabilities", () => {
  it("derives ascending effort tiers and the advertised default", () => {
    const caps = mapGrokEffortCapabilities({
      "grok-4.5": GROK_45_META,
      "model-without-effort": MODEL_WITHOUT_EFFORT_META,
    });
    expect(caps.efforts).toEqual(["low", "medium", "high"]);
    expect(caps.defaultEffort).toBe("high");
  });

  it("gives models without tiers an explicit empty list so the picker hides effort", () => {
    const caps = mapGrokEffortCapabilities({
      "grok-4.5": GROK_45_META,
      "model-without-effort": MODEL_WITHOUT_EFFORT_META,
    });
    expect(caps.modelEfforts).toEqual({
      "grok-4.5": ["low", "medium", "high"],
      "model-without-effort": [],
    });
  });

  it("keeps unknown tier ids after the known ones in their original order", () => {
    const caps = mapGrokEffortCapabilities({
      m: {
        reasoningEfforts: [
          { id: "turbo", default: false },
          { id: "low", default: true },
          { id: "hyper", default: false },
        ],
      },
    });
    expect(caps.modelEfforts["m"]).toEqual(["low", "turbo", "hyper"]);
    expect(caps.defaultEffort).toBe("low");
  });

  it("prefers the advertised reasoningEffort when several tiers claim default", () => {
    const caps = mapGrokEffortCapabilities({
      "grok-4.6": GROK_46_META,
      "grok-4.5": GROK_45_META,
    });
    // grok-4.6 flags xhigh and high both `default: true`; `reasoningEffort`
    // breaks the tie the way the CLI itself does.
    expect(caps.defaultEffort).toBe("high");
    expect(caps.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(caps.modelEfforts).toEqual({
      "grok-4.6": ["low", "medium", "high", "xhigh"],
      "grok-4.5": ["low", "medium", "high"],
    });
  });

  it("falls back to the flagged tier when the model omits reasoningEffort", () => {
    const caps = mapGrokEffortCapabilities({
      m: {
        reasoningEfforts: [
          { id: "high", default: true },
          { id: "low", default: false },
        ],
      },
    });
    expect(caps.defaultEffort).toBe("high");
  });

  it("ignores a reasoningEffort that names no advertised tier", () => {
    const caps = mapGrokEffortCapabilities({
      m: {
        reasoningEffort: "ludicrous",
        reasoningEfforts: [
          { id: "high", default: true },
          { id: "low", default: false },
        ],
      },
    });
    expect(caps.defaultEffort).toBe("high");
  });

  it("returns empty capabilities when metadata is missing or malformed", () => {
    expect(mapGrokEffortCapabilities(undefined)).toEqual({ efforts: [], modelEfforts: {} });
    expect(mapGrokEffortCapabilities({ m: { reasoningEfforts: "nope" as unknown } })).toEqual({
      efforts: [],
      modelEfforts: { m: [] },
    });
  });
});

describe("buildGrokProviderMetadata", () => {
  it("maps the 0.2.x authenticate _meta fields, including team_name → organization", () => {
    expect(
      buildGrokProviderMetadata({
        email: "dev@example.com",
        auth_mode: "Oidc",
        subscription_tier: "X Premium+",
        team_name: "Acme",
        team_id: "t-1",
        is_zdr: false,
      }),
    ).toEqual({
      authenticatedAs: "dev@example.com",
      organization: "Acme",
      plan: "X Premium+",
      authMethod: "OIDC",
    });
  });

  it("omits organization when team_name is null (personal accounts)", () => {
    expect(buildGrokProviderMetadata({ email: "dev@example.com", team_name: null })).toEqual({
      authenticatedAs: "dev@example.com",
    });
  });
});

describe("Grok auth file detection", () => {
  const probe = grokDetectionSpec.authProbes?.[1];

  it("reports missing authentication after logout removes auth.json", async () => {
    authFileMock.exists = false;

    await expect(
      probe?.({ location: { kind: "posix", path: "/repo" }, executablePath: "grok" }),
    ).resolves.toBe("missing");
  });

  it("reports authentication while auth.json is present", async () => {
    authFileMock.exists = true;

    await expect(
      probe?.({ location: { kind: "posix", path: "/repo" }, executablePath: "grok" }),
    ).resolves.toBe("authenticated");
  });

  it("checks only the legacy profile's managed file, without trusting a cached token", async () => {
    const home = await mkdtemp(join(tmpdir(), "grok-legacy-auth-"));
    const ctx = {
      location: { kind: "posix" as const, path: home },
      version: "1.0.98",
      executablePath: "grok",
      probeEnv: { GROK_HOME: home },
    };
    try {
      authFileMock.exists = true;
      await expect(probe?.(ctx)).resolves.toBe("missing");
      await writeFile(join(home, "auth.json"), "{bad");
      await expect(probe?.(ctx)).resolves.toBe("missing");
      await writeFile(
        join(home, "auth.json"),
        JSON.stringify({ access_token: "fixture", expires_at: 1 }),
      );
      await expect(probe?.(ctx)).resolves.toBe("missing");
      await writeFile(join(home, "auth.json"), JSON.stringify({ access_token: "fixture" }));
      await expect(probe?.(ctx)).resolves.toBe("unknown");
      expect(readAgentCommandOutputMock).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("recognizes unified whoami account output using the profile socket and environment", async () => {
    readAgentCommandOutputMock.mockResolvedValue({
      ok: true,
      stdout: "Logged in as fixture@example.test",
      stderr: "",
    });
    const location = { kind: "posix", path: "/repo" } as const;
    const env = { GROK_HOME: "/tmp/managed/grok-profiles/root/profile" };
    await expect(
      probe?.({ location, version: "2.0.9", executablePath: "grok", probeEnv: env }),
    ).resolves.toBe("authenticated");
    expect(readAgentCommandOutputMock).toHaveBeenCalledWith(
      location,
      "grok",
      ["--leader-socket", expect.any(String), "whoami"],
      expect.objectContaining({ env }),
    );
  });

  it("uses the unified CLI's signed-out status despite a generated auth file", async () => {
    authFileMock.exists = true;
    readAgentCommandOutputMock.mockResolvedValue({ ok: true, stdout: "Not logged in", stderr: "" });
    const location = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/demo/project",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
    } as const;

    await expect(
      probe?.({ location, version: "2.0.9", executablePath: "/home/demo/.grok/bin/grok" }),
    ).resolves.toBe("missing");
    expect(readAgentCommandOutputMock).toHaveBeenCalledExactlyOnceWith(
      location,
      "/home/demo/.grok/bin/grok",
      ["whoami"],
      expect.objectContaining({ wslLinuxCwd: "/tmp" }),
    );
  });
});
