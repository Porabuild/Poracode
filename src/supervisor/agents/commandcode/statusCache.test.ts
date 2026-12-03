import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache } from "@/shared/agentStatusCache";
import { agentCapabilitySchema } from "@/shared/contracts/agent";

describe("decodeAgentStatusCache", () => {
  it.each(["commandcode", "commandcode:profile"])(
    "refreshes obsolete commandcode capabilities for %s without dropping another provider",
    (kind) => {
      const cached = {
        kind,
        label: "Command Code",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({}),
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({
          version: 75,
          windows: [cached, unaffected],
          wsl: [],
        }),
      ).toEqual({
        state: "available",
        version: 75,
        statuses: { windows: [unaffected], wsl: [], fromCache: false },
      });
    },
  );

  it.each(["commandcode", "commandcode:profile"])(
    "retains current cache observations for %s and other providers",
    (kind) => {
      const cached = {
        kind,
        label: "Command Code",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({}),
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({ version: 76, windows: [cached, unaffected], wsl: [] }),
      ).toEqual({
        state: "available",
        version: 76,
        statuses: { windows: [cached, unaffected], wsl: [], fromCache: true },
      });
    },
  );
});
