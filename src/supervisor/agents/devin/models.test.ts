import { describe, expect, it, vi } from "vitest";
import type { ThreadConfig } from "@/shared/contracts";
import acpModelSelection from "./fixtures/contracts/acp-model-selection.json";
import {
  createDevinAcpModelResolver,
  DEVIN_CLOUD_DEFAULT_MODEL_ID,
  DevinAcpModelSelectionRejectedError,
  devinAcknowledgedModelCarriesEffort,
  devinModelCapabilities,
  parseDevinModelCatalog,
  resolveDevinAcpLaunchModel,
  resolveDevinAcpModel,
  resolveDevinAcpModelNegotiation,
  resolveDevinModel,
  type DevinAcpModelNegotiation,
  type DevinModelFamily,
} from "./models";

const fixtures = { acpModelSelection };

const families = parseDevinModelCatalog(
  JSON.stringify({
    families: [
      {
        family_label: "GPT-5.6 Sol",
        slug: "gpt-5.6-sol",
        variants: [
          {
            model_uid: "gpt-5-6-sol-medium",
            label: "GPT-5.6 Sol Medium Thinking",
          },
          { model_uid: "gpt-5-6-sol-none", label: "GPT-5.6 Sol No Thinking" },
          {
            model_uid: "gpt-5-6-sol-medium-priority",
            label: "GPT-5.6 Sol Medium Thinking Fast",
          },
          {
            model_uid: "gpt-5-6-sol-none-priority",
            label: "GPT-5.6 Sol No Thinking Fast",
          },
        ],
      },
      {
        family_label: "Claude Opus 4.5",
        slug: "claude-opus-4.5",
        variants: [
          { model_uid: "MODEL_CLAUDE_4_5_OPUS", label: "Claude Opus 4.5" },
          {
            model_uid: "MODEL_CLAUDE_4_5_OPUS_THINKING",
            label: "Claude Opus 4.5 Thinking",
          },
        ],
      },
      {
        family_label: "GLM-5.2",
        slug: "glm-5.2",
        variants: [
          { model_uid: "glm-5-2", label: "GLM-5.2 High" },
          { model_uid: "glm-5-2-max", label: "GLM-5.2 Max" },
          { model_uid: "glm-5-2-max-1m", label: "GLM-5.2 Max 1M" },
        ],
      },
      {
        family_label: "SWE-1.6 Fast",
        slug: "swe-1.6-fast",
        variants: [{ model_uid: "swe-1-6-fast", label: "SWE-1.6 Fast" }],
      },
    ],
  }),
);

// Live 3000.11.3 shape: one Fusion family whose variants are exact model
// pairs ("Left + Right"), each a first-class choice on the wire.
const fusionFamily = (label: string, uid: string) => ({
  model_uid: uid,
  label: `Fusion ${label}`,
});
const fusionCatalog = parseDevinModelCatalog(
  JSON.stringify({
    families: [
      {
        family_label: "Fusion",
        slug: "fusion",
        variants: [
          fusionFamily(
            "(Claude Fable 5.1 Medium + SWE-2 Medium)",
            "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium",
          ),
          fusionFamily(
            "(Claude Fable 5.1 High + SWE-2 High)",
            "fusion-claude-fable-5-1-high-sidekick-swe-2-high",
          ),
          fusionFamily(
            "(GPT-5.6 Sol Max + SWE-2 Max)",
            "fusion-gpt-5-6-sol-max-sidekick-swe-2-max",
          ),
        ],
      },
    ],
  }),
);

