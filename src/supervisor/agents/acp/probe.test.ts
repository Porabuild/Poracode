import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { connectAcpClient } from "./clientConnection";
import {
  humanizeAcpModeName,
  humanizeModelId,
  mapAcpConfigModels,
  mapAcpModels,
  mapAcpModes,
  mapAcpSlashCommands,
  mapAcpThoughtLevels,
  normalizeAcpModeId,
  configOptionsDescribeModel,
  probeAcpCapabilities,
  type AcpModelThoughtLevelExtractor,
  type AcpProbeResult,
} from "./probe";
import { projectModelConfigGroups } from "./modelConfigGroups";
import { structuredTurnTextOptions } from "../../runtime/turnClientContext";
import { dedupeAcpAuthMethods } from "./authMethods";
import { resolveThoughtLevelToggleValues } from "./thoughtLevel";

describe("ACP authentication compatibility", () => {
  it("preserves legacy env-var credentials through the SDK initialize response", async () => {
    const method: NonNullable<AcpProbeResult["authMethods"]>[number] = {
      type: "env_var",
      id: "fixture-key",
      name: "Fixture API key",
      vars: [{ name: "FIXTURE_API_KEY", secret: true }],
      _meta: { legacy: true },
    };
    const incoming = new TransformStream<AnyMessage>();
    const outgoing = new TransformStream<AnyMessage>();
    const writer = incoming.writable.getWriter();
    const reader = outgoing.readable.getReader();
    const connection = connectAcpClient(
      { readable: incoming.readable, writable: outgoing.writable },
      {
        sessionUpdate: async () => {},
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      },
    );
    try {
      const initialized = connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
      const request = (await reader.read()).value;
      if (!request || !("id" in request)) throw new Error("Missing initialize request");
      await writer.write({
        jsonrpc: "2.0",
        id: request.id,
        result: { protocolVersion: 1, authMethods: [method] },
      });
      const result = await initialized;
      expect(dedupeAcpAuthMethods(result.authMethods ?? [])).toEqual([method]);
    } finally {
      await writer.close();
      await reader.cancel();
      await connection.closed;
    }
  });
});

describe("mapAcpSlashCommands", () => {
  it("maps ACP skill commands into the Skills section without changing their native id", () => {
    expect(
      mapAcpSlashCommands([
        {
          name: "skill:simplify",
          description: "Review changed code",
        },
      ]),
    ).toEqual([
      {
        id: "skill:simplify",
        label: "skill:simplify — Review changed code",
        description: "Review changed code",
        section: "skills",
        skillName: "simplify",
      },
    ]);
  });

  it("keeps non-skill ACP commands in the command section", () => {
    expect(mapAcpSlashCommands([{ name: "status", description: "Show status" }])).toEqual([
      {
        id: "status",
        label: "status — Show status",
        description: "Show status",
      },
    ]);
  });

  it("lets the runtime keep advertised command arguments free of client context", () => {
    const slashCommands = mapAcpSlashCommands([
      { name: "memory", description: "Manage memory" },
      { name: "skill:simplify", description: "Review changed code" },
    ]);
    const target = { structuredSession: {}, slashCommands };
    const turnContext = "[client context] tab_id: 9";
    // The provider receives `/memory add note` without the URL as arguments.
    expect(structuredTurnTextOptions(target, { prompt: "/memory add note", turnContext })).toEqual(
      {},
    );
    // A skill invocation is a model turn and keeps its context.
    expect(
      structuredTurnTextOptions(target, { prompt: "/skill:simplify src", turnContext }),
    ).toEqual({ inlineInstructions: turnContext });
  });
});

describe("humanizeModelId", () => {
  describe("title-cases every segment without stripping a provider prefix", () => {
    it("string (21 chars)", () => {
      expect(humanizeModelId("vendor-2.5-flash-lite")).toBe("Vendor 2.5 Flash Lite");
    });

    it("string (13 chars)", () => {
      expect(humanizeModelId("auto-vendor-3")).toBe("Auto Vendor 3");
    });

    it("string (10 chars)", () => {
      expect(humanizeModelId("some-model")).toBe("Some Model");
    });
  });
});

