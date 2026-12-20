import { describe, expect, it } from "vitest";
import { isolatePassiveProviderDiscovery } from "./realHostProcess.ts";

describe("passive provider discovery", () => {
  it("isolates discovery without changing the parent environment", () => {
    const inherited = { PATH: "fixture-path", poracode_mock_agents: "0" };
    const env = isolatePassiveProviderDiscovery(inherited);
    expect(env.PORACODE_MOCK_AGENTS).toBe("1");
    expect(env.poracode_mock_agents).toBeUndefined();
    expect(env.PATH).toBe("fixture-path");
    expect(inherited.poracode_mock_agents).toBe("0");
  });

  it("normalizes the guard for both detection and usage", () => {
    const env = isolatePassiveProviderDiscovery({ PORACODE_MOCK_AGENTS: "TRUE" });
    expect(env.PORACODE_MOCK_AGENTS).toBe("1");
  });
});