describe("Devin model families", () => {
  it("shows families once and declares independent effort, speed, thinking and context controls", () => {
    const caps = devinModelCapabilities(families);
    expect(caps).toEqual({
      defaultHiddenModels: [],
      models: [
        { id: "gpt-5-6-sol-medium", label: "GPT-5.6 Sol" },
        { id: "MODEL_CLAUDE_4_5_OPUS", label: "Claude Opus 4.5" },
        { id: "glm-5-2", label: "GLM-5.2" },
        { id: "swe-1-6-fast", label: "SWE-1.6 Fast" },
      ],
      efforts: ["none", "medium", "high", "max"],
      modelEfforts: {
        "gpt-5-6-sol-medium": ["none", "medium"],
        MODEL_CLAUDE_4_5_OPUS: [],
        "glm-5-2": ["high", "max"],
        "swe-1-6-fast": [],
      },
      modelDefaultEfforts: {
        "gpt-5-6-sol-medium": "medium",
        "glm-5-2": "high",
      },
      fastModels: ["gpt-5-6-sol-medium"],
      thinkingModels: ["MODEL_CLAUDE_4_5_OPUS"],
      contextSizes: [
        { id: "default", label: "Default" },
        { id: "1m", label: "1M" },
      ],
      modelContextSizes: {
        "gpt-5-6-sol-medium": ["default"],
        MODEL_CLAUDE_4_5_OPUS: ["default"],
        "glm-5-2": ["default", "1m"],
        "swe-1-6-fast": ["default"],
      },
    });
  });
  it("keeps every Fusion pair as its own exact picker choice instead of an empty effort", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const caps = devinModelCapabilities(fusionCatalog);
      // No pair is collapsed to an effort-less variant, and none of the exact
      // composite labels is dropped or reclassified as an unknown effort tier.
      expect(caps).toEqual({
        defaultHiddenModels: [],
        models: [
          {
            id: "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium",
            label: "(Claude Fable 5.1 Medium + SWE-2 Medium)",
          },
          {
            id: "fusion-claude-fable-5-1-high-sidekick-swe-2-high",
            label: "(Claude Fable 5.1 High + SWE-2 High)",
          },
          {
            id: "fusion-gpt-5-6-sol-max-sidekick-swe-2-max",
            label: "(GPT-5.6 Sol Max + SWE-2 Max)",
          },
        ],
        efforts: [],
        modelEfforts: {
          "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium": [],
        },
        modelDefaultEfforts: {},
        fastModels: [],
        thinkingModels: [],
        contextSizes: [
          { id: "default", label: "Default" },
          { id: "1m", label: "1M" },
        ],
        modelContextSizes: {
          "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium": ["default"],
        },
      });
      expect(warn).not.toHaveBeenCalled();
      expect(
        fusionCatalog.flatMap((family) => family.variants.map((variant) => variant.composite)),
      ).toEqual([
        "(Claude Fable 5.1 Medium + SWE-2 Medium)",
        "(Claude Fable 5.1 High + SWE-2 High)",
        "(GPT-5.6 Sol Max + SWE-2 Max)",
      ]);
    } finally {
      warn.mockRestore();
    }
  });
  it("keeps the full native Fast/1M suffix on composite labels so distinct pairs never collide", () => {
    // Live checkpoint shape: a Fusion pair and its Fast sibling differ ONLY by
    // the Fast marker (distinct wire UIDs). Stripping the marker before
    // display collapsed both to one label, distinguishable only by a leftover
    // double space — 150 such collisions on the live 3000.11.3 catalog.
    const catalog = parseDevinModelCatalog(
      JSON.stringify({
        families: [
          {
            family_label: "Fusion",
            slug: "fusion",
            variants: [
              fusionFamily(
                "(GPT-6.1 Sol High Thinking + SWE-2 Medium)",
                "fusion-gpt-6-1-sol-high-sidekick-swe-2-medium",
              ),
              fusionFamily(
                "(GPT-6.1 Sol High Thinking Fast + SWE-2 Medium)",
                "fusion-gpt-6-1-sol-high-fast-sidekick-swe-2-medium",
              ),
              fusionFamily(
                "(GLM-5.2 Max 1M + SWE-2 Medium)",
                "fusion-glm-5-2-max-1m-sidekick-swe-2-medium",
              ),
            ],
          },
        ],
      }),
    );
    const caps = devinModelCapabilities(catalog);
    // Every distinct configuration keeps its own verbatim native label —
    // Fast/1M preserved, no double-space artifact, nothing deduped.
    expect(caps.models.map((m) => m.label)).toEqual([
      "(GPT-6.1 Sol High Thinking + SWE-2 Medium)",
      "(GPT-6.1 Sol High Thinking Fast + SWE-2 Medium)",
      "(GLM-5.2 Max 1M + SWE-2 Medium)",
    ]);
    const family = (catalog as readonly DevinModelFamily[])[0]!;
    expect(new Set(family.variants.map((v) => v.composite)).size).toBe(family.variants.length);
    expect(family.variants.map((v) => v.composite)).not.toContain(
      "(GPT-6.1 Sol High Thinking  + SWE-2 Medium)",
    );
  });
  it("classifies ordinary effort/Fast/context suffixes as folded controls, never composites", () => {
    const devinFamilies = families as readonly DevinModelFamily[];
    const solFamily = devinFamilies[0]!;
    const glmFamily = devinFamilies[2]!;
    // "…Medium Thinking Fast" folds to effort + speed; "…Max 1M" folds to
    // effort + context. Neither becomes an opaque composite entry, so the
    // shared controls keep resolving them (resolution covered above).
    expect(solFamily.variants.find((v) => v.id === "gpt-5-6-sol-medium-priority")).toEqual({
      id: "gpt-5-6-sol-medium-priority",
      label: "GPT-5.6 Sol Medium Thinking Fast",
      effort: "medium",
      thinking: false,
      fast: true,
      context: "default",
    });
    expect(glmFamily.variants.find((v) => v.id === "glm-5-2-max-1m")).toEqual({
      id: "glm-5-2-max-1m",
      label: "GLM-5.2 Max 1M",
      effort: "max",
      thinking: false,
      fast: false,
      context: "1m",
    });
  });
  it("preserves an unrecognized tier as an exact provider variant without warning or loss", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const catalog = parseDevinModelCatalog(
        JSON.stringify({
          families: [
            {
              family_label: "GPT-5.6 Sol",
              slug: "gpt-5.6-sol",
              variants: [
                {
                  model_uid: "gpt-5-6-sol-medium",
                  label: "GPT-5.6 Sol Medium Thinking",
                },
                {
                  model_uid: "gpt-5-6-sol-ultra",
                  label: "GPT-5.6 Sol Ultra Thinking",
                },
              ],
            },
          ],
        }),
      );
      // The provider's own label is preserved verbatim as a composite variant
      // so the exact tier stays selectable and nothing is logged as unknown.
      expect(catalog[0]!.variants[1]).toEqual({
        id: "gpt-5-6-sol-ultra",
        label: "GPT-5.6 Sol Ultra Thinking",
        effort: "",
        thinking: false,
        composite: "Ultra Thinking",
        fast: false,
        context: "default",
      });
      const caps = devinModelCapabilities(catalog);
      expect(caps.models.map((m) => m.id)).toEqual(["gpt-5-6-sol-medium", "gpt-5-6-sol-ultra"]);
      expect(caps.models[1]).toEqual({
        id: "gpt-5-6-sol-ultra",
        label: "Ultra Thinking",
      });
      expect(caps.modelEfforts["gpt-5-6-sol-medium"]).toEqual(["medium"]);
      expect(caps.modelDefaultEfforts).toEqual({
        "gpt-5-6-sol-medium": "medium",
      });
      expect(resolveDevinModel({ model: "gpt-5-6-sol-ultra" }, catalog)).toBe("gpt-5-6-sol-ultra");
      // An explicit effort cannot silently switch the tier away from the
      // stored provider choice.
      expect(() =>
        resolveDevinModel({ model: "gpt-5-6-sol-ultra", effort: "medium" }, catalog),
      ).toThrow("Unsupported model configuration");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it("parses a fresh catalog on reload so an updated binary replaces families", () => {
    const reloaded = parseDevinModelCatalog(
      JSON.stringify({
        families: [
          {
            family_label: "GLM-5.2",
            slug: "glm-5.2",
            variants: [{ model_uid: "glm-5-2-next", label: "GLM-5.2 Max" }],
          },
        ],
      }),
    );
    expect(reloaded).not.toBe(families);
    expect(reloaded).toEqual([
      {
        id: "glm-5-2-next",
        label: "GLM-5.2",
        slug: "glm-5.2",
        variants: [
          {
            id: "glm-5-2-next",
            label: "GLM-5.2 Max",
            effort: "max",
            thinking: false,
            fast: false,
            context: "default",
          },
        ],
      },
    ]);
  });
  it("resolves the live ACP config option using provider IDs", () => {
    expect(
      resolveDevinAcpModel(families, { model: "gpt-5-6-sol-medium", fast: true }, [
        {
          id: "model",
          type: "select",
          category: "model",
          currentValue: "gpt-5-6-sol-medium",
          options: [],
        },
      ]),
    ).toEqual({
      configId: "model",
      value: "gpt-5-6-sol-medium-priority",
      currentValue: "gpt-5-6-sol-medium",
    });
  });
  it("rejects an explicit unaccepted selection with a typed error, not a silent retain", () => {
    const liveOptions = [
      {
        id: "model",
        type: "select",
        category: "model",
        currentValue: "swe-2-high",
        options: [{ value: "swe-2-high", name: "SWE-2 High" }],
      },
    ];
    const rejections: Array<Extract<DevinAcpModelNegotiation, { status: "rejected-by-session" }>> =
      [];
    const resolve = createDevinAcpModelResolver({
      families,
      onRejected: (rejection) => rejections.push(rejection),
    });
    // An explicit selection the session does not offer throws: returning
    // `undefined` would let the shared turn path fall back to the legacy
    // `session/set_model` request and swallow the mismatch, prompting on a
    // different model than the user picked.
    expect(() => resolve({ model: "swe-2-max" }, liveOptions)).toThrowError(
      DevinAcpModelSelectionRejectedError,
    );
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toEqual({
      status: "rejected-by-session",
      requested: "swe-2-max",
      stored: "swe-2-max",
      accepted: ["swe-2-high"],
      agentValue: "swe-2-high",
    });
    // The thrown error carries the full negotiation payload for the host's
    // rejection copy.
    let caught: unknown;
    try {
      resolve({ model: "swe-2-max" }, liveOptions);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DevinAcpModelSelectionRejectedError);
    expect((caught as DevinAcpModelSelectionRejectedError).rejection).toEqual({
      status: "rejected-by-session",
      requested: "swe-2-max",
      stored: "swe-2-max",
      accepted: ["swe-2-high"],
      agentValue: "swe-2-high",
    });
    // The callback fires before the throw so a host notification can surface
    // the rollback context; it is never a substitute for the throw.
    // Offered value resolves without touching the rejection path.
    expect(resolve({ model: "swe-2-high" }, liveOptions)).toEqual({
      configId: "model",
      value: "swe-2-high",
      currentValue: "swe-2-high",
    });
    expect(rejections).toHaveLength(2);
    // No option: model ownership stays with the agent/argv — no throw, no push.
    expect(resolve({ model: "swe-2-high" }, [])).toBeUndefined();
    expect(rejections).toHaveLength(2);
    // An empty stored model is no explicit selection: no push, no rejection.
    expect(resolve({ model: "" }, liveOptions)).toBeUndefined();
    expect(rejections).toHaveLength(2);
    // Callback-free composition throws the same typed error.
    const silent = createDevinAcpModelResolver({ families });
    expect(() => silent({ model: "swe-2-max" }, liveOptions)).toThrowError(
      DevinAcpModelSelectionRejectedError,
    );
  });
});