describe("mapAcpConfigModels", () => {
  it("extracts the models Kimi advertises through configOptions", () => {
    const result = mapAcpConfigModels([
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "kimi-code/kimi-for-coding",
        options: [
          { value: "kimi-code/kimi-for-coding", name: "K2.7 Coding" },
          {
            value: "kimi-code/kimi-for-coding-highspeed",
            name: "K2.7 Coding Highspeed",
          },
          { value: "kimi-code/k3", name: "K3" },
        ],
      },
    ]);

    expect(result).toEqual([
      { id: "kimi-code/kimi-for-coding", label: "K2.7 Coding" },
      { id: "kimi-code/kimi-for-coding-highspeed", label: "K2.7 Coding Highspeed" },
      { id: "kimi-code/k3", label: "K3" },
    ]);
  });

  it("ignores malformed and unrelated config options", () => {
    expect(
      mapAcpConfigModels([
        { type: "select", category: "mode", options: [{ value: "default" }] },
        { type: "select", category: "model", options: [{ value: "" }, {}] },
      ]),
    ).toEqual([]);
  });
});

describe("grouped model menu projection", () => {
  // Grouped config options negotiated: the `model` select arrives with
  // SDK-nested groups ({group, name, options[]}). Group ids/names are
  // agent-owned content; the fixture keeps neutral ones.
  const groupedModelOption = {
    type: "select",
    id: "model",
    category: "model",
    currentValue: "m-high",
    options: [
      {
        group: "flagship",
        name: "Flagship",
        options: [
          { value: "m-high", name: "High" },
          { value: "fusion-a-plus-b", name: "Fusion (A + B)" },
        ],
      },
      { value: "m-standalone", name: "Standalone" },
      { group: "fast", name: "Fast tier", options: [{ value: "m-fast", name: "Lightning" }] },
    ],
  };

  it("keeps the flat {id,label} projection exact when groups are present", () => {
    expect(mapAcpConfigModels([groupedModelOption])).toEqual([
      { id: "m-high", label: "High" },
      { id: "fusion-a-plus-b", label: "Fusion (A + B)" },
      { id: "m-standalone", label: "Standalone" },
      { id: "m-fast", label: "Lightning" },
    ]);
  });

  it("maps exactly the accepted ids to their own groups, leaving ungrouped ones out", () => {
    const acceptedIds = new Set(mapAcpConfigModels([groupedModelOption]).map((model) => model.id));
    const groups = projectModelConfigGroups(groupedModelOption.options);
    expect(groups?.subProviders).toEqual([
      { id: "flagship", label: "Flagship" },
      { id: "fast", label: "Fast tier" },
    ]);
    // Membership keys are always accepted ids — never an invented one — and
    // cover exactly the grouped values; ungrouped entries stay unmapped.
    const membershipKeys = Object.keys(groups?.modelSubProvider ?? {});
    for (const key of membershipKeys) expect(acceptedIds.has(key)).toBe(true);
    expect(membershipKeys.sort()).toEqual(["fusion-a-plus-b", "m-fast", "m-high"]);
    expect(groups?.modelSubProvider["m-high"]).toBe("flagship");
    expect(groups?.modelSubProvider["fusion-a-plus-b"]).toBe("flagship");
    expect(groups?.modelSubProvider["m-fast"]).toBe("fast");
    expect(groups?.modelSubProvider["m-standalone"]).toBeUndefined();
  });

  it("projects nothing for a flat menu, keeping the unadvertised-flag result unchanged", () => {
    expect(projectModelConfigGroups([{ value: "m-1", name: "One" }])).toBeUndefined();
  });
});

