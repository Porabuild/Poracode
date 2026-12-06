import { describe, expect, it } from "vitest";
import { CREW_BINDING_RUNTIME_VERSION, CREW_BINDING_VERSION } from "../../crew";
import { hasExplicitThreadRuntimeSelection } from "./threadRuntimeSelection";

const startWithCrew = (crew: unknown) => ({ config: { crew } });

describe("hasExplicitThreadRuntimeSelection", () => {
  it("treats crew bindings that can pin a runtime variant (v2 and v3) as explicit", () => {
    expect(
      hasExplicitThreadRuntimeSelection(startWithCrew({ version: CREW_BINDING_RUNTIME_VERSION })),
    ).toBe(true);
    expect(
      hasExplicitThreadRuntimeSelection(startWithCrew({ version: CREW_BINDING_VERSION })),
    ).toBe(true);
  });

  it("leaves a version 1 crew, an unknown newer crew and no crew on the legacy path", () => {
    expect(hasExplicitThreadRuntimeSelection(startWithCrew({ version: 1 }))).toBe(false);
    expect(
      hasExplicitThreadRuntimeSelection(startWithCrew({ version: CREW_BINDING_VERSION + 1 })),
    ).toBe(false);
    expect(hasExplicitThreadRuntimeSelection(startWithCrew({ version: "3" }))).toBe(false);
    expect(hasExplicitThreadRuntimeSelection(startWithCrew(null))).toBe(false);
    expect(hasExplicitThreadRuntimeSelection({ config: {} })).toBe(false);
    expect(hasExplicitThreadRuntimeSelection({})).toBe(false);
    expect(hasExplicitThreadRuntimeSelection(undefined)).toBe(false);
  });

  it("treats a runtime variant on the config as explicit regardless of the crew", () => {
    expect(
      hasExplicitThreadRuntimeSelection({
        config: { runtimeVariant: "sdk", crew: { version: 1 } },
      }),
    ).toBe(true);
  });
});
