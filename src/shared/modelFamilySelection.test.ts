import { describe, expect, it } from "vitest";
import type { AgentCapability, ModelFamilyMember, ModelFamilySelection } from "./contracts";
import {
  applyModelSelectionEdit,
  modelFamilyDisplayConfig,
  modelFamilyEfforts,
  modelFamilyFastAvailable,
  modelFamilyForModel,
  modelFamilyPickerModels,
  modelFamilySelectorOptions,
  projectModelFamilies,
  resolveFamilyPresentationTransition,
} from "./modelFamilySelection";

/**
 * Neutral toy relations. Two independent selectors with holes, one family
 * binding both encoded controls to the member UID and one binding them to the
 * saved config — no provider payload appears anywhere in this suite.
 */

/** Members are (lead, mate, effort, fast) tuples; alpha/beta/high/fast is a hole. */
const duoMembers: ModelFamilySelection["members"] = [
  {
    model: "duo-alpha-beta",
    selections: { lead: "alpha", mate: "beta" },
    effort: "low",
    fast: false,
  },
  {
    model: "duo-alpha-beta-fast",
    selections: { lead: "alpha", mate: "beta" },
    effort: "low",
    fast: true,
  },
  {
    model: "duo-alpha-beta-hi",
    selections: { lead: "alpha", mate: "beta" },
    effort: "high",
    fast: false,
  },
  {
    model: "duo-bravo-beta",
    selections: { lead: "bravo", mate: "beta" },
    effort: "low",
    fast: false,
  },
  {
    model: "duo-bravo-delta",
    selections: { lead: "bravo", mate: "delta" },
    effort: "low",
    fast: false,
  },
];

const duoFamily: ModelFamilySelection = {
  model: "duo-alpha-beta",
  label: "Duo",
  selectors: [
    {
      id: "lead",
      labelKey: "modelSelection.lead",
      options: [
        { id: "alpha", label: "Alpha" },
        { id: "bravo", label: "Bravo" },
      ],
    },
    {
      id: "mate",
      labelKey: "modelSelection.sidekick",
      options: [
        { id: "beta", label: "Beta" },
        { id: "delta", label: "Delta" },
      ],
    },
  ],
  bindings: { effort: "model", fast: "model" },
  members: duoMembers,
};

/** Independent-carrier relation: members carry selector coordinates only. */
const pairFamily: ModelFamilySelection = {
  model: "pair-charlie-beta",
  label: "Pair",
  selectors: [
    {
      id: "lead",
      labelKey: "modelSelection.lead",
      options: [
        { id: "charlie", label: "Charlie" },
        { id: "echo", label: "Echo" },
      ],
    },
    {
      id: "mate",
      labelKey: "modelSelection.sidekick",
      options: [
        { id: "beta", label: "Beta" },
        { id: "delta", label: "Delta" },
      ],
    },
  ],
  bindings: { effort: "config", fast: "config" },
  members: [
    { model: "pair-charlie-beta", selections: { lead: "charlie", mate: "beta" }, effort: "high" },
    { model: "pair-charlie-delta", selections: { lead: "charlie", mate: "delta" } },
    { model: "pair-echo-beta", selections: { lead: "echo", mate: "beta" } },
    { model: "pair-echo-delta", selections: { lead: "echo", mate: "delta" } },
  ],
};

const duoIds = [
  "duo-alpha-beta",
  "duo-alpha-beta-fast",
  "duo-alpha-beta-hi",
  "duo-bravo-beta",
  "duo-bravo-delta",
];
const pairIds = ["pair-charlie-beta", "pair-charlie-delta", "pair-echo-beta", "pair-echo-delta"];

const catalogModels: AgentCapability["models"] = [
  { id: "solo", label: "Solo" },
  ...duoIds.map((id) => ({ id, label: id })),
  ...pairIds.map((id) => ({ id, label: id })),
];

function capability(overrides?: Partial<AgentCapability>): AgentCapability {
  return {
    models: catalogModels.map((model) => ({ ...model })),
    efforts: ["low", "high"],
    modelEfforts: { solo: ["low", "high"] },
    fastModels: ["solo"],
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal",
    presentationMode: "terminal",
    settingDefs: [],
    modelFamilies: [duoFamily, pairFamily],
    ...overrides,
  };
}

/** Projected member rows: the relation keeps only the coordinates its bindings own. */
const projectedDuoMembers: ModelFamilyMember[] = [
  {
    model: "duo-alpha-beta",
    selections: { lead: "alpha", mate: "beta" },
    effort: "low",
    fast: false,
  },
  {
    model: "duo-alpha-beta-fast",
    selections: { lead: "alpha", mate: "beta" },
    effort: "low",
    fast: true,
  },
  {
    model: "duo-alpha-beta-hi",
    selections: { lead: "alpha", mate: "beta" },
    effort: "high",
    fast: false,
  },
  {
    model: "duo-bravo-beta",
    selections: { lead: "bravo", mate: "beta" },
    effort: "low",
    fast: false,
  },
  {
    model: "duo-bravo-delta",
    selections: { lead: "bravo", mate: "delta" },
    effort: "low",
    fast: false,
  },
];