describe("mapAcpModels", () => {
  it("uses human-friendly name when provided by agent", () => {
    const result = mapAcpModels([
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ]);
    expect(result).toEqual([
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ]);
  });

  it("preserves model descriptions for secondary menu hints", () => {
    const result = mapAcpModels([
      {
        modelId: "claude-opus-4-7",
        name: "Claude Opus 4.7",
        description: "2x Factory token rate",
      },
    ]);

    expect(result).toEqual([
      {
        id: "claude-opus-4-7",
        label: "Claude Opus 4.7",
        description: "2x Factory token rate",
      },
    ]);
  });

  it("does not interpret provider-specific model metadata", () => {
    const result = mapAcpModels([
      {
        modelId: "claude-opus-4.6",
        name: "Claude Opus 4.6",
        description: "Claude Opus 4.6",
        _meta: {
          copilotUsage: "3x",
        },
      },
    ]);

    expect(result).toEqual([
      {
        id: "claude-opus-4.6",
        label: "Claude Opus 4.6",
        description: "Claude Opus 4.6",
      },
    ]);
  });

  it("humanizes label when name equals modelId", () => {
    const result = mapAcpModels([
      { modelId: "gemini-2.5-pro", name: "gemini-2.5-pro" },
      { modelId: "gemini-2.5-flash-lite", name: "gemini-2.5-flash-lite" },
    ]);
    expect(result).toEqual([
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite" },
    ]);
  });

  it("uses the supplied label fallback in both model formats without replacing display names", () => {
    const modelLabel = (id: string) => `Label for ${id}`;
    expect(
      mapAcpModels(
        [
          { modelId: "model-a", name: "model-a" },
          { modelId: "model-b", name: "Display B" },
        ],
        modelLabel,
      ),
    ).toEqual([
      { id: "model-a", label: "Label for model-a" },
      { id: "model-b", label: "Display B" },
    ]);
    expect(
      mapAcpConfigModels(
        [
          {
            type: "select",
            category: "model",
            options: [
              { value: "model-a", name: "model-a" },
              { value: "model-b", name: "Display B" },
              { value: "model-c" },
            ],
          },
        ],
        modelLabel,
      ),
    ).toEqual([
      { id: "model-a", label: "Label for model-a" },
      { id: "model-b", label: "Display B" },
      { id: "model-c", label: "Label for model-c" },
    ]);
  });

  it("returns empty array for empty input", () => {
    expect(mapAcpModels([])).toEqual([]);
  });
});