it("preserves distinct pricing descriptions including free variants in the family catalog", () => {
  const data = parseDevinModelCatalog(
    JSON.stringify({
      families: [
        {
          family_label: "Family",
          slug: "family",
          variants: [
            {
              model_uid: "family-high",
              label: "Family High",
              cost_tier: "Free",
            },
            {
              model_uid: "family-max",
              label: "Family Max",
              cost_summary: "$1 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output",
            },
            {
              model_uid: "family-low",
              label: "Family Low",
              cost_summary: "$1 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output",
            },
          ],
        },
      ],
    }),
  );
  const caps = devinModelCapabilities(data);
  expect(caps.models).toEqual([
    {
      id: "family-high",
      label: "Family",
      description: "Free\n$1 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output",
    },
  ]);
});

it("carries no pricing description on Fusion entries; the pair label names both models", () => {
  const data = parseDevinModelCatalog(
    JSON.stringify({
      families: [
        {
          family_label: "Fusion",
          slug: "fusion",
          variants: [
            {
              model_uid: "fusion-a-b",
              label: "Fusion (A Medium + B High)",
              cost_summary: "$1 / 1M Input",
            },
            {
              model_uid: "fusion-c-d",
              label: "Fusion (C Max + D Max)",
              cost_summary: "$2 / 1M Input",
            },
          ],
        },
      ],
    }),
  );
  const caps = devinModelCapabilities(data);
  expect(caps.models).toEqual([
    { id: "fusion-a-b", label: "(A Medium + B High)" },
    { id: "fusion-c-d", label: "(C Max + D Max)" },
  ]);
});

// ── Live negotiated-menu semantics (real capture) ─────────────────────────

/**
 * Live `devin acp` 3000.11.3 capture (no-prompt probe, public model ids
 * only): the ACP `model` menu is the ADVERTISED representatives and
 * `thought_level` is a SEPARATE select whose ladder depends on the active
 * model. The CLI catalog below is the probe-informed reconstruction of the
 * effort-folded variant ids (e.g. `swe-1-7-max`) that the live menu does NOT
 * advertise — exactly the mapping that used to reject valid GUI selections.
 */
const liveMenu = fixtures.acpModelSelection.sessionNew.model.values;
const liveThought = fixtures.acpModelSelection.sessionNew.thoughtLevel;
const liveOption = (currentValue = "swe-2-high") => [
  {
    id: "model",
    type: "select",
    category: "model",
    currentValue,
    options: liveMenu.map((value) => ({ value })),
  },
];
const liveOptionWithThought = (currentValue = "swe-2-high") => [
  ...liveOption(currentValue),
  {
    id: "thought_level",
    type: "select",
    category: "thought_level",
    currentValue: liveThought.currentValue,
    options: liveThought.values.map((value) => ({ value })),
  },
];
const foldedCatalog: DevinModelFamily[] = [
  {
    id: "swe-1-7",
    label: "SWE 1.7",
    variants: [
      {
        id: "swe-1-7",
        effort: "",
        thinking: false,
        fast: false,
        context: "default",
      },
      {
        id: "swe-1-7-medium",
        effort: "medium",
        thinking: false,
        fast: false,
        context: "default",
      },
      {
        id: "swe-1-7-max",
        effort: "max",
        thinking: false,
        fast: false,
        context: "default",
      },
      {
        id: "swe-1-7-lightning-medium",
        effort: "medium",
        thinking: false,
        fast: true,
        context: "default",
      },
    ],
  },
  {
    id: "glm-5-2",
    label: "GLM 5.2",
    variants: [
      {
        id: "glm-5-2",
        effort: "high",
        thinking: false,
        fast: false,
        context: "default",
      },
      {
        id: "glm-5-2-1m",
        effort: "high",
        thinking: false,
        fast: false,
        context: "1m",
      },
    ],
  },
  {
    id: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    variants: [
      {
        id: "claude-opus-4-6",
        effort: "",
        thinking: false,
        fast: false,
        context: "default",
      },
      {
        id: "claude-opus-4-6-thinking",
        effort: "",
        thinking: true,
        fast: false,
        context: "default",
      },
      {
        id: "claude-opus-4-6-1m",
        effort: "",
        thinking: false,
        fast: false,
        context: "1m",
      },
    ],
  },
];

