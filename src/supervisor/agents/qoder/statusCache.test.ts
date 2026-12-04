import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache } from "@/shared/agentStatusCache";
import { agentCapabilitySchema } from "@/shared/contracts/agent";

describe("decodeAgentStatusCache", () => {
  it("refreshes obsolete qoder capabilities for qoder without dropping another provider", () => {
    const kind = "qoder";
    const cached = {
      kind,
      label: "Qoder",
      installed: true,
      authState: "authenticated",
      capabilities: agentCapabilitySchema.parse({}),
    };
    const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
    expect(
      decodeAgentStatusCache({
        version: 69,
        windows: [cached, unaffected],
        wsl: [],
      }),
    ).toEqual({
      state: "available",
      version: 69,
      statuses: { windows: [unaffected], wsl: [], fromCache: false },
    });
  });

  it("retains current cache observations for qoder and other providers", () => {
    const kind = "qoder";
    const cached = {
      kind,
      label: "Qoder",
      installed: true,
      authState: "authenticated",
      capabilities: agentCapabilitySchema.parse({}),
    };
    const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
    expect(decodeAgentStatusCache({ version: 70, windows: [cached, unaffected], wsl: [] })).toEqual(
      {
        state: "available",
        version: 70,
        statuses: { windows: [cached, unaffected], wsl: [], fromCache: true },
      },
    );
  });
});