const projectedPairMembers: ModelFamilyMember[] = [
  { model: "pair-charlie-beta", selections: { lead: "charlie", mate: "beta" } },
  { model: "pair-charlie-delta", selections: { lead: "charlie", mate: "delta" } },
  { model: "pair-echo-beta", selections: { lead: "echo", mate: "beta" } },
  { model: "pair-echo-delta", selections: { lead: "echo", mate: "delta" } },
];

const projectedDuoFamily: ModelFamilySelection = {
  model: "duo-alpha-beta",
  label: "Duo",
  selectors: duoFamily.selectors,
  bindings: { effort: "model", fast: "model" },
  members: projectedDuoMembers,
};

const projectedPairFamily: ModelFamilySelection = {
  model: "pair-charlie-beta",
  label: "Pair",
  selectors: pairFamily.selectors,
  bindings: { effort: "config", fast: "config" },
  members: projectedPairMembers,
};

/** The declared default left the accepted inventory: the first present member substitutes. */
const projectedDuoReducedFamily: ModelFamilySelection = {
  ...projectedDuoFamily,
  model: "duo-alpha-beta-fast",
  members: projectedDuoMembers.slice(1),
};

const declaredRedundantValues = {
  effort: ["", "default"],
  fast: [false],
  thinking: [false],
  contextSize: ["", "default"],
};

/** A second relation whose first member reuses an already-owned member UID. */
const overlappingCapabilities = capability({
  modelFamilies: [
    duoFamily,
    {
      ...pairFamily,
      members: pairFamily.members.map((member, index) =>
        index === 1 ? { ...member, model: "duo-alpha-beta" } : member,
      ),
    },
  ],
});

/** The declared Duo default is absent from the accepted inventory. */
const reducedCapabilities = capability({
  models: [{ id: "solo", label: "Solo" }, ...duoIds.slice(1).map((id) => ({ id, label: id }))],
});

/** Only the encoded family is declared, with a surface-scoped redundant-carrier list. */
const redundantCapabilities = capability({
  modelFamilies: [{ ...duoFamily, redundantValues: { effort: ["low"] } }],
});

/** Malformed wire data can bypass the compile-time narrowing, so invalid
 * shapes are injected through the same lens a schema cast would produce. */
const rawFamily = (family: Record<string, unknown>): ModelFamilySelection =>
  family as unknown as ModelFamilySelection;

const duplicateTupleFamily: ModelFamilySelection = {
  ...duoFamily,
  members: [...duoMembers, { ...duoMembers[0]!, model: "duo-copy" }],
};
const duplicateMemberFamily: ModelFamilySelection = {
  ...duoFamily,
  members: [...duoMembers, { ...duoMembers[0]! }],
};
const missingEncodedEffortFamily: ModelFamilySelection = {
  ...duoFamily,
  members: duoMembers.map((member, index) =>
    index === 1 ? { ...member, effort: undefined } : member,
  ),
};
const unknownLabelKeyFamily = rawFamily({
  ...duoFamily,
  selectors: [{ ...duoFamily.selectors[0]!, labelKey: "nope.missing" }, duoFamily.selectors[1]!],
});
const missingEncodedFastFamily: ModelFamilySelection = {
  ...duoFamily,
  members: duoMembers.map((member, index) =>
    index === 1 ? { ...member, fast: undefined } : member,
  ),
};
const missingDeclaredSelectorFamily: ModelFamilySelection = {
  ...duoFamily,
  members: [{ model: "duo-x", selections: { lead: "alpha" }, effort: "low", fast: false }],
};
const undeclaredSelectorFamily: ModelFamilySelection = {
  ...duoFamily,
  members: [
    {
      model: "duo-x",
      selections: { lead: "alpha", mate: "beta", ghost: "zeta" },
      effort: "low",
      fast: false,
    },
  ],
};
const optionOutsideSelectorFamily: ModelFamilySelection = {
  ...duoFamily,
  members: [
    {
      model: "duo-x",
      selections: { lead: "ghost", mate: "beta" },
      effort: "low",
      fast: false,
    },
  ],
};
const emptyRelationFamily: ModelFamilySelection = { ...duoFamily, members: [] };
const foreignMemberFamily: ModelFamilySelection = {
  ...duoFamily,
  members: [
    {
      model: "elsewhere",
      selections: { lead: "alpha", mate: "beta" },
      effort: "low",
      fast: false,
    },
  ],
};