describe("mapAcpModes", () => {
  it("maps all known Gemini ACP mode IDs with ACP-provided labels", () => {
    const result = mapAcpModes([
      { id: "default", name: "Default" },
      { id: "autoEdit", name: "Auto Edit" },
      { id: "yolo", name: "YOLO" },
      { id: "plan", name: "Plan" },
    ]);
    expect(result.modes).toEqual(["agent", "plan"]);
    expect(result.approvalPolicies).toEqual([
      { id: "default", label: "Default" },
      { id: "auto_edit", label: "Auto Edit" },
      { id: "never", label: "YOLO" },
    ]);
  });

  it("deduplicates modes from multiple agent-mode entries", () => {
    const result = mapAcpModes([
      { id: "default", name: "Default" },
      { id: "yolo", name: "Full Auto" },
    ]);
    // Both map to "agent" — should only appear once
    expect(result.modes).toEqual(["agent"]);
    expect(result.approvalPolicies).toEqual([
      { id: "default", label: "Default" },
      { id: "never", label: "Full Auto" },
    ]);
  });

  it("normalizes raw snake_case mode names into readable labels", () => {
    const result = mapAcpModes([
      { id: "auto", name: "auto" },
      { id: "approve", name: "approve" },
      { id: "smart_approve", name: "smart_approve" },
      { id: "chat", name: "chat" },
    ]);
    expect(result.modes).toEqual(["agent"]);
    expect(result.approvalPolicies).toEqual([
      { id: "auto", label: "Auto" },
      { id: "approve", label: "Approve" },
      { id: "smart_approve", label: "Smart approve" },
      { id: "chat", label: "Chat" },
    ]);
  });

  it("maps unknown mode IDs as agent approval policies", () => {
    const result = mapAcpModes([
      { id: "default", name: "Default" },
      { id: "some_future_mode", name: "Future Mode" },
      { id: "plan", name: "Plan" },
    ]);
    expect(result.modes).toEqual(["agent", "plan"]);
    expect(result.approvalPolicies).toEqual([
      { id: "default", label: "Default" },
      { id: "some_future_mode", label: "Future Mode" },
    ]);
  });

  it("returns empty arrays for empty input", () => {
    const result = mapAcpModes([]);
    expect(result.modes).toEqual([]);
    expect(result.approvalPolicies).toEqual([]);
  });

  it("handles plan-only mode set", () => {
    const result = mapAcpModes([{ id: "plan", name: "Plan" }]);
    expect(result.modes).toEqual(["plan"]);
    expect(result.approvalPolicies).toEqual([]);
  });

  it("maps ACP URI mode ids — autopilot becomes an approval policy", () => {
    const result = mapAcpModes([
      {
        id: "https://agentclientprotocol.com/protocol/session-modes#agent",
        name: "Agent",
      },
      {
        id: "https://agentclientprotocol.com/protocol/session-modes#plan",
        name: "Plan",
      },
      {
        id: "https://agentclientprotocol.com/protocol/session-modes#autopilot",
        name: "Autopilot",
      },
    ]);
    expect(result.modes).toEqual(["agent", "plan"]);
    expect(result.approvalPolicies).toEqual([{ id: "autopilot", label: "Autopilot" }]);
  });

  it("maps GLM ACP permission modes from the agent", () => {
    const result = mapAcpModes([
      { id: "default", name: "Ask for permission" },
      { id: "accept_edits", name: "Auto-approve edits" },
      { id: "bypass_permissions", name: "Bypass all permissions" },
    ]);

    expect(result.modes).toEqual(["agent"]);
    expect(result.approvalPolicies).toEqual([
      { id: "default", label: "Ask for permission" },
      { id: "accept_edits", label: "Auto-approve edits" },
      { id: "bypass_permissions", label: "Bypass all permissions" },
    ]);
  });

  it("maps Droid-style autonomy levels to approval policies", () => {
    const result = mapAcpModes([
      { id: "normal", name: "Auto (Off)" },
      { id: "spec", name: "Spec" },
      { id: "auto-low", name: "Auto (Low)" },
      { id: "auto-medium", name: "Auto (Medium)" },
      { id: "auto-high", name: "Auto (High)" },
    ]);

    expect(result.modes).toEqual(["agent"]);
    expect(result.approvalPolicies).toEqual([
      { id: "normal", label: "Auto (Off)" },
      { id: "spec", label: "Spec" },
      { id: "auto-low", label: "Auto (Low)" },
      { id: "auto-medium", label: "Auto (Medium)" },
      { id: "auto-high", label: "Auto (High)" },
    ]);
  });
});

describe("mapAcpThoughtLevels", () => {
  it("extracts efforts and default effort from an ungrouped thought_level selector", () => {
    const result = mapAcpThoughtLevels([
      {
        id: "reasoning",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ]);

    expect(result).toEqual({
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    });
  });

  it("flattens grouped thought_level selectors", () => {
    const result = mapAcpThoughtLevels([
      {
        id: "reasoning",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          {
            group: "standard",
            name: "Standard",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
            ],
          },
          {
            group: "extended",
            name: "Extended",
            options: [{ value: "high", name: "High" }],
          },
        ],
      },
    ]);

    expect(result).toEqual({
      efforts: ["low", "medium", "high"],
      defaultEffort: "high",
    });
  });

  it("extracts efforts from a reasoning_effort selector filed under the model category", () => {
    // Qoder files its effort selector as { category: "model", id: "reasoning_effort" }.
    const result = mapAcpThoughtLevels([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "auto",
        options: [{ value: "auto", name: "Auto" }],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "model",
        type: "select",
        currentValue: "xhigh",
        options: [
          { value: "xhigh", name: "Extra High" },
          { value: "high", name: "High" },
          { value: "low", name: "Low" },
        ],
      },
    ]);

    // Qoder advertises the levels out of order; the probe sorts them
    // weakest -> strongest so the effort picker reads as a ladder.
    expect(result).toEqual({
      efforts: ["low", "high", "xhigh"],
      defaultEffort: "xhigh",
    });
  });

  it("sorts unknown effort levels after the canonical ladder, in discovery order", () => {
    const result = mapAcpThoughtLevels([
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "on",
        options: [
          { value: "on", name: "On" },
          { value: "max", name: "Max" },
          { value: "turbo", name: "Turbo" },
          { value: "low", name: "Low" },
        ],
      },
    ]);

    expect(result).toEqual({
      efforts: ["low", "max", "on", "turbo"],
      defaultEffort: "on",
    });
  });

  it("preserves ACP metadata for toggle-only reasoning selectors", () => {
    const result = mapAcpThoughtLevels([
      {
        id: "reasoning_effort",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: "default",
        options: [
          { value: "none", name: "None" },
          { value: "default", name: "Default" },
        ],
        _meta: { "qwenCode/reasoning": { toggleOnly: true } },
      },
    ]);

    expect(result).toEqual({
      efforts: ["none", "default"],
      defaultEffort: "default",
      toggleOnly: true,
    });
  });

  it("rejects toggle metadata when the selector has an ambiguous third state", () => {
    expect(
      resolveThoughtLevelToggleValues({
        category: "thought_level",
        type: "select",
        options: [
          { value: "off", name: "Reasoning Off" },
          { value: "on", name: "Reasoning On" },
          { value: "auto", name: "Reasoning Auto" },
        ],
        _meta: { "qwenCode/reasoning": { toggleOnly: true } },
      }),
    ).toBeUndefined();
  });

  it("returns empty efforts when no thought_level config exists", () => {
    expect(
      mapAcpThoughtLevels([
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
      ]),
    ).toEqual({ efforts: [] });
  });
});

