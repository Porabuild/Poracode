import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache } from "@/shared/agentStatusCache";
import { agentCapabilitySchema } from "@/shared/contracts/agent";

describe("decodeAgentStatusCache", () => {
  it.each(["claude", "claude:upgrade-profile"])(
    "refreshes obsolete claude capabilities for %s without dropping another provider",
    (kind) => {
      const cached = {
        kind,
        label: "Claude Code",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({}),
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      // v82 published no working window for a profile's `[1m]` picker model.
      expect(
        decodeAgentStatusCache({
          version: 82,
          windows: [cached, unaffected],
          wsl: [],
        }),
      ).toEqual({
        state: "available",
        version: 82,
        statuses: { windows: [unaffected], wsl: [], fromCache: false },
      });
    },
  );

  it.each(["claude", "claude:upgrade-profile"])(
    "retains current cache observations for %s and other providers",
    (kind) => {
      const cached = {
        kind,
        label: "Claude Code",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({}),
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({ version: 83, windows: [cached, unaffected], wsl: [] }),
      ).toEqual({
        state: "available",
        version: 83,
        statuses: { windows: [cached, unaffected], wsl: [], fromCache: true },
      });
    },
  );
});
