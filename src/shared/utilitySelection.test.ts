import { describe, expect, it } from "vitest";
import type { ModelSelection } from "./selectionBinding.schemas";
import { readUtilitySelection, utilitySelectionOwner } from "./utilitySelection";

describe("readUtilitySelection", () => {
  it("builds the unstamped scalar tuple when no canonical object is present", () => {
    expect(readUtilitySelection(undefined, { model: "m1", effort: "", fast: false })).toEqual({
      model: "m1",
      effort: "",
      fast: false,
    });
  });

  it("returns the present canonical tuple verbatim, binding and carriers intact", () => {
    const canonical: ModelSelection = {
      model: "lead-a+sidekick-b",
      effort: "",
      fast: false,
      thinking: false,
      contextSize: "default",
      selectionBinding: {
        version: 1,
        kind: "family-member",
        owner: { agentKind: "devin:profile-1", presentationMode: "terminal" },
        model: "lead-a+sidekick-b",
        inertValues: { effort: "", fast: false },
      },
    };
    expect(
      readUtilitySelection(canonical, { model: "scalar", effort: "high", fast: true }),
    ).toEqual(canonical);
  });

  it("treats a present-but-invalid object as absent and falls back to the scalars", () => {
    const invalid = {
      model: "m1",
      effort: "",
      fast: false,
      bogusAxis: true,
    } as unknown as ModelSelection;
    expect(readUtilitySelection(invalid, { model: "m1", effort: "high", fast: false })).toEqual({
      model: "m1",
      effort: "high",
      fast: false,
    });
  });
});

describe("utilitySelectionOwner", () => {
  it("keeps the full adapter kind (profile suffix included) and declares no instance id", () => {
    expect(utilitySelectionOwner("devin:profile-1", "gui")).toStrictEqual({
      agentKind: "devin:profile-1",
      presentationMode: "gui",
    });
  });
});