describe("configOptionsDescribeModel", () => {
  const optionsFor = (modelId: string) => [
    {
      id: "model",
      category: "model",
      type: "select" as const,
      currentValue: modelId,
      options: [{ value: modelId, name: modelId }],
    },
  ];

  it("accepts a snapshot whose model selector matches the requested id", () => {
    expect(configOptionsDescribeModel(optionsFor("model-b"), "model-b")).toBe(true);
  });

  it("rejects a leftover snapshot from the previous model", () => {
    expect(configOptionsDescribeModel(optionsFor("model-a"), "model-b")).toBe(false);
    expect(configOptionsDescribeModel(undefined, "model-b")).toBe(false);
  });
});

describe("normalizeAcpModeId", () => {
  it("normalizes ACP uri mode ids to their suffix", () => {
    expect(
      normalizeAcpModeId("https://agentclientprotocol.com/protocol/session-modes#autopilot"),
    ).toBe("autopilot");
  });
});

describe("humanizeAcpModeName", () => {
  describe("replaces underscores with spaces and capitalizes the first letter", () => {
    it("string (13 chars)", () => {
      expect(humanizeAcpModeName("smart_approve")).toBe("Smart approve");
    });

    it('"auto"', () => {
      expect(humanizeAcpModeName("auto")).toBe("Auto");
    });
  });

  describe("leaves prose labels untouched", () => {
    it("string (12 chars)", () => {
      expect(humanizeAcpModeName("Accept Edits")).toBe("Accept Edits");
    });

    it("uppercase token (4 chars)", () => {
      expect(humanizeAcpModeName("YOLO")).toBe("YOLO");
    });
  });

  it("collapses whitespace introduced by separators", () => {
    expect(humanizeAcpModeName("  read_only  mode ")).toBe("Read only mode");
  });
});

