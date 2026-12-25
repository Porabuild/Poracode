import { describe, expect, it } from "vitest";
import { z } from "zod";
import { usageSnapshotSchema } from "@poracode/agents-usage/types";
import { providerUsageResponseSchema } from "./usage";

describe("provider usage display metadata compatibility", () => {
  const previous = { snapshots: [], fromCache: true };

  it("continues decoding the previous released response shape", () => {
    expect(providerUsageResponseSchema.parse(previous)).toEqual(previous);
  });

  it("keeps recorded activity separate from provider quota for older clients", () => {
    const old = { providerId: "agent", status: "auth-missing", windows: [], fetchedAt: 10 };
    const legacy = usageSnapshotSchema.omit({ localActivity: true });
    expect(usageSnapshotSchema.parse(old)).toEqual(old);
    for (const localActivity of [{ tokens: 200 }, { creditsUsed: 1.2 }]) {
      const updated = { ...old, localActivity };
      expect(usageSnapshotSchema.parse(updated)).toEqual(updated);
      expect(legacy.parse(updated)).toEqual(old);
    }
  });

  it("keeps previous readers correct when selected window IDs are added", () => {
    const legacyReader = z.object({
      snapshots: z.array(usageSnapshotSchema),
      fromCache: z.boolean(),
    });
    const next = { ...previous, ringLayouts: { "agent:work": { outerWindowId: "session-5h" } } };
    expect(legacyReader.parse(next)).toEqual(previous);
    expect(providerUsageResponseSchema.parse(next)).toEqual(next);
  });
});