describe("resolveDevinAcpModelNegotiation", () => {
  describe("resolves the UI-selected family onto the advertised representative without folding effort into the id", () => {
    it("family swe-1-7 with a max effort", () => {
      // The live-captured regression: the CLI catalog folds effort into
      // variant UIDs, so family swe-1-7 + effort max used to map to
      // `swe-1-7-max` — an id the session menu does not offer — and rejected a
      // valid GUI selection before any prompt. The ACP namespace keeps ONE
      // advertised representative per family; effort rides the SEPARATE
      // thought_level control the shared sync pushes after the model, so the
      // pushed value never carries the folded id or the ladder.
      expect(
        resolveDevinAcpModelNegotiation(
          foldedCatalog,
          { model: "swe-1-7", effort: "max" },
          liveOptionWithThought(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "swe-1-7-medium",
        currentValue: "swe-2-high",
      });
    });
  });

  describe("sends an accepted raw id verbatim (variant, pair, or private id)", () => {
    it("a private id the menu advertises", () => {
      expect(
        resolveDevinAcpModelNegotiation(foldedCatalog, { model: "kimi-k3-high" }, liveOption()),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "kimi-k3-high",
        currentValue: "swe-2-high",
      });
    });

    it("an exact Fusion pair the menu advertises", () => {
      const pair = "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium";
      expect(resolveDevinAcpModelNegotiation(foldedCatalog, { model: pair }, liveOption())).toEqual(
        {
          status: "applied",
          configId: "model",
          value: pair,
          currentValue: "swe-2-high",
        },
      );
    });
  });

  describe("maps context and fast requests only when the menu advertises a faithful variant", () => {
    it("a 1M context variant the family advertises", () => {
      // GLM 5.2's 1M variant IS advertised: the context choice maps onto it.
      expect(
        resolveDevinAcpModelNegotiation(
          foldedCatalog,
          { model: "glm-5-2", contextSize: "1m" },
          liveOption(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "glm-5-2-1m",
        currentValue: "swe-2-high",
      });
    });

    it("the Lightning variant for Fast", () => {
      // SWE 1.7's fast variant IS advertised (Lightning).
      expect(
        resolveDevinAcpModelNegotiation(
          foldedCatalog,
          { model: "swe-1-7", fast: true },
          liveOption(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "swe-1-7-lightning-medium",
        currentValue: "swe-2-high",
      });
    });

    it("thinking with no faithful variant", () => {
      // A thinking request against a family whose accepted variants are all
      // non-thinking has NO faithful mapping: rejected, never downgraded.
      const noThinkingMenu = liveOption().map((option) => ({
        ...option,
        options: [{ value: "swe-1-7-medium" }, { value: "swe-1-7-max" }],
      }));
      expect(
        resolveDevinAcpModelNegotiation(
          foldedCatalog,
          { model: "swe-1-7", thinking: true },
          noThinkingMenu,
        ),
      ).toEqual({
        status: "rejected-by-session",
        requested: "swe-1-7",
        stored: "swe-1-7",
        accepted: ["swe-1-7-medium", "swe-1-7-max"],
        agentValue: "swe-2-high",
      });
    });
  });

  describe("rejects an effort the menu cannot honor in id or thought level, never drops it", () => {
    it("max effort without a thought-level select", () => {
      // No thought_level option on this session and no id-encoded variant for
      // `max`: the effort would be silently dropped — reject instead.
      expect(
        resolveDevinAcpModelNegotiation(
          foldedCatalog,
          { model: "swe-1-7", effort: "max" },
          liveOption("swe-1-7-medium"),
        ),
      ).toEqual({
        status: "rejected-by-session",
        requested: "swe-1-7-max",
        stored: "swe-1-7",
        accepted: liveMenu,
        agentValue: "swe-1-7-medium",
      });
    });

    it("the same effort with a thought-level select", () => {
      // With a thought_level option present, the SAME combination applies:
      // the representative carries the family, the thought push carries max.
      expect(
        resolveDevinAcpModelNegotiation(
          foldedCatalog,
          { model: "swe-1-7", effort: "max" },
          liveOptionWithThought(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "swe-1-7-medium",
        currentValue: "swe-2-high",
      });
    });
  });

  describe("carries an effort-less accepted model's effort on thought_level only", () => {
    const effortless: DevinModelFamily[] = [
      ...foldedCatalog,
      {
        id: "adaptive",
        label: "Adaptive",
        variants: [
          {
            id: "adaptive",
            effort: "",
            thinking: false,
            fast: false,
            context: "default",
          },
        ],
      },
    ];
    const menuWithAdaptive = (options: ReturnType<typeof liveOption>) =>
      options.map((option) =>
        option.id === "model"
          ? { ...option, options: [...option.options, { value: "adaptive" }] }
          : option,
      );

    it("with a thought-level select on the session", () => {
      // "adaptive" is accepted verbatim and the catalog encodes no tier for
      // it: with the thought_level select present the effort rides that
      // carrier.
      expect(
        resolveDevinAcpModelNegotiation(
          effortless,
          { model: "adaptive", effort: "medium" },
          menuWithAdaptive(liveOptionWithThought()),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "adaptive",
        currentValue: "swe-2-high",
      });
    });

    it("without one", () => {
      // Without the carrier the request is a visible session rejection.
      expect(
        resolveDevinAcpModelNegotiation(
          effortless,
          { model: "adaptive", effort: "medium" },
          menuWithAdaptive(liveOption()),
        ),
      ).toEqual({
        status: "rejected-by-session",
        requested: "adaptive",
        stored: "adaptive",
        accepted: [...liveMenu, "adaptive"],
        agentValue: "swe-2-high",
      });
    });
  });

  describe("keeps opaque Fusion pairs verbatim and refuses to substitute a family variant", () => {
    const pairCatalog: DevinModelFamily[] = [
      {
        id: "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium",
        label: "Fusion",
        variants: [
          {
            id: "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium",
            composite: "Fable 5.1 Medium + SWE-2 Medium",
            effort: "",
            thinking: false,
            fast: false,
            context: "default",
          },
          {
            id: "fusion-claude-opus-5-high-sidekick-swe-2-high",
            composite: "Opus 5 High + SWE-2 High",
            effort: "",
            thinking: false,
            fast: false,
            context: "default",
          },
        ],
      },
    ];
    const storedPair = "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium";

    it("a stored pair the menu no longer offers", () => {
      // A stored pair the menu no longer offers must reject, never swap to a
      // laddered variant of the same Fusion family.
      const fusionMenu = liveOption().map((option) => ({
        ...option,
        options: [{ value: "fusion-claude-opus-5-high-sidekick-swe-2-high" }],
      }));
      expect(
        resolveDevinAcpModelNegotiation(pairCatalog, { model: storedPair }, fusionMenu),
      ).toEqual({
        status: "rejected-by-session",
        requested: storedPair,
        stored: storedPair,
        accepted: ["fusion-claude-opus-5-high-sidekick-swe-2-high"],
        agentValue: "swe-2-high",
      });
    });

    it("an effort on an offered pair", () => {
      // Laddered controls never compose onto an offered pair either.
      const offeredPair = liveOption().map((option) => ({
        ...option,
        options: [{ value: storedPair }],
      }));
      expect(() =>
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: storedPair, effort: "max" },
          offeredPair,
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });
  });

  describe("launches the exact live Fusion pair for the composer's all-off config and still refuses real switches", () => {
    // SOURCE+LIVE checkpoint: the real 3000.11.3 menu offers the pair the app
    // model picker selected, and the composer submits it with inert OFF/default
    // seeds — the exact shape that used to reject the turn with "unsupported
    // model configuration".
    const pair = "fusion-gpt-6-astra-high-sidekick-swe-2-high";
    const livePairCatalog = parseDevinModelCatalog(
      JSON.stringify({
        families: [
          {
            family_label: "Fusion",
            slug: "fusion",
            variants: [
              {
                model_uid: pair,
                label: "Fusion (GPT-6 Astra High Thinking + SWE-2 High)",
              },
            ],
          },
        ],
      }),
    );
    const allOff = {
      model: pair,
      effort: "",
      contextSize: "",
      fast: false,
      thinking: false,
    };
    const pairCurrentOptions = () =>
      liveOption().map((option) =>
        option.id === "model" ? { ...option, currentValue: pair } : option,
      );

    it("the composer's all-off seeds", () => {
      // The pair is advertised in the LIVE menu fixture: applied verbatim.
      expect(resolveDevinAcpModelNegotiation(livePairCatalog, allOff, liveOption())).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: "swe-2-high",
      });
    });

    it("default-spelled inert seeds", () => {
      // "default" spellings of the same inert seeds behave identically.
      expect(
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          {
            model: pair,
            effort: "default",
            contextSize: "default",
            fast: false,
            thinking: false,
          },
          liveOption(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: "swe-2-high",
      });
    });

    it("through the resolver seam the structured session composes", () => {
      expect(
        createDevinAcpModelResolver({ families: livePairCatalog })(allOff, liveOption()),
      ).toEqual({
        configId: "model",
        value: pair,
        currentValue: "swe-2-high",
      });
    });

    it("a meaningful medium effort", () => {
      // Meaningful switches still fail visibly on a session with NO
      // thought-level select — including the pre-fix stored seed of effort
      // "medium" the old global-ladder fallback produced: an effort with no
      // native carrier is thrown, never dropped.
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          {
            model: pair,
            effort: "medium",
            contextSize: "",
            fast: false,
            thinking: false,
          },
          pairCurrentOptions(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("a high effort", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, effort: "high" },
          pairCurrentOptions(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("Fast requested", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, fast: true },
          pairCurrentOptions(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("thinking requested", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, thinking: true },
          pairCurrentOptions(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("a 1M window requested", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, contextSize: "1m" },
          pairCurrentOptions(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });
  });

  describe("carries a composite effort on the real thought-level selector and repeats it after the native echo", () => {
    // SOURCE+LIVE checkpoint L (tmp/devin/checkpoint-l-*): the first prompt on
    // the exact Fusion pair succeeded with an inert effort, the native session
    // then ECHOED thought_level "high" into the persisted config, and the
    // repeat submit with that stored effort failed "Unsupported model
    // configuration" — because the negotiation treated every meaningful
    // control as uncarryable. The real pair session exposes a separate
    // thought_level select with FIVE choices, and a standard write of "low"
    // was accepted and echoed on the SAME model id.
    const pair = "fusion-gpt-6-astra-high-sidekick-swe-2-high";
    const livePairCatalog = parseDevinModelCatalog(
      JSON.stringify({
        families: [
          {
            family_label: "Fusion",
            slug: "fusion",
            variants: [
              {
                model_uid: pair,
                label: "Fusion (GPT-6 Astra High Thinking + SWE-2 High)",
              },
            ],
          },
        ],
      }),
    );
    // Real checkpoint-L ladder (checkpoint-l-pair-low-native-echo.json):
    // low/medium/high/xhigh/max, current "high".
    const optionWithPairThought = (thoughtCurrent = "high") => [
      ...liveOption(),
      {
        id: "thought_level",
        type: "select",
        category: "thought_level",
        currentValue: thoughtCurrent,
        options: ["low", "medium", "high", "xhigh", "max"].map((value) => ({
          value,
        })),
      },
    ];
    const pairCurrentWithThought = () =>
      optionWithPairThought().map((option) =>
        option.id === "model" ? { ...option, currentValue: pair } : option,
      );

    // The native echo: the stored config now carries a MEANINGFUL effort on
    // the exact pair. The negotiation applies the pair verbatim — the effort
    // rides the thought-level select the shared sync validates and pushes.
    it("the echoed high effort", () => {
      expect(
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          {
            model: pair,
            effort: "high",
            contextSize: "",
            fast: false,
            thinking: false,
          },
          optionWithPairThought(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: "swe-2-high",
      });
    });

    it("a low effort", () => {
      expect(
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          {
            model: pair,
            effort: "low",
            contextSize: "",
            fast: false,
            thinking: false,
          },
          optionWithPairThought(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: "swe-2-high",
      });
    });

    it("a max effort", () => {
      expect(
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          {
            model: pair,
            effort: "max",
            contextSize: "",
            fast: false,
            thinking: false,
          },
          optionWithPairThought(),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: "swe-2-high",
      });
    });

    it("through the resolver seam the structured session composes", () => {
      // The same shapes stay applied on the resolver seam — the first AND the
      // repeat submit resolve.
      expect(
        createDevinAcpModelResolver({ families: livePairCatalog })(
          {
            model: pair,
            effort: "high",
            contextSize: "",
            fast: false,
            thinking: false,
          },
          optionWithPairThought(),
        ),
      ).toEqual({ configId: "model", value: pair, currentValue: "swe-2-high" });
    });

    // Non-effort laddered controls still compose onto nothing, carrier or
    // not, and an effort bundled with one is thrown, not partially carried.
    it("Fast bundled with a carriable effort", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, effort: "high", fast: true },
          pairCurrentWithThought(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("thinking bundled with a carriable effort", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, effort: "high", thinking: true },
          pairCurrentWithThought(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("a 1M window bundled with a carriable effort", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, effort: "high", contextSize: "1m" },
          pairCurrentWithThought(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("Fast alone", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, fast: true },
          pairCurrentWithThought(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("thinking alone", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, thinking: true },
          pairCurrentWithThought(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("a 1M window alone", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, contextSize: "1m" },
          pairCurrentWithThought(),
        ),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("a pair the menu stopped offering", () => {
      // A pair the menu stopped offering is a typed session rejection even with
      // a carrier-borne effort — never a substitution with another choice.
      const movedMenu = optionWithPairThought().map((option) =>
        option.id === "model" ? { ...option, options: [{ value: "swe-2-high" }] } : option,
      );
      expect(
        resolveDevinAcpModelNegotiation(
          livePairCatalog,
          { model: pair, effort: "high" },
          movedMenu,
        ),
      ).toEqual({
        status: "rejected-by-session",
        requested: pair,
        stored: pair,
        accepted: ["swe-2-high"],
        agentValue: "swe-2-high",
      });
    });
  });

  describe("prefers the plain representative for an unqualified family choice", () => {
    it("an unqualified family choice", () => {
      // Without explicit fast/context/thinking, a family selection must not
      // land on a specialty variant (Lightning/1M) by accident.
      expect(
        resolveDevinAcpModelNegotiation(foldedCatalog, { model: "claude-opus-4-6" }, liveOption()),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "claude-opus-4-6",
        currentValue: "swe-2-high",
      });
    });
  });

  describe("surfaces session-side model rejection as a typed negotiation outcome", () => {
    const liveOptions = [
      {
        id: "model",
        type: "select",
        category: "model",
        currentValue: "swe-2-high",
        options: [
          { value: "swe-2-high", name: "SWE-2 High" },
          { value: "swe-2-max", name: "SWE-2 Max" },
        ],
      },
    ];

    it("a raw id offered by the session", () => {
      // Applied push carries the seam shape.
      expect(
        resolveDevinAcpModelNegotiation(families, { model: "swe-2-max" }, liveOptions),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "swe-2-max",
        currentValue: "swe-2-high",
      });
    });

    it("a stored choice the session rejects", () => {
      // A stored model the session does not offer is a rejection with the full
      // negotiation context — requested, stored, accepted set, agent value —
      // so the host can surface a rollback instead of silently retaining.
      expect(
        resolveDevinAcpModelNegotiation(families, { model: "glm-5-2", effort: "max" }, liveOptions),
      ).toEqual({
        status: "rejected-by-session",
        requested: "glm-5-2-max",
        stored: "glm-5-2",
        accepted: ["swe-2-high", "swe-2-max"],
        agentValue: "swe-2-high",
      });
    });

    it("a session without a model selector", () => {
      // No model option on the session: model ownership stays with CLI argv.
      expect(resolveDevinAcpModelNegotiation(families, { model: "swe-2-max" }, [])).toEqual({
        status: "no-model-option",
      });
    });
  });

  describe("keeps the CLI fold only as the unreadable-menu fallback", () => {
    it("a Fast variant with an empty live menu", () => {
      // No flattened values to negotiate against: argv-identical catalog
      // semantics, including its typed rejection of impossible combinations.
      expect(
        resolveDevinAcpModelNegotiation(families, { model: "gpt-5-6-sol-medium", fast: true }, [
          {
            id: "model",
            type: "select",
            category: "model",
            currentValue: "x",
            options: [],
          },
        ]),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "gpt-5-6-sol-medium-priority",
        currentValue: "x",
      });
    });

    it("an unsupported pair effort without a live menu", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          [
            {
              id: "fusion-left-right",
              label: "Fusion",
              variants: [
                {
                  id: "fusion-left-right",
                  composite: "Left + Right",
                  effort: "",
                  thinking: false,
                  fast: false,
                  context: "default",
                },
              ],
            },
          ],
          { model: "fusion-left-right", effort: "max" },
          [
            {
              id: "model",
              type: "select",
              category: "model",
              currentValue: "x",
              options: [],
            },
          ],
        ),
      ).toThrowError(/Unsupported model configuration/);
    });
  });
});

describe("Devin ACP launch resolution", () => {
  // The checkpoint-L pair: a saved config legitimately carries a non-empty
  // effort once the native thought-level write echoed it into the persisted
  // config. The ACP launch must not reject that pre-open, before the strict
  // post-open validation can run.
  const pair = "fusion-gpt-6-astra-high-sidekick-swe-2-high";
  const livePairCatalog = parseDevinModelCatalog(
    JSON.stringify({
      families: [
        {
          family_label: "Fusion",
          slug: "fusion",
          variants: [
            {
              model_uid: pair,
              label: "Fusion (GPT-6 Astra High Thinking + SWE-2 High)",
            },
          ],
        },
      ],
    }),
  );
  const adaptiveCatalog = parseDevinModelCatalog(
    JSON.stringify({
      families: [
        {
          family_label: "Adaptive",
          slug: "adaptive",
          variants: [{ model_uid: "adaptive", label: "Adaptive" }],
        },
        {
          family_label: "SWE-2",
          slug: "swe-2",
          variants: [
            { model_uid: "swe-2-high", label: "SWE-2 High" },
            { model_uid: "swe-2-medium", label: "SWE-2 Medium" },
          ],
        },
      ],
    }),
  );

  describe("keeps a saved composite effort and the exact pair id for post-open validation", () => {
    // The native-echo shape: composite + meaningful effort resolves to the
    // EXACT pair id instead of throwing pre-open. Inert seeds behave the
    // same, so the composer's all-off submit is unaffected.
    it("the echoed high effort", () => {
      expect(
        resolveDevinAcpLaunchModel(livePairCatalog, {
          model: pair,
          effort: "high",
          contextSize: "",
          fast: false,
          thinking: false,
        }),
      ).toBe(pair);
    });

    it("inert empty seeds", () => {
      expect(
        resolveDevinAcpLaunchModel(livePairCatalog, {
          model: pair,
          effort: "",
          contextSize: "",
          fast: false,
          thinking: false,
        }),
      ).toBe(pair);
    });

    it("a low effort", () => {
      // The family id of an all-composite family is its first pair: the same
      // exact-choice deferral applies.
      expect(
        resolveDevinAcpLaunchModel(livePairCatalog, {
          model: pair,
          effort: "low",
        }),
      ).toBe(pair);
    });
  });

  describe("still fails the ACP open pre-negotiation on controls the pair cannot carry", () => {
    it("thinking requested", () => {
      expect(() =>
        resolveDevinAcpLaunchModel(livePairCatalog, {
          model: pair,
          thinking: true,
        }),
      ).toThrowError("Unsupported model configuration for Fusion");
    });

    it("a 1M window requested", () => {
      expect(() =>
        resolveDevinAcpLaunchModel(livePairCatalog, {
          model: pair,
          contextSize: "1m",
        }),
      ).toThrowError("Unsupported model configuration for Fusion");
    });
  });

  describe("defers a meaningful effort on an effort-less regular family to the post-open carrier", () => {
    // An explicit effort is retained for validation against any live select;
    // the argv cannot encode a tier absent from this catalog family.
    // The one-shot/Terminal fold stays strict.
    it("a medium effort", () => {
      expect(
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "medium",
        }),
      ).toBe("adaptive");
    });

    it("a max effort", () => {
      expect(
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "max",
        }),
      ).toBe("adaptive");
    });

    it("the default effort", () => {
      expect(
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "default",
        }),
      ).toBe("adaptive");
    });

    it("an empty effort", () => {
      expect(
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "",
        }),
      ).toBe("adaptive");
    });

    it("inert seeds alongside the effort", () => {
      // The composer's inert seeds alongside the defaulted effort are unaffected.
      expect(
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "medium",
          contextSize: "",
          fast: false,
          thinking: false,
        }),
      ).toBe("adaptive");
    });

    it("thinking the family cannot carry", () => {
      // Controls the family cannot carry still fail before spawn.
      expect(() =>
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "medium",
          thinking: true,
        }),
      ).toThrowError("Unsupported model configuration for Adaptive");
    });

    it("a 1M window the family cannot carry", () => {
      expect(() =>
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "adaptive",
          effort: "medium",
          contextSize: "1m",
        }),
      ).toThrowError("Unsupported model configuration for Adaptive");
    });

    it("a tier the laddered family never encodes", () => {
      // A laddered family keeps the strict fold: a tier its catalog never
      // encodes is still rejected.
      expect(() =>
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "swe-2-high",
          effort: "low",
        }),
      ).toThrowError("Unsupported model configuration for SWE-2");
    });

    it("an encoded tier on the laddered family", () => {
      // …and encoded tiers still fold into the id.
      expect(
        resolveDevinAcpLaunchModel(adaptiveCatalog, {
          model: "swe-2-high",
          effort: "medium",
        }),
      ).toBe("swe-2-medium");
    });
  });

  describe("resolveDevinAcpLaunchModel", () => {
    describe("keeps the strict CLI fold for regular families and their mismatches", () => {
      it("a regular family with Fast requested", () => {
        // Non-composite mapping and its typed rejection are unchanged — the
        // deferral is composite-effort only.
        expect(
          resolveDevinAcpLaunchModel(families, {
            model: "gpt-5-6-sol-medium",
            fast: true,
          }),
        ).toBe("gpt-5-6-sol-medium");
      });

      it("high effort with an unsupported 1M window", () => {
        expect(() =>
          resolveDevinAcpLaunchModel(families, {
            model: "glm-5-2",
            effort: "high",
            contextSize: "1m",
          }),
        ).toThrowError(/Unsupported model configuration/);
      });
    });
  });

  describe("resolveDevinModel", () => {
    describe("keeps the strict CLI fold for regular families and their mismatches", () => {
      it("explicit pair effort on the strict CLI path", () => {
        // The strict fold behind the Terminal/one-shot lanes still rejects an
        // explicit effort on the same pair — only the ACP lane defers it.
        expect(() =>
          resolveDevinModel({ model: pair, effort: "high" }, livePairCatalog),
        ).toThrowError(/Unsupported model configuration/);
      });

      it("an effort-less regular family's explicit effort", () => {
        // The strict fold encodes no tier for Adaptive either: the launch
        // deferral never reaches this lane.
        expect(() =>
          resolveDevinModel({ model: "adaptive", effort: "medium" }, adaptiveCatalog),
        ).toThrowError("Unsupported model configuration for Adaptive");
      });
    });
  });
});