describe("projectModelFamilies", () => {
  it("a complete valid dual-family projection", () => {
    const capabilities = capability();
    expect(projectModelFamilies(capabilities)).toEqual([projectedDuoFamily, projectedPairFamily]);
    // The raw inventory stays the compatible selection authority, untouched.
    expect(capabilities.models).toEqual(catalogModels);
  });

  it("a later family overlapping an owned member", () => {
    expect(projectModelFamilies(overlappingCapabilities)).toEqual([projectedDuoFamily]);
  });

  it("no declared relations", () => {
    expect(projectModelFamilies({ ...capability(), modelFamilies: undefined })).toEqual([]);
  });

  it("a declared redundantValues on the encoded family", () => {
    const capabilities = capability({
      modelFamilies: [
        { ...duoFamily, redundantValues: { ...declaredRedundantValues } },
        pairFamily,
      ],
    });
    const families = projectModelFamilies(capabilities);
    expect(families).toEqual([
      { ...projectedDuoFamily, redundantValues: declaredRedundantValues },
      projectedPairFamily,
    ]);
    expect(Object.hasOwn(families[1]!, "redundantValues")).toBe(false);
  });

  it("a duplicate member tuple", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [duplicateTupleFamily] }))).toEqual([]);
  });

  it("a duplicate member UID", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [duplicateMemberFamily] }))).toEqual(
      [],
    );
  });

  it("an encoded effort missing on one member", () => {
    expect(
      projectModelFamilies(capability({ modelFamilies: [missingEncodedEffortFamily] })),
    ).toEqual([]);
  });

  it("an unknown selector labelKey", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [unknownLabelKeyFamily] }))).toEqual(
      [],
    );
  });

  it("an encoded fast missing on one member", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [missingEncodedFastFamily] }))).toEqual(
      [],
    );
  });

  it("a member missing a declared selector", () => {
    expect(
      projectModelFamilies(capability({ modelFamilies: [missingDeclaredSelectorFamily] })),
    ).toEqual([]);
  });

  it("a member carrying an undeclared selector", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [undeclaredSelectorFamily] }))).toEqual(
      [],
    );
  });

  it("a selector option outside its declared values", () => {
    expect(
      projectModelFamilies(capability({ modelFamilies: [optionOutsideSelectorFamily] })),
    ).toEqual([]);
  });

  it("an empty member list", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [emptyRelationFamily] }))).toEqual([]);
  });

  it("no member in the accepted inventory", () => {
    expect(projectModelFamilies(capability({ modelFamilies: [foreignMemberFamily] }))).toEqual([]);
  });

  it("a reduced accepted inventory substitutes the default", () => {
    expect(projectModelFamilies(reducedCapabilities)).toEqual([projectedDuoReducedFamily]);
    // The declared default left the inventory: the projection substitutes a
    // real member without rewriting the input descriptor.
    expect(reducedCapabilities.modelFamilies![0]!.model).toBe("duo-alpha-beta");
  });

  it("a later family on a claimed representative", () => {
    expect(
      projectModelFamilies(
        capability({
          modelFamilies: [
            duoFamily,
            {
              ...pairFamily,
              model: "duo-alpha-beta",
              members: [duoMembers[0]!, ...pairFamily.members],
            },
          ],
        }),
      ),
    ).toEqual([projectedDuoFamily]);
  });

  it("a representative outside the family's own members", () => {
    expect(
      projectModelFamilies(
        capability({ modelFamilies: [{ ...pairFamily, model: "duo-alpha-beta" }] }),
      ),
    ).toEqual([]);
  });
});

describe("modelFamilyForModel", () => {
  const capabilities = capability();

  it("a member of the surviving family", () => {
    expect(modelFamilyForModel(overlappingCapabilities, "duo-alpha-beta")).toEqual(
      projectedDuoFamily,
    );
  });

  it("a member of the dropped overlapping family", () => {
    expect(modelFamilyForModel(overlappingCapabilities, "pair-charlie-beta")).toBeUndefined();
  });

  it("the declared redundantValues on the looked-up family", () => {
    expect(modelFamilyForModel(redundantCapabilities, "duo-alpha-beta")).toEqual({
      ...projectedDuoFamily,
      redundantValues: { effort: ["low"] },
    });
  });

  it("an encoded member UID", () => {
    expect(modelFamilyForModel(capabilities, "duo-alpha-beta-fast")).toEqual(projectedDuoFamily);
  });

  it("a config-bound member UID", () => {
    expect(modelFamilyForModel(capabilities, "pair-echo-delta")).toEqual(projectedPairFamily);
  });

  it("a raw model outside every relation", () => {
    expect(modelFamilyForModel(capabilities, "solo")).toBeUndefined();
  });

  it("a member UID absent from the accepted inventory", () => {
    // A retired member no longer resolves even if a stale descriptor mentions it.
    expect(
      modelFamilyForModel(
        capability({ models: [{ id: "solo", label: "Solo" }] }),
        "duo-alpha-beta",
      ),
    ).toBeUndefined();
  });
});

describe("modelFamilyDisplayConfig", () => {
  const capabilities = capability();

  it("inert seeds on an encoded member", () => {
    expect(
      modelFamilyDisplayConfig(capabilities, { model: "duo-alpha-beta-fast", fast: false }),
    ).toEqual({ model: "duo-alpha-beta-fast", effort: "low", fast: true });
  });

  it("an encoded member without stored carriers", () => {
    expect(modelFamilyDisplayConfig(capabilities, { model: "duo-alpha-beta" })).toEqual({
      model: "duo-alpha-beta",
      effort: "low",
      fast: false,
    });
  });

  it("a meaningful stored effort on an encoded axis", () => {
    expect(
      modelFamilyDisplayConfig(capabilities, {
        model: "duo-alpha-beta",
        effort: "high",
        fast: false,
      }),
    ).toBeUndefined();
  });

  it("a meaningful stored fast on an encoded axis", () => {
    expect(
      modelFamilyDisplayConfig(capabilities, { model: "duo-alpha-beta", fast: true }),
    ).toBeUndefined();
  });

  it("independent carriers on a config-bound member", () => {
    expect(
      modelFamilyDisplayConfig(capabilities, {
        model: "pair-charlie-beta",
        effort: "low",
        fast: true,
      }),
    ).toEqual({ model: "pair-charlie-beta", effort: "low", fast: true });
  });

  it("a model outside every relation", () => {
    expect(modelFamilyDisplayConfig(capabilities, { model: "solo" })).toBeUndefined();
  });
});