// Live-process tests for the provider-agnostic thought-level extraction hook.
// The inline fake agent advertises per-model `_meta.fixture` efforts on its
// model select options (deliberately unsorted, duplicated, and mixed-case so
// the shared canonicalize/dedupe/sort normalization is observable) and only
// exposes a reasoning selector when FAKE_REASONING=1, for the fallback sweep.
const EXTRACTOR_FAKE_AGENT = `
const readline = require("readline");
const fs = require("fs");
const count = Number(process.env.FAKE_MODEL_COUNT || 3);
const metaMode = process.env.FAKE_META_MODE || "all";
const marker = process.env.FAKE_SET_CONFIG_MARKER || "";
const includeReasoning = process.env.FAKE_REASONING === "1";
const models = Array.from({ length: count }, (_, i) => "m" + i);
let current = models[0];
function metaFor(i) {
  if (metaMode === "none") return undefined;
  if (metaMode === "partial" && i % 2 === 1) return undefined;
  return {
    fixture: {
      efforts: ["Max", "LOW", "high", "low", "extra-high"],
      defaultEffort: i === 49 ? "turbo" : "HIGH",
    },
  };
}
function configOptions() {
  const options = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: current,
      options: models.map((value, i) => {
        const meta = metaFor(i);
        return meta ? { value: value, name: value, _meta: meta } : { value: value, name: value };
      }),
    },
  ];
  if (includeReasoning) {
    options.push({
      type: "select",
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "model",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    });
  }
  return options;
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: id,
      result: {
        sessionId: "s1",
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        configOptions: configOptions(),
      },
    });
  } else if (method === "session/set_config_option") {
    if (marker) fs.appendFileSync(marker, String(params.value || "") + "\\n");
    if (params.configId === "model" && typeof params.value === "string") current = params.value;
    send({ jsonrpc: "2.0", id: id, result: { configOptions: configOptions() } });
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id: id, result: {} });
  }
});
rl.on("close", () => process.exit(0));
`;

const fixtureThoughtLevelExtractor: AcpModelThoughtLevelExtractor = (_modelId, modelMeta) => {
  const fixture =
    modelMeta && typeof modelMeta.fixture === "object" && modelMeta.fixture !== null
      ? (modelMeta.fixture as Record<string, unknown>)
      : undefined;
  const efforts = fixture?.efforts;
  if (!Array.isArray(efforts)) return undefined;
  const strings = efforts.filter((effort): effort is string => typeof effort === "string");
  if (strings.length === 0) return undefined;
  const defaultEffort = fixture?.defaultEffort;
  return {
    efforts: strings,
    ...(typeof defaultEffort === "string" ? { defaultEffort } : {}),
  };
};

describe("probeAcpCapabilities extractModelThoughtLevels", () => {
  async function runExtractorProbe(env: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "poracode-acp-extract-"));
    const marker = join(root, "set-config.txt");
    try {
      const result = await probeAcpCapabilities(
        process.execPath,
        ["-e", EXTRACTOR_FAKE_AGENT],
        process.cwd(),
        {
          env: { ...env, FAKE_SET_CONFIG_MARKER: marker },
          timeoutMs: 10_000,
          label: "extract-thought-levels",
          extractModelThoughtLevels: fixtureThoughtLevelExtractor,
        },
      );
      let calls: string[];
      try {
        calls = (await readFile(marker, "utf8")).split("\n").filter(Boolean);
      } catch {
        calls = [];
      }
      return { result, calls };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("resolves all 50 models from metadata with no probe cap and no config RPCs", async () => {
    const { result, calls } = await runExtractorProbe({ FAKE_MODEL_COUNT: "50" });

    expect(result?.models).toHaveLength(50);
    expect(calls).toEqual([]);
    const ladder = ["low", "high", "xhigh", "max"];
    expect(result?.modelEfforts).toEqual(
      Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`m${i}`, ladder])),
    );
    // m49's advertised default ("turbo") is not in its ladder, so the shared
    // normalization drops only that default; every other model keeps "high".
    expect(result?.modelDefaultEfforts).toEqual(
      Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`m${i}`, "high"])),
    );
    expect(result?.efforts).toEqual(ladder);
    expect(result?.defaultEffort).toBe("high");
  });

  it("falls back to setSessionConfigOption only for models without metadata", async () => {
    const { result, calls } = await runExtractorProbe({
      FAKE_MODEL_COUNT: "3",
      FAKE_META_MODE: "partial",
      FAKE_REASONING: "1",
    });

    const ladder = ["low", "high", "xhigh", "max"];
    expect(result?.modelEfforts).toEqual({ m0: ladder, m1: ["low", "high"], m2: ladder });
    expect(result?.modelDefaultEfforts).toEqual({ m0: "high", m1: "low", m2: "high" });
    expect(calls).toEqual(["m1"]);
  });
});