describe("Devin cloud model resolution", () => {
  const cloudOptions = [
    {
      id: "devin_version",
      type: "select",
      currentValue: "devin-2-5",
      options: [{ value: "devin-2-5" }, { value: "devin-ultra" }, { value: "devin-auto" }],
    },
  ];

  describe("resolves the private native-default intent to the live current cloud version", () => {
    it("a session advertising the version option", () => {
      // The sentinel is an INTENT, never a wire id: it resolves to the
      // option's own current value (a verifiable no-op set), never an
      // invented model id sent native.
      expect(
        createDevinAcpModelResolver({ families: [], cloud: true })(
          { model: DEVIN_CLOUD_DEFAULT_MODEL_ID },
          cloudOptions,
        ),
      ).toEqual({
        configId: "devin_version",
        value: "devin-2-5",
        currentValue: "devin-2-5",
      });
    });

    it("a session without the version option", () => {
      // No version option on the session: omit (the agent keeps its default;
      // strict selection surfaces the gap).
      expect(
        createDevinAcpModelResolver({ families: [], cloud: true })(
          { model: DEVIN_CLOUD_DEFAULT_MODEL_ID },
          [],
        ),
      ).toBeUndefined();
    });
  });

  describe("pushes an explicit cloud version only when the live menu advertises it exactly", () => {
    it("an advertised version", () => {
      expect(
        createDevinAcpModelResolver({ families: [], cloud: true })(
          { model: "devin-ultra" },
          cloudOptions,
        ),
      ).toEqual({
        configId: "devin_version",
        value: "devin-ultra",
        currentValue: "devin-2-5",
      });
    });

    it("a local catalog id the cloud menu does not advertise", () => {
      // The local CLI catalog is NEVER consulted on the cloud relay.
      const rejections: string[] = [];
      expect(() =>
        createDevinAcpModelResolver({
          families: foldedCatalog,
          cloud: true,
          onRejected: (rejection) => rejections.push(rejection.requested),
        })({ model: "swe-1-7-medium" }, cloudOptions),
      ).toThrowError(DevinAcpModelSelectionRejectedError);
      expect(rejections).toEqual(["swe-1-7-medium"]);
    });
  });
});