describe("modelFamilySelectorOptions", () => {
  const capabilities = capability();

  it("the lead options reachable from the base member", () => {
    expect(modelFamilySelectorOptions(capabilities, { model: "duo-alpha-beta" }, "lead")).toEqual([
      { id: "alpha", label: "Alpha" },
      { id: "bravo", label: "Bravo" },
    ]);
  });

  it("the mate options reachable from the base member", () => {
    // alpha/beta/low/fast=false has no delta sibling: Delta is not offered.
    expect(modelFamilySelectorOptions(capabilities, { model: "duo-alpha-beta" }, "mate")).toEqual([
      { id: "beta", label: "Beta" },
    ]);
  });

  it("the full lead grid for a config-bound member", () => {
    expect(
      modelFamilySelectorOptions(capabilities, { model: "pair-charlie-beta" }, "lead"),
    ).toEqual([
      { id: "charlie", label: "Charlie" },
      { id: "echo", label: "Echo" },
    ]);
  });

  it("the full mate grid for a config-bound member", () => {
    expect(
      modelFamilySelectorOptions(capabilities, { model: "pair-charlie-beta" }, "mate"),
    ).toEqual([
      { id: "beta", label: "Beta" },
      { id: "delta", label: "Delta" },
    ]);
  });

  it("no family context", () => {
    expect(modelFamilySelectorOptions(capabilities, { model: "solo" }, "lead")).toEqual([]);
  });

  it("an unknown selector id", () => {
    expect(modelFamilySelectorOptions(capabilities, { model: "duo-alpha-beta" }, "ghost")).toEqual(
      [],
    );
  });
});

describe("modelFamilyEfforts", () => {
  const capabilities = capability();

  it("the encoded ladder at the base member", () => {
    expect(modelFamilyEfforts(capabilities, { model: "duo-alpha-beta" })).toEqual(["low", "high"]);
  });

  it("the encoded ladder at the high member", () => {
    // Holding beta/fast=false, only low exists at this coordinate for delta... the
    // hole removes high from the alpha column; bravo keeps low reachable.
    expect(modelFamilyEfforts(capabilities, { model: "duo-alpha-beta-hi" })).toEqual([
      "low",
      "high",
    ]);
  });

  it("the ordinary ladder outside a model-bound family", () => {
    expect(modelFamilyEfforts(capabilities, { model: "solo" })).toEqual(["low", "high"]);
  });

  it("the ordinary ladder for a config-bound member", () => {
    expect(modelFamilyEfforts(capabilities, { model: "pair-charlie-beta" })).toEqual([
      "low",
      "high",
    ]);
  });
});

describe("modelFamilyFastAvailable", () => {
  const capabilities = capability();

  it("outside a model-bound family", () => {
    expect(modelFamilyFastAvailable(capabilities, { model: "solo" })).toBe(true);
  });

  it("for a config-bound member", () => {
    expect(modelFamilyFastAvailable(capabilities, { model: "pair-charlie-beta" })).toBe(false);
  });

  it("an opposite-Fast sibling at the base member", () => {
    expect(modelFamilyFastAvailable(capabilities, { model: "duo-alpha-beta" })).toBe(true);
  });

  it("no opposite-Fast sibling at the high member", () => {
    expect(modelFamilyFastAvailable(capabilities, { model: "duo-alpha-beta-hi" })).toBe(false);
  });

  it("on the Fast member itself", () => {
    expect(modelFamilyFastAvailable(capabilities, { model: "duo-alpha-beta-fast" })).toBe(true);
  });
});

