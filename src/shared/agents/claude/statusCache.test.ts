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
      // v92 rows predate the v93 parity fixes; v97 rows do not report the
      // read-only one-shot workspace.
      for (const version of [92, 97]) {
        expect(decodeAgentStatusCache({ version, windows: [cached, unaffected], wsl: [] })).toEqual(
          {
            state: "available",
            version,
            statuses: { windows: [unaffected], wsl: [], fromCache: false },
          },
        );
      }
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
        decodeAgentStatusCache({ version: 98, windows: [cached, unaffected], wsl: [] }),
      ).toEqual({
        state: "available",
        version: 98,
        statuses: { windows: [cached, unaffected], wsl: [], fromCache: true },
      });
    },
  );
});