describe("Devin independent ACP Fast carrier", () => {
  const pair = "fusion-pair-a";
  const pairCatalog = parseDevinModelCatalog(
    JSON.stringify({
      families: [
        {
          family_label: "Fusion",
          slug: "fusion",
          variants: [{ model_uid: pair, label: "Fusion (A + B)" }],
        },
      ],
    }),
  );
  const options = (currentModel: string, speed = true) => [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [pair, "gpt-5-6-sol-medium", "gpt-5-6-sol-medium-priority"].map((value) => ({
        value,
      })),
    },
    {
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: ["low", "high"].map((value) => ({ value })),
    },
    ...(speed
      ? [
          {
            id: "speed",
            category: "model_config",
            type: "select",
            currentValue: "standard",
            options: ["standard", "fast"].map((value) => ({ value })),
          },
        ]
      : []),
  ];

  describe("defers pair Fast until open while CLI pairs remain strict", () => {
    const config = { model: pair, effort: "high", fast: true };

    it("the ACP launch defers the pair's Fast", () => {
      expect(resolveDevinAcpLaunchModel(pairCatalog, config)).toBe(pair);
    });

    it("the strict CLI fold rejects it", () => {
      expect(() => resolveDevinModel(config, pairCatalog)).toThrow(
        "Unsupported model configuration",
      );
    });
  });

  describe("keeps the exact pair on repeated Fast and effort submits", () => {
    it("with Fast on", () => {
      expect(
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, effort: "low", fast: true },
          options(pair),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: pair,
      });
    });

    it("with Fast off", () => {
      expect(
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, effort: "low", fast: false },
          options(pair),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: pair,
      });
    });
  });

  describe("rejects a current pair without a genuine Fast carrier", () => {
    it("no speed select on the session", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, fast: true },
          options(pair, false),
        ),
      ).toThrow("Unsupported model configuration");
    });

    it("a speed select advertising extra values", () => {
      const extra = options(pair).map((option) =>
        option.id === "speed"
          ? { ...option, options: [...option.options, { value: "turbo" }] }
          : option,
      );
      expect(() =>
        resolveDevinAcpModelNegotiation(pairCatalog, { model: pair, fast: true }, extra),
      ).toThrow("Unsupported model configuration");
    });
  });

  describe("defers a target pair's Fast until strict sync refreshes its selectors", () => {
    it("a switch onto the pair", () => {
      expect(
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, effort: "low", fast: true },
          options("gpt-5-6-sol-medium", false),
        ),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: pair,
        currentValue: "gpt-5-6-sol-medium",
      });
    });
  });

  describe("does not admit unsupported pair modifiers alongside a Fast carrier", () => {
    it("thinking requested", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, fast: true, thinking: true },
          options(pair),
        ),
      ).toThrow("Unsupported model configuration");
    });

    it("a 1M window requested", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, fast: true, contextSize: "1m" },
          options(pair),
        ),
      ).toThrow("Unsupported model configuration");
    });

    it("a max effort", () => {
      expect(() =>
        resolveDevinAcpModelNegotiation(
          pairCatalog,
          { model: pair, fast: true, effort: "max" },
          options(pair),
        ),
      ).toThrow("Unsupported model configuration");
    });
  });

  describe("preserves direct model identity when independent speed owns Fast", () => {
    const model = "gpt-5-6-sol-medium";

    it("the launch keeps the plain model id", () => {
      expect(resolveDevinAcpLaunchModel(families, { model, fast: true })).toBe(model);
    });

    it("negotiation with Fast on", () => {
      expect(
        resolveDevinAcpModelNegotiation(families, { model, fast: true }, options(model)),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: model,
        currentValue: model,
      });
    });

    it("negotiation with Fast off", () => {
      expect(
        resolveDevinAcpModelNegotiation(families, { model, fast: false }, options(model)),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: model,
        currentValue: model,
      });
    });

    it("the strict CLI fold encodes Fast in the id", () => {
      expect(resolveDevinModel({ model, fast: true }, families)).toBe(
        "gpt-5-6-sol-medium-priority",
      );
    });

    it("negotiation without a speed carrier folds the id", () => {
      expect(
        resolveDevinAcpModelNegotiation(families, { model, fast: true }, options(model, false)),
      ).toEqual({
        status: "applied",
        configId: "model",
        value: "gpt-5-6-sol-medium-priority",
        currentValue: model,
      });
    });
  });
});