describe("applyModelSelectionEdit", () => {
  const capabilities = capability();

  it("selector lead=bravo from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "selector", selectorId: "lead", value: "bravo" },
      ),
    ).toEqual({ model: "duo-bravo-beta", effort: "", fast: false });
  });

  it("selector mate=delta from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "selector", selectorId: "mate", value: "delta" },
      ),
    ).toBeNull();
  });

  it("selector ghost=zeta from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "selector", selectorId: "ghost", value: "zeta" },
      ),
    ).toBeNull();
  });

  it("selector lead=bravo from solo", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "solo" },
        { kind: "selector", selectorId: "lead", value: "bravo" },
      ),
    ).toBeNull();
  });

  it("effort high from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "effort", value: "high" },
      ),
    ).toEqual({ model: "duo-alpha-beta-hi", effort: "", fast: false });
  });

  it("effort max from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "effort", value: "max" },
      ),
    ).toBeNull();
  });

  it("fast on from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "fast", value: true },
      ),
    ).toEqual({ model: "duo-alpha-beta-fast", effort: "", fast: false });
  });

  it("fast on from duo-alpha-beta-hi", () => {
    // The hole: alpha/beta/high/fast has no member.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta-hi" },
        { kind: "fast", value: true },
      ),
    ).toBeNull();
  });

  it("family duo-alpha-beta from duo-alpha-beta-fast", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta-fast" },
        { kind: "family", model: "duo-alpha-beta" },
      ),
    ).toEqual({});
  });

  it("family duo-alpha-beta from solo", () => {
    // A fresh family pick adopts the declared default member.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "solo" },
        { kind: "family", model: "duo-alpha-beta" },
      ),
    ).toEqual({ model: "duo-alpha-beta", effort: "", fast: false });
  });

  it("family pair-charlie-beta from duo-alpha-beta", () => {
    // A family pick of another representative adopts that family's default.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "family", model: "pair-charlie-beta" },
      ),
    ).toEqual({ model: "pair-charlie-beta" });
  });

  it("family duo-bravo-beta from duo-alpha-beta", () => {
    // Only representatives carry the family intent.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "family", model: "duo-bravo-beta" },
      ),
    ).toBeNull();
  });

  it("model duo-alpha-beta from duo-alpha-beta-hi", () => {
    // The favorite-of-representative case: High is selected and the exact
    // favorite of the Medium representative must restore that exact member.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta-hi" },
        { kind: "model", model: "duo-alpha-beta" },
      ),
    ).toEqual({ model: "duo-alpha-beta", effort: "", fast: false });
  });

  it("model duo-alpha-beta from duo-alpha-beta", () => {
    // Even when the exact pick names the member already selected, a
    // deliberate click is still an edit and rewrites the inert seeds.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "model", model: "duo-alpha-beta" },
      ),
    ).toEqual({ model: "duo-alpha-beta", effort: "", fast: false });
  });

  it("model pair-charlie-beta from pair-charlie-delta", () => {
    // Config-bound families patch only the model, carriers untouched.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "pair-charlie-delta", effort: "low", fast: true },
        { kind: "model", model: "pair-charlie-beta" },
      ),
    ).toEqual({ model: "pair-charlie-beta" });
  });

  it("model duo-alpha-beta from solo", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "solo" },
        { kind: "model", model: "duo-alpha-beta" },
      ),
    ).toEqual({ model: "duo-alpha-beta", effort: "", fast: false });
  });

  it("model duo-bravo-delta from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "model", model: "duo-bravo-delta" },
      ),
    ).toEqual({ model: "duo-bravo-delta", effort: "", fast: false });
  });

  it("model solo from duo-alpha-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta" },
        { kind: "model", model: "solo" },
      ),
    ).toEqual({ model: "solo" });
  });

  it("model ghost from solo", () => {
    expect(
      applyModelSelectionEdit(capabilities, { model: "solo" }, { kind: "model", model: "ghost" }),
    ).toBeNull();
  });

  it("effort high from solo", () => {
    expect(
      applyModelSelectionEdit(capabilities, { model: "solo" }, { kind: "effort", value: "high" }),
    ).toEqual({ effort: "high" });
  });

  it("fast on from solo", () => {
    expect(
      applyModelSelectionEdit(capabilities, { model: "solo" }, { kind: "fast", value: true }),
    ).toEqual({ fast: true });
  });

  it("selector mate=delta from pair-charlie-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "pair-charlie-beta", effort: "low", fast: true },
        { kind: "selector", selectorId: "mate", value: "delta" },
      ),
    ).toEqual({ model: "pair-charlie-delta" });
  });

  it("effort high from pair-charlie-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "pair-charlie-beta", effort: "low" },
        { kind: "effort", value: "high" },
      ),
    ).toEqual({ effort: "high" });
  });

  it("fast on from pair-charlie-beta", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "pair-charlie-beta" },
        { kind: "fast", value: true },
      ),
    ).toEqual({ fast: true });
  });

  it("selector lead=charlie from pair-echo-delta without the pair", () => {
    // An absent self-pair stays unavailable.
    expect(
      applyModelSelectionEdit(
        capability({
          modelFamilies: [{ ...pairFamily, members: pairFamily.members.slice(0, 3) }],
        }),
        { model: "pair-echo-delta" },
        { kind: "selector", selectorId: "lead", value: "charlie" },
      ),
    ).toBeNull();
  });

  it("fast on with inert thinking and context seeds", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta", contextSize: "default", thinking: false },
        { kind: "fast", value: true },
      ),
    ).toEqual({ model: "duo-alpha-beta-fast", effort: "", fast: false });
  });

  it("selector lead=bravo with meaningful thinking", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta", thinking: true },
        { kind: "selector", selectorId: "lead", value: "bravo" },
      ),
    ).toBeNull();
  });

  it("effort high with a meaningful context size", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta", contextSize: "1m" },
        { kind: "effort", value: "high" },
      ),
    ).toBeNull();
  });

  it("model duo-bravo-beta with meaningful thinking", () => {
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "duo-alpha-beta", thinking: true },
        { kind: "model", model: "duo-bravo-beta" },
      ),
    ).toBeNull();
  });

  it("selector lead=echo on a config-bound member with thinking", () => {
    // Config-bound families patch only model, so their carriers never conflict.
    expect(
      applyModelSelectionEdit(
        capabilities,
        { model: "pair-charlie-beta", thinking: true },
        { kind: "selector", selectorId: "lead", value: "echo" },
      ),
    ).toEqual({ model: "pair-echo-beta" });
  });
});

