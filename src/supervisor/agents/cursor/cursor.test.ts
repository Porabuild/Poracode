import { beforeEach, describe, expect, it, vi } from "vitest";
import { migrateLegacyGrokSdkSelection } from "@/shared/agents/grok/runtimeSelection";
import type { CreateStructuredSessionInput } from "../base";
import { createGrokSdkSession, shouldUseGrokSdkSession } from "./index";
import { CursorSdkSession } from "./sdkSession";

const createSdkSession = vi.spyOn(CursorSdkSession, "create");

function input(
  overrides: Partial<CreateStructuredSessionInput> = {},
): CreateStructuredSessionInput {
  return {
    threadId: "thread-1",
    projectLocation: { kind: "posix", path: "/repo" },
    config: { model: "composer-2.5" },
    presentationMode: "gui",
    ...overrides,
  };
}

function ref(providerSessionId: string) {
  return { providerSessionId, discoveredAt: "2026-07-27T00:00:00.000Z" };
}

describe("Grok Build SDK session selection", () => {
  beforeEach(() => {
    createSdkSession.mockReset().mockResolvedValue({} as CursorSdkSession);
  });

  it("selects SDK for an explicit new-thread choice or SDK reference", () => {
    expect(shouldUseGrokSdkSession({ runtimeVariant: "sdk" })).toBe(true);
    expect(shouldUseGrokSdkSession({ runtimeVariant: "acp" })).toBe(false);
    expect(shouldUseGrokSdkSession({ runtimeVariant: "acp" }, ref("sdk:agent-123"))).toBe(true);
    expect(shouldUseGrokSdkSession({ runtimeVariant: "sdk" }, ref("grok-acp-session"))).toBe(false);
  });

  it("passes the base Grok settings and stored SDK reference to its worker session", async () => {
    const request = input({
      agentSettings: { sdkApiKey: "base-grok-key" },
      sessionRef: ref("sdk:agent-123"),
    });

    await createGrokSdkSession(request);

    expect(createSdkSession).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("preserves a migrated named profile SDK resume and uses the profile's own credential", async () => {
    const sessionRef = ref("sdk:profile-agent");
    const migrated = migrateLegacyGrokSdkSelection({
      agentKind: "cursor:work",
      config: { model: "composer-2.5" },
      sessionRef,
    });
    expect(migrated).toMatchObject({
      agentKind: "grok:work",
      config: { runtimeVariant: "sdk" },
      sessionRef,
    });
    expect(shouldUseGrokSdkSession({ runtimeVariant: "acp" }, migrated.sessionRef)).toBe(true);
    const request = input({
      agentSettings: { sdkApiKey: "base-grok-key" },
      env: { GROK_BUILD_API_KEY: "scoped-key" },
      config: migrated.config,
      sessionRef: migrated.sessionRef,
    });

    await createGrokSdkSession(request, {
      kind: "profile",
      apiKey: "profile-key",
    });

    expect(createSdkSession).toHaveBeenCalledExactlyOnceWith({
      ...request,
      agentSettings: { sdkApiKey: "profile-key" },
    });
  });

  it("requires a named SDK profile to supply its own API key", async () => {
    const request = input({ agentSettings: { sdkApiKey: "base-key" } });
    await expect(createGrokSdkSession(request, { kind: "profile" })).rejects.toThrow(
      "Grok Build SDK profiles require a CURSOR_API_KEY.",
    );
    expect(createSdkSession).not.toHaveBeenCalled();
  });

  it("rejects an unprefixed session if a caller bypasses SDK routing", async () => {
    await expect(
      createGrokSdkSession(input({ sessionRef: ref("legacy-acp-session") })),
    ).rejects.toThrow(/retired Cursor CLI or ACP runtime and cannot be resumed/);
    expect(createSdkSession).not.toHaveBeenCalled();
  });
});