describe("devinAcknowledgedModelCarriesEffort", () => {
  // Provider-owned proof for the shared strict target validation: catalog
  // variant membership of the ACKNOWLEDGED model value — wire ids are
  // looked up, never parsed.
  const effortCatalog = parseDevinModelCatalog(
    JSON.stringify({
      families: [
        {
          family_label: "SWE-2",
          slug: "swe-2",
          variants: [
            { model_uid: "swe-2-medium", label: "SWE-2 Medium" },
            { model_uid: "swe-2-high", label: "SWE-2 High" },
          ],
        },
        {
          family_label: "Fusion",
          slug: "fusion",
          variants: [{ model_uid: "fusion-a-b", label: "Fusion (A + B)" }],
        },
      ],
    }),
  );
  const acknowledgedOptions = (currentValue: string | undefined) => [
    {
      id: "model",
      category: "model",
      type: "select",
      ...(currentValue === undefined ? {} : { currentValue }),
      options: [{ value: currentValue ?? "", name: currentValue ?? "" }],
    },
  ];
  const carrier = (config: Partial<ThreadConfig>, currentValue: string | undefined) =>
    devinAcknowledgedModelCarriesEffort(
      effortCatalog,
      {
        model: "",
        effort: "",
        contextSize: "",
        mode: "agent",
        ...config,
      } as ThreadConfig,
      acknowledgedOptions(currentValue),
    );

  describe("proves the acknowledged variant's encoded level", () => {
    it("an acknowledged high variant", () => {
      expect(carrier({ effort: "high" }, "swe-2-high")).toBe(true);
    });

    it("an acknowledged medium variant", () => {
      expect(carrier({ effort: "medium" }, "swe-2-medium")).toBe(true);
    });
  });

  describe("refuses everything the catalog does not encode", () => {
    it("a Fusion pair without an encoded level", () => {
      // The pair's exact identity is the choice — it never claims a level.
      expect(carrier({ effort: "high" }, "fusion-a-b")).toBe(false);
    });

    it("an acknowledgement at a different level", () => {
      // A variant on a different level, an unknown id, and no acknowledgement.
      expect(carrier({ effort: "high" }, "swe-2-medium")).toBe(false);
    });

    it("an unknown acknowledgement id", () => {
      expect(carrier({ effort: "high" }, "opaque-unknown")).toBe(false);
    });

    it("no acknowledgement", () => {
      expect(carrier({ effort: "high" }, undefined)).toBe(false);
    });

    it("an empty requested effort", () => {
      // No meaningful request, no proof.
      expect(carrier({ effort: "" }, "swe-2-high")).toBe(false);
    });

    it("a default requested effort", () => {
      expect(carrier({ effort: "default" }, "swe-2-high")).toBe(false);
    });
  });
});