describe("resolveFamilyPresentationTransition", () => {
  // One relation compiled for two surfaces with opposite bindings: the encoded
  // surface stores Effort/Fast in the UID, the config surface keeps them as
  // independent carriers. (b, x, high+fast) is a hole, and the (b, x) target
  // pair accepts only the low effort and no Fast.
  const transitionSelectors: ModelFamilySelection["selectors"] = [
    {
      id: "lead",
      labelKey: "modelSelection.lead",
      options: [
        { id: "a", label: "Alpha" },
        { id: "b", label: "Beta" },
      ],
    },
    { id: "mate", labelKey: "modelSelection.sidekick", options: [{ id: "x", label: "X" }] },
  ];
  const encodedFamily: ModelFamilySelection = {
    model: "map-a-x",
    label: "Map",
    selectors: transitionSelectors,
    bindings: { effort: "model", fast: "model" },
    members: [
      { model: "map-a-x", selections: { lead: "a", mate: "x" }, effort: "low", fast: false },
      { model: "map-a-x-fast", selections: { lead: "a", mate: "x" }, effort: "low", fast: true },
      { model: "map-a-x-hi", selections: { lead: "a", mate: "x" }, effort: "high", fast: false },
      { model: "map-b-x", selections: { lead: "b", mate: "x" }, effort: "low", fast: false },
      { model: "map-b-x-fast", selections: { lead: "b", mate: "x" }, effort: "low", fast: true },
      { model: "map-b-x-hi", selections: { lead: "b", mate: "x" }, effort: "high", fast: false },
    ],
  };
  const configFamily: ModelFamilySelection = {
    model: "pair-a-x",
    label: "Pair",
    selectors: transitionSelectors,
    bindings: { effort: "config", fast: "config" },
    members: [
      { model: "pair-a-x", selections: { lead: "a", mate: "x" } },
      { model: "pair-b-x", selections: { lead: "b", mate: "x" } },
    ],
  };

  function surface(
    family: ModelFamilySelection | undefined,
    overrides?: Partial<AgentCapability>,
  ): AgentCapability {
    return {
      models: [
        { id: "solo", label: "Solo" },
        ...(family?.members.map((member) => ({ id: member.model, label: member.model })) ?? []),
      ],
      efforts: ["low", "high"],
      modelEfforts: {
        solo: ["low", "high"],
        "pair-a-x": ["low", "high"],
        "pair-b-x": ["low"],
      },
      modelDefaultEfforts: { "pair-a-x": "low" },
      fastModels: ["solo", "pair-a-x"],
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
      presentationMode: "terminal",
      settingDefs: [],
      modelFamilies: family ? [family] : [],
      ...overrides,
    };
  }

  it("encoded high effort onto the config pair", () => {
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(configFamily), {
        model: "map-a-x-hi",
        effort: "",
        fast: false,
      }),
    ).toEqual({ model: "pair-a-x", effort: "high", fast: false });
  });

  it("encoded fast onto the config pair", () => {
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(configFamily), {
        model: "map-a-x-fast",
        effort: "",
        fast: false,
      }),
    ).toEqual({ model: "pair-a-x", effort: "low", fast: true });
  });

  it("a stored effort override on the encoded source", () => {
    // A meaningful stored override on a source-encoded axis is unprovable.
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(configFamily), {
        model: "map-a-x-hi",
        effort: "high",
        fast: false,
      }),
    ).toBeNull();
  });

  it("encoded high effort the target pair cannot carry", () => {
    // No accepted pair for (b, x) with a high effort the target cannot carry.
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(configFamily), {
        model: "map-b-x-hi",
        effort: "",
        fast: false,
      }),
    ).toBeNull();
  });

  it("encoded fast the target pair cannot carry", () => {
    // The target pair exists but cannot carry Fast.
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(configFamily), {
        model: "map-b-x-fast",
        effort: "",
        fast: false,
      }),
    ).toBeNull();
  });

  it("config high effort onto the encoded pair", () => {
    // The mapped tuple in the other direction resolves exactly when complete…
    expect(
      resolveFamilyPresentationTransition(surface(configFamily), surface(encodedFamily), {
        model: "pair-b-x",
        effort: "high",
        fast: false,
      }),
    ).toEqual({ model: "map-b-x-hi", effort: "", fast: false });
  });

  it("config high effort and fast onto the encoded hole", () => {
    // …and (b, x, high+fast) has no member, so the request fails outright.
    expect(
      resolveFamilyPresentationTransition(surface(configFamily), surface(encodedFamily), {
        model: "pair-b-x",
        effort: "high",
        fast: true,
      }),
    ).toBeNull();
  });

  it("config fast onto the encoded pair", () => {
    expect(
      resolveFamilyPresentationTransition(surface(configFamily), surface(encodedFamily), {
        model: "pair-a-x",
        effort: "low",
        fast: true,
      }),
    ).toEqual({ model: "map-a-x-fast", effort: "", fast: false });
  });

  it("unset config carriers fill from source defaults", () => {
    // An unset source effort fills from the source's declared default before
    // the tuple lookup; unset Fast means off.
    expect(
      resolveFamilyPresentationTransition(surface(configFamily), surface(encodedFamily), {
        model: "pair-a-x",
        effort: "",
        fast: false,
      }),
    ).toEqual({ model: "map-a-x", effort: "", fast: false });
  });

  it("meaningful thinking onto an encoded target", () => {
    // Meaningful thinking cannot ride an encoded target relation.
    expect(
      resolveFamilyPresentationTransition(surface(configFamily), surface(encodedFamily), {
        model: "pair-a-x",
        effort: "low",
        fast: false,
        thinking: true,
      }),
    ).toBeNull();
  });

  it("a model neither surface claims", () => {
    // Neither surface claims the plain model: the ordinary path applies.
    expect(
      resolveFamilyPresentationTransition(surface(configFamily), surface(encodedFamily), {
        model: "solo",
        effort: "low",
      }),
    ).toBeUndefined();
  });

  it("a source member with no target relation", () => {
    // A relation member with no target relation cannot be proven.
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(undefined), {
        model: "map-a-x",
        effort: "",
        fast: false,
      }),
    ).toBeNull();
  });

  it("a target relation with different selector ids", () => {
    // A target relation with different selector ids is a different relation.
    const renamed = surface({
      ...configFamily,
      selectors: transitionSelectors.map((selector) => ({
        ...selector,
        id: selector.id === "lead" ? "front" : selector.id,
      })),
    });
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), renamed, {
        model: "map-a-x",
        effort: "",
        fast: false,
      }),
    ).toBeNull();
  });

  it("a target-claimed UID absent from the source", () => {
    // A UID claimed by the target relation while absent from the source has
    // no provable carrier meaning either.
    expect(
      resolveFamilyPresentationTransition(surface(encodedFamily), surface(configFamily), {
        model: "pair-a-x",
        effort: "low",
        fast: false,
      }),
    ).toBeNull();
  });
});

