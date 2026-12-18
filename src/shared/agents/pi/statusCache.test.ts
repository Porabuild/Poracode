import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache } from "@/shared/agentStatusCache";
import { agentCapabilitySchema } from "@/shared/contracts/agent";

describe("decodeAgentStatusCache", () => {
  it.each(["pi", "pi:custom"])(
    "refreshes obsolete pi model IDs for %s without dropping another provider",
    (kind) => {
      const cached = {
        kind,
        label: "Pi",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({}),
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({
          version: 72,
          windows: [cached, unaffected],
          wsl: [{ ...cached, envKind: "wsl", envDistro: "Ubuntu" }],
        }),
      ).toEqual({
        state: "available",
        version: 72,
        statuses: { windows: [unaffected], wsl: [], fromCache: false },
      });
    },
  );

  it.each(["pi", "pi:custom"])(
    "retains current cache observations for %s and other providers",
    (kind) => {
      const cached = {
        kind,
        label: "Pi",
        installed: true,
        authState: "authenticated",
        capabilities: agentCapabilitySchema.parse({}),
      };
      const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };
      expect(
        decodeAgentStatusCache({ version: 73, windows: [cached, unaffected], wsl: [] }),
      ).toEqual({
        state: "available",
        version: 73,
        statuses: { windows: [cached, unaffected], wsl: [], fromCache: true },
      });
    },
  );
});
