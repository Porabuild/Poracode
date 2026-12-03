import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { agentStatusSchema } from "@/shared/contracts";
import {
  buildProviderVisibilityCatalog,
  computeTargetToggleUpdates,
  modelRowCheckState,
  resolveEffectiveHiddenIdsByKey,
} from "./modelVisibilityCatalog";

// The catalog reaches `buildProviderModelItems` through the ProviderModelMenu
// barrel, whose `export *` also evaluates the React menu component and its
// store/UI subtree. These tests exercise only the pure `parts/` helpers, so
// resolve the barrel to the same named runtime exports it re-exports from
// `parts/` and skip the component graph.
vi.mock("@/renderer/components/common/ProviderModelMenu", async () => {
  const { buildProviderModelItems, statusToMenuProvider } = await vi.importActual<
    typeof import("@/renderer/components/common/ProviderModelMenu/parts/buildItems")
  >("@/renderer/components/common/ProviderModelMenu/parts/buildItems");
  const { deriveSubProvider, distinctSubProviderLabel } = await vi.importActual<
    typeof import("@/renderer/components/common/ProviderModelMenu/parts/deriveSubProvider")
  >("@/renderer/components/common/ProviderModelMenu/parts/deriveSubProvider");
  return {
    buildProviderModelItems,
    statusToMenuProvider,
    deriveSubProvider,
    distinctSubProviderLabel,
  };
});

it("pins the native settings fixture to PWA family, surface, defaults and edit semantics", () => {
  const fixture = JSON.parse(
    readFileSync("protocol/remote/v3/fixtures/client-model-visibility.json", "utf8"),
  );
  expect(fixture.version).toBe(1);
  const { groups, surfaceProviders } = buildProviderVisibilityCatalog({
    agents: fixture.agents.map((agent: unknown) => agentStatusSchema.parse(agent)),
    providerOrder: fixture.providerOrder,
  });
  expect(
    groups.map((group) => ({
      kind: group.kind,
      labels: group.unifiedModels.map((row) => row.label),
      keys: group.surfaces.map((surface) => surface.hiddenModelsKey),
    })),
  ).toEqual(fixture.expectedGroups);
  const resolved = resolveEffectiveHiddenIdsByKey(surfaceProviders, fixture.savedHidden);
  expect(
    Object.fromEntries(Object.entries(resolved).map(([key, ids]) => [key, [...ids].sort()])),
  ).toEqual(
    Object.fromEntries(
      Object.entries(fixture.expectedEffectiveHidden).map(([key, ids]) => [
        key,
        (ids as string[]).toSorted(),
      ]),
    ),
  );
  const hidden = new Map(Object.entries(resolved).map(([key, ids]) => [key, new Set(ids)]));
  const family = groups[0]!.unifiedModels[0]!;
  expect(family.targets[0]!.modelIds).toEqual(["pro", "pro-fast"]);
  expect(modelRowCheckState(family, hidden)).toBe("all");
  const shared = groups[1]!.unifiedModels[0]!;
  expect(modelRowCheckState(shared, hidden)).toBe("some");
  const changes = computeTargetToggleUpdates(shared.targets, false, hidden);
  expect(changes.get("named-fixture")).toEqual(["remote/terminal", "retired-model"]);
  expect(changes.get("named-fixture-bridge")).toEqual([]);
  expect(changes.has("unrelated")).toBe(false);
});