describe("modelFamilyPickerModels", () => {
  it("represented members collapse into labeled family rows", () => {
    expect(modelFamilyPickerModels(capability())).toEqual([
      { id: "solo", label: "Solo" },
      { id: "duo-alpha-beta", label: "Duo" },
      { id: "pair-charlie-beta", label: "Pair" },
    ]);
  });

  it("a member of the dropped overlapping family stays a raw row", () => {
    expect(modelFamilyPickerModels(overlappingCapabilities)).toEqual([
      { id: "solo", label: "Solo" },
      { id: "duo-alpha-beta", label: "Duo" },
      { id: "pair-charlie-beta", label: "pair-charlie-beta" },
      { id: "pair-charlie-delta", label: "pair-charlie-delta" },
      { id: "pair-echo-beta", label: "pair-echo-beta" },
      { id: "pair-echo-delta", label: "pair-echo-delta" },
    ]);
  });

  it("every unrepresented raw choice is kept", () => {
    const capabilities = capability({
      models: [
        { id: "solo", label: "Solo" },
        ...duoIds.slice(0, 2).map((id) => ({ id, label: id })),
        { id: "other", label: "Other" },
      ],
      modelFamilies: [duoFamily],
    });
    expect(modelFamilyPickerModels(capabilities)).toEqual([
      { id: "solo", label: "Solo" },
      { id: "duo-alpha-beta", label: "Duo" },
      { id: "other", label: "Other" },
    ]);
  });

  it("the raw rows and list identity without valid families", () => {
    const capabilities = capability({ modelFamilies: [] });
    const rows = modelFamilyPickerModels(capabilities);
    expect(rows).toEqual(catalogModels);
    expect(rows).toBe(capabilities.models);
  });
});