describe("resolveDevinModel", () => {
  describe("maps effort and speed to actual priority IDs and reverses both controls", () => {
    it("none effort with priority speed", () => {
      expect(
        resolveDevinModel({ model: "gpt-5-6-sol-medium", effort: "none", fast: true }, families),
      ).toBe("gpt-5-6-sol-none-priority");
    });

    it("medium effort with standard speed", () => {
      expect(
        resolveDevinModel({ model: "gpt-5-6-sol-medium", effort: "medium", fast: false }, families),
      ).toBe("gpt-5-6-sol-medium");
    });
  });

  describe("resolves opaque IDs, context, and persisted legacy variants", () => {
    it("thinking enabled on an opaque id", () => {
      expect(resolveDevinModel({ model: "MODEL_CLAUDE_4_5_OPUS", thinking: true }, families)).toBe(
        "MODEL_CLAUDE_4_5_OPUS_THINKING",
      );
    });

    it("thinking disabled on a stored variant", () => {
      // An explicit `false` is a REAL selection on a regular variant — it must
      // land on the plain non-thinking variant, never read as an unset control.
      expect(
        resolveDevinModel({ model: "MODEL_CLAUDE_4_5_OPUS_THINKING", thinking: false }, families),
      ).toBe("MODEL_CLAUDE_4_5_OPUS");
    });

    it("max effort with a 1M window", () => {
      expect(
        resolveDevinModel({ model: "glm-5-2", effort: "max", contextSize: "1m" }, families),
      ).toBe("glm-5-2-max-1m");
    });

    it("a persisted priority id", () => {
      expect(resolveDevinModel({ model: "gpt-5-6-sol-none-priority" }, families)).toBe(
        "gpt-5-6-sol-none-priority",
      );
    });
  });

  describe("never silently runs an unsupported control combination", () => {
    it("high effort with an unsupported 1M window", () => {
      expect(() =>
        resolveDevinModel({ model: "glm-5-2", effort: "high", contextSize: "1m" }, families),
      ).toThrow("Unsupported model configuration");
    });
  });

  describe("resolves stored Fusion pairs verbatim and refuses explicit laddered overrides", () => {
    const pair = "fusion-gpt-5-6-sol-max-sidekick-swe-2-max";

    it("a stored Fusion pair", () => {
      expect(resolveDevinModel({ model: pair }, fusionCatalog)).toBe(pair);
    });

    it("a Fusion family representative", () => {
      // The family's public ID is its first pair; selecting the family resolves
      // to that exact pair.
      expect(resolveDevinModel({ model: fusionCatalog[0]!.id }, fusionCatalog)).toBe(
        fusionCatalog[0]!.id,
      );
    });

    it("a pair with empty off controls", () => {
      // The composer's inert OFF/default seeds are not user intent: they select
      // the exact pair. Rejecting exactly these seeds was the live GUI follow-up
      // regression ("unsupported model configuration" on a plain pair pick).
      expect(
        resolveDevinModel(
          {
            model: pair,
            effort: "",
            contextSize: "",
            fast: false,
            thinking: false,
          },
          fusionCatalog,
        ),
      ).toBe(pair);
    });

    it("a pair with default off controls", () => {
      expect(
        resolveDevinModel(
          {
            model: pair,
            effort: "default",
            contextSize: "default",
            fast: false,
            thinking: false,
          },
          fusionCatalog,
        ),
      ).toBe(pair);
    });

    it("a pair with explicit high effort", () => {
      // A MEANINGFUL control composes onto nothing: every explicit switch fails
      // visibly instead of silently dropping the effort choice.
      expect(() => resolveDevinModel({ model: pair, effort: "high" }, fusionCatalog)).toThrow(
        "Unsupported model configuration",
      );
    });

    it("a pair with explicit medium effort", () => {
      expect(() => resolveDevinModel({ model: pair, effort: "medium" }, fusionCatalog)).toThrow(
        "Unsupported model configuration",
      );
    });

    it("a pair with Fast requested", () => {
      expect(() => resolveDevinModel({ model: pair, fast: true }, fusionCatalog)).toThrow(
        "Unsupported model configuration",
      );
    });

    it("a pair with thinking requested", () => {
      expect(() => resolveDevinModel({ model: pair, thinking: true }, fusionCatalog)).toThrow(
        "Unsupported model configuration",
      );
    });

    it("a pair with a 1M window requested", () => {
      expect(() => resolveDevinModel({ model: pair, contextSize: "1m" }, fusionCatalog)).toThrow(
        "Unsupported model configuration",
      );
    });
  });
});

describe("parseDevinModelCatalog", () => {
  describe("never silently runs an unsupported control combination", () => {
    it("a catalog family lacking model fields", () => {
      expect(() => parseDevinModelCatalog('{"families": [{"variants": []}]}')).toThrow(
        /invalid_type/,
      );
    });
  });
});

describe("resolveDevinAcpModel", () => {
  describe("honors the session's accepted model values over a stale catalog UID", () => {
    const liveOptions = [
      {
        id: "model",
        type: "select",
        category: "model",
        currentValue: "swe-2-high",
        options: [
          { value: "swe-2-high", name: "SWE-2 High" },
          { value: "swe-2-max", name: "SWE-2 Max" },
          {
            value: "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium",
            name: "Fusion (Claude Fable 5.1 Medium + SWE-2 Medium)",
          },
        ],
      },
    ];

    it("an offered private regular id", () => {
      // The catalog resolves an offered raw id verbatim even though the catalog
      // itself does not know the family.
      expect(resolveDevinAcpModel(families, { model: "swe-2-max" }, liveOptions)).toEqual({
        configId: "model",
        value: "swe-2-max",
        currentValue: "swe-2-high",
      });
    });

    it("an offered exact Fusion id", () => {
      // A stored Fusion pair that the session offers resolves exactly.
      expect(
        resolveDevinAcpModel(
          fusionCatalog,
          { model: "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium" },
          liveOptions,
        ),
      ).toEqual({
        configId: "model",
        value: "fusion-claude-fable-5-1-medium-sidekick-swe-2-medium",
        currentValue: "swe-2-high",
      });
    });

    it("an unavailable max model variant", () => {
      // Neither the resolved UID nor the stored id is offered: no push is made
      // and the agent keeps its own current model.
      expect(
        resolveDevinAcpModel(families, { model: "glm-5-2", effort: "max" }, liveOptions),
      ).toBeUndefined();
    });

    it("an unavailable opaque model id", () => {
      expect(
        resolveDevinAcpModel(families, { model: "MODEL_CLAUDE_4_5_OPUS" }, liveOptions),
      ).toBeUndefined();
    });
  });
});