describe("zero-selector model families", () => {
  const variantFamilyA: ModelFamilySelection = {
    model: "variant-a-reg",
    label: "Variant A",
    selectors: [],
    bindings: { effort: "config", fast: "model" },
    redundantValues: { fast: [false] },
    members: [
      { model: "variant-a-reg", selections: {}, fast: false },
      { model: "variant-a-fast", selections: {}, fast: true },
    ],
  };
  const variantFamilyB: ModelFamilySelection = {
    model: "variant-b-reg",
    label: "Variant B",
    selectors: [],
    bindings: { effort: "config", fast: "model" },
    redundantValues: { fast: [false] },
    members: [
      { model: "variant-b-reg", selections: {}, fast: false },
      { model: "variant-b-fast", selections: {}, fast: true },
    ],
  };
  const configVariantA: ModelFamilySelection = {
    model: "variant-a-reg",
    label: "Variant A",
    selectors: [],
    bindings: { effort: "config", fast: "config" },
    members: [{ model: "variant-a-reg", selections: {} }],
  };
  const configVariantB: ModelFamilySelection = {
    model: "variant-b-reg",
    label: "Variant B",
    selectors: [],
    bindings: { effort: "config", fast: "config" },
    members: [{ model: "variant-b-reg", selections: {} }],
  };

  const guiCaps: AgentCapability = {
    models: [
      { id: "variant-a-reg", label: "Variant A Medium" },
      { id: "variant-a-fast", label: "Variant A Priority" },
      { id: "variant-b-reg", label: "Variant B High" },
      { id: "variant-b-fast", label: "Variant B Priority" },
    ],
    efforts: ["low", "medium", "high"],
    modelEfforts: {
      "variant-a-reg": ["low", "medium", "high"],
      "variant-a-fast": ["low", "medium", "high"],
      "variant-b-reg": ["low", "medium", "high"],
      "variant-b-fast": ["low", "medium", "high"],
    },
    fastModels: [],
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "gui",
    settingDefs: [],
    modelFamilies: [variantFamilyA, variantFamilyB],
  };

  const termCaps: AgentCapability = {
    ...guiCaps,
    models: [
      { id: "variant-a-reg", label: "Variant A" },
      { id: "variant-b-reg", label: "Variant B" },
    ],
    fastModels: ["variant-a-reg", "variant-b-reg"],
    liveInputMode: "terminal",
    presentationMode: "terminal",
    modelFamilies: [configVariantA, configVariantB],
  };

  it("projects, collapses, displays Fast, and toggles Fast on zero-selector families", () => {
    expect(modelFamilyPickerModels(guiCaps)).toEqual([
      { id: "variant-a-reg", label: "Variant A" },
      { id: "variant-b-reg", label: "Variant B" },
    ]);
    expect(
      modelFamilyDisplayConfig(guiCaps, { model: "variant-b-fast", effort: "high", fast: false }),
    ).toEqual({
      model: "variant-b-fast",
      effort: "high",
      fast: true,
    });
    expect(
      modelFamilyFastAvailable(guiCaps, { model: "variant-b-reg", effort: "high", fast: false }),
    ).toBe(true);
    expect(
      applyModelSelectionEdit(
        guiCaps,
        { model: "variant-b-reg", effort: "high", fast: false },
        { kind: "fast", value: true },
      ),
    ).toEqual({ model: "variant-b-fast", fast: false });
    expect(
      applyModelSelectionEdit(
        guiCaps,
        { model: "variant-b-fast", effort: "high", fast: false },
        { kind: "fast", value: false },
      ),
    ).toEqual({ model: "variant-b-reg", fast: false });
  });

  it("distinguishes multiple zero-selector families by label during presentation transitions", () => {
    expect(
      resolveFamilyPresentationTransition(termCaps, guiCaps, {
        model: "variant-b-reg",
        effort: "high",
        fast: true,
      }),
    ).toEqual({ model: "variant-b-fast", effort: "high", fast: false });

    expect(
      resolveFamilyPresentationTransition(guiCaps, termCaps, {
        model: "variant-b-fast",
        effort: "high",
        fast: false,
      }),
    ).toEqual({ model: "variant-b-reg", effort: "high", fast: true });
  });

  it("returns null when source or target has colliding zero-selector labels", () => {
    const dupA = { ...variantFamilyA, label: "Shared Variant" };
    const dupB = { ...variantFamilyB, label: "Shared Variant" };
    const dupGuiCaps: AgentCapability = {
      ...guiCaps,
      modelFamilies: [dupA, dupB],
    };
    const dupTermCaps: AgentCapability = {
      ...termCaps,
      modelFamilies: [
        { ...configVariantA, label: "Shared Variant" },
        { ...configVariantB, label: "Shared Variant" },
      ],
    };
    expect(
      resolveFamilyPresentationTransition(dupTermCaps, dupGuiCaps, {
        model: "variant-b-reg",
        effort: "high",
        fast: true,
      }),
    ).toBeNull();
    expect(
      resolveFamilyPresentationTransition(
        { ...termCaps, modelFamilies: [{ ...configVariantB, label: "Shared Variant" }] },
        dupGuiCaps,
        { model: "variant-b-reg", effort: "high", fast: true },
      ),
    ).toBeNull();
  });

  it("resolves zero-selector families binding both effort and fast to model", () => {
    const dualCaps: AgentCapability = {
      ...guiCaps,
      models: [
        { id: "m-lo", label: "Model Low" },
        { id: "m-hi", label: "Model High" },
        { id: "m-hi-fast", label: "Model High Fast" },
      ],
      efforts: ["low", "high"],
      modelEfforts: {},
      modelFamilies: [
        {
          model: "m-lo",
          label: "Model",
          selectors: [],
          bindings: { effort: "model", fast: "model" },
          members: [
            { model: "m-lo", selections: {}, effort: "low", fast: false },
            { model: "m-hi", selections: {}, effort: "high", fast: false },
            { model: "m-hi-fast", selections: {}, effort: "high", fast: true },
          ],
        },
      ],
    };
    expect(
      modelFamilyDisplayConfig(dualCaps, { model: "m-hi-fast", effort: "", fast: false }),
    ).toEqual({
      model: "m-hi-fast",
      effort: "high",
      fast: true,
    });
    expect(
      applyModelSelectionEdit(
        dualCaps,
        { model: "m-lo", effort: "", fast: false },
        { kind: "effort", value: "high" },
      ),
    ).toEqual({ model: "m-hi", effort: "", fast: false });
    expect(
      applyModelSelectionEdit(
        dualCaps,
        { model: "m-hi", effort: "", fast: false },
        { kind: "fast", value: true },
      ),
    ).toEqual({ model: "m-hi-fast", effort: "", fast: false });
  });
});
