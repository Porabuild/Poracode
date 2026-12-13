// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { UsageSnapshot, UsageStatus, UsageWindow } from "@poracode/agents-usage";
import type { AgentInstanceConfigMap } from "@/shared/contracts";
import {
  hasRailUsage,
  isClaudeUsageProvider,
  legacyUsageProviderIdForAgent,
  needsBrowserSessionForUsage,
  pickUsageRings,
  resolveDisplayedProviders,
  resolveHostUsageProviders,
  separateCurrentUsageProvider,
  supportsApiKeyLogin,
  supportsBrowserLogin,
  usageAccountInventory,
  usageProviderIdForAgent,
  usageProvidersForAgentInstances,
  groupUsageProviders,
  usageRingGroups,
} from "./usageProviders";

const agentInstances: AgentInstanceConfigMap = {
  work: {
    id: "work",
    driver: "claude",
    displayName: "Work",
    config: { configDir: "~/.poracode/claude-profiles/work" },
  },
  home: {
    id: "home",
    driver: "claude",
    displayName: "Home",
    config: { configDir: "~/.poracode/claude-profiles/home" },
  },
  disabled: {
    id: "disabled",
    driver: "claude",
    displayName: "Disabled",
    enabled: false,
    config: { configDir: "~/.poracode/claude-profiles/disabled" },
  },
  yieldmo: {
    id: "yieldmo",
    driver: "cursor",
    displayName: "Work",
    environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } },
  },
};

describe("usageProviders", () => {
  it("uses remote snapshot IDs and host labels without including configured local profiles", () => {
    const snapshots: UsageSnapshot[] = ["codex", "claude:work", "remote-only"].map(
      (providerId) => ({
        providerId,
        status: "ok",
        windows: [],
        fetchedAt: 1,
      }),
    );
    expect(resolveHostUsageProviders(snapshots, ["claude:work", "codex"], undefined)).toEqual([
      { id: "claude:work", label: "claude:work" },
      { id: "codex", label: "Codex" },
      { id: "remote-only", label: "remote-only" },
    ]);
  });
  it("separates the current provider without mutating the saved order", () => {
    const providers = [
      { id: "codex", label: "Codex" },
      { id: "gemini", label: "Gemini" },
      { id: "claude", label: "Claude" },
    ];

    const separated = separateCurrentUsageProvider(providers, "claude");

    expect(separated.current?.id).toBe("claude");
    expect(separated.rest.map((provider) => provider.id)).toEqual(["codex", "gemini"]);
    expect(providers.map((provider) => provider.id)).toEqual(["codex", "gemini", "claude"]);
  });

  it("recognizes base Claude and Claude profile usage providers", () => {
    expect(isClaudeUsageProvider("claude")).toBe(true);
    expect(isClaudeUsageProvider("claude:work")).toBe(true);
    expect(isClaudeUsageProvider("codex")).toBe(false);
  });

  it("derives API-key and base-only browser login support from provider descriptors", () => {
    expect(supportsApiKeyLogin("zai")).toBe(true);
    expect(supportsApiKeyLogin("kimi")).toBe(true);
    expect(supportsApiKeyLogin("qwen")).toBe(true);
    expect(supportsApiKeyLogin("qoder")).toBe(true);
    expect(supportsApiKeyLogin("grok")).toBe(false);
    expect(supportsBrowserLogin("grok")).toBe(true);
    expect(supportsBrowserLogin("grok:work")).toBe(false);
    expect(supportsBrowserLogin("qwen")).toBe(true);
    expect(supportsBrowserLogin("qoder")).toBe(true);
  });

  describe("needsBrowserSessionForUsage", () => {
    describe("no longer flags OpenCode as needing a browser session for usage", () => {
      it('"opencode"', () => {
        // OpenCode Go meters come from the direct /zen/go/v1/usage API-key
        // endpoint now; the cookie session is only a fallback / Zen balance source.
        expect(needsBrowserSessionForUsage("opencode")).toBe(false);
      });

      it('"grok"', () => {
        expect(needsBrowserSessionForUsage("grok")).toBe(false);
      });
    });
  });

  it("adds Claude profile providers after the base Claude provider", () => {
    const providers = usageProvidersForAgentInstances(agentInstances);
    const claudeIndex = providers.findIndex((provider) => provider.id === "claude");

    expect(providers.slice(claudeIndex, claudeIndex + 3).map((provider) => provider.id)).toEqual([
      "claude",
      "claude:home",
      "claude:work",
    ]);
    expect(providers.find((provider) => provider.id === "claude:home")?.label).toBe("Claude Home");
  });

  it("maps legacy Cursor profile instances onto canonical grok:<id> without duplicate base cards", () => {
    const providers = usageProvidersForAgentInstances(agentInstances);
    const grokIndex = providers.findIndex((provider) => provider.id === "grok");

    expect(grokIndex).toBeGreaterThanOrEqual(0);
    expect(providers.some((provider) => provider.id.startsWith("cursor"))).toBe(false);
    expect(providers.slice(grokIndex, grokIndex + 2).map((provider) => provider.id)).toEqual([
      "grok",
      "grok:yieldmo",
    ]);
    expect(providers.find((provider) => provider.id === "grok:yieldmo")?.label).toBe(
      "Grok Build Work",
    );
  });

  it("emits exactly one usage entry per Grok Build profile regardless of SDK API key", () => {
    const providers = usageProvidersForAgentInstances({
      work: {
        id: "work",
        driver: "grok",
        displayName: "Work",
        environment: { CURSOR_API_KEY: { value: "lc-redacted", sensitive: true } },
      },
      noKey: { id: "noKey", driver: "grok", displayName: "No key" },
    });

    const grokProviders = providers.filter(
      (provider) => provider.id.startsWith("grok") || provider.id.startsWith("cursor"),
    );
    expect(grokProviders.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "grok", label: "Grok Build" },
      { id: "grok:noKey", label: "Grok Build No key" },
      { id: "grok:work", label: "Grok Build Work" },
    ]);
    expect(providers.find((provider) => provider.id === "grok")?.supportsBrowserLogin).toBe(true);
    expect(providers.find((provider) => provider.id === "grok:work")?.supportsBrowserLogin).toBe(
      undefined,
    );
  });

  it("retains older remote host scoped Windows/WSL and legacy SDK labels for backward compatibility", () => {
    const providerIds = ["grok:work", "grok:work@native", "grok:work@wsl:Ubuntu%20Work"];
    const snapshots: UsageSnapshot[] = providerIds.map((providerId, index) => ({
      providerId,
      fetchedAt: 100,
      status: index === 0 ? "unsupported" : "ok",
      windows: [],
    }));
    const providers = usageProvidersForAgentInstances(
      {
        work: { driver: "grok", id: "work", displayName: "Work" },
      },
      usageAccountInventory(snapshots),
    );
    expect(providers.filter(({ id }) => id.startsWith("grok:work"))).toEqual([
      expect.objectContaining({ id: providerIds[1], label: "Grok Build Work (Windows)" }),
      expect.objectContaining({ id: providerIds[2], label: "Grok Build Work (WSL: Ubuntu Work)" }),
    ]);
    expect(
      resolveHostUsageProviders(
        [...snapshots, { providerId: "cursor:work", fetchedAt: 100, status: "ok", windows: [] }],
        [],
        {
          windows: [
            {
              kind: "grok:work",
              label: "Grok Build Work",
              installed: true,
              authState: "authenticated",
              capabilities: {} as never,
            },
          ],
          wsl: [],
          updatedAt: "2026-12-12T00:00:00.000Z",
        },
      ),
    ).toEqual([
      { id: "grok:work@native", label: "Grok Build Work (Windows)" },
      { id: "grok:work@wsl:Ubuntu%20Work", label: "Grok Build Work (WSL: Ubuntu Work)" },
      { id: "cursor:work", label: "Grok Build Work" },
    ]);
    expect(
      usageProvidersForAgentInstances(undefined, usageAccountInventory(snapshots))
        .filter(({ id }) => id.startsWith("grok:work"))
        .map(({ id }) => id),
    ).toEqual(providerIds.slice(1));
    const group = groupUsageProviders([
      ...providers.filter(({ id }) => id.startsWith("grok:work")),
      { id: "cursor:work", label: "Grok Build Work" },
    ])[0];
    expect(group?.label).toBe("Grok Build Work");
    expect(group?.runtimes.map(({ label }) => label)).toEqual([
      "Grok Build Work (Windows)",
      "Grok Build Work (WSL: Ubuntu Work)",
      "Grok Build Work",
    ]);

    // Offline/WSL-only/older-host edge cases: never expose raw profile IDs or retired SDK/Cursor names.
    expect(
      resolveHostUsageProviders(
        [
          { providerId: "grok:work", fetchedAt: 100, status: "ok", windows: [] },
          { providerId: "grok:wslonly@wsl:Ubuntu", fetchedAt: 100, status: "ok", windows: [] },
          { providerId: "cursor", fetchedAt: 100, status: "ok", windows: [] },
          { providerId: "cursor:work", fetchedAt: 100, status: "ok", windows: [] },
        ],
        [],
        undefined,
      ),
    ).toEqual([
      { id: "grok:work", label: "Grok Build work" },
      { id: "grok:wslonly@wsl:Ubuntu", label: "Grok Build wslonly (WSL: Ubuntu)" },
      { id: "cursor", label: "Grok Build" },
      { id: "cursor:work", label: "Grok Build work" },
    ]);

    expect(
      resolveHostUsageProviders(
        [
          { providerId: "grok:work", fetchedAt: 100, status: "ok", windows: [] },
          { providerId: "cursor", fetchedAt: 100, status: "ok", windows: [] },
          { providerId: "cursor:work", fetchedAt: 100, status: "ok", windows: [] },
        ],
        [],
        {
          windows: [
            {
              kind: "cursor",
              label: "Grok Build SDK",
              installed: true,
              authState: "authenticated",
              capabilities: {} as never,
            },
            {
              kind: "cursor:work",
              label: "Grok Build SDK Work",
              installed: true,
              authState: "authenticated",
              capabilities: {} as never,
            },
          ],
          wsl: [
            {
              kind: "grok:work",
              label: "Grok Build WSL Work",
              installed: true,
              authState: "authenticated",
              capabilities: {} as never,
            },
          ],
          updatedAt: "2026-12-12T00:00:00.000Z",
        },
      ),
    ).toEqual([
      { id: "grok:work", label: "Grok Build WSL Work" },
      { id: "cursor", label: "Grok Build" },
      { id: "cursor:work", label: "Grok Build WSL Work" },
    ]);

    expect(usageProviderIdForAgent("cursor", undefined, undefined)).toBe("grok");
    expect(usageProviderIdForAgent("cursor:work", undefined, undefined)).toBe("grok:work");
    expect(legacyUsageProviderIdForAgent("cursor", undefined)).toBe("cursor");
    expect(legacyUsageProviderIdForAgent("cursor:work", "work")).toBe("cursor:work");
  });

  it.each(["grok", "grok:work", "cursor", "cursor:yieldmo"])(
    "rings shared weekly and SDK model/API quotas cleanly for %s",
    (id) => {
      const weekly: UsageWindow = { id: "weekly", label: "Weekly", usedPercent: 9 };
      const extra: UsageWindow = {
        id: "extra-usage",
        label: "Extra usage",
        usedPercent: 90,
        unit: "usd",
      };
      expect(pickUsageRings(id, [weekly, extra])).toEqual({ outer: weekly });
      const auto: UsageWindow = { id: "cursor-auto", label: "Grok Build Models", usedPercent: 20 };
      const api: UsageWindow = { id: "cursor-api", label: "API", usedPercent: 30 };
      expect(pickUsageRings(id, [auto, api])).toEqual({ outer: auto, inner: api });
      const monthly: UsageWindow = { id: "monthly", label: "Monthly credits", usedPercent: 45 };
      expect(pickUsageRings(id, [monthly])).toEqual({ outer: monthly });
    },
  );

  it("orders, disables, and rings Claude profiles like Claude", () => {
    const providers = resolveDisplayedProviders(
      ["claude:work", "claude"],
      ["claude:home"],
      agentInstances,
    );
    expect(providers.slice(0, 2).map((provider) => provider.id)).toEqual(["claude:work", "claude"]);
    expect(providers.some((provider) => provider.id === "claude:home")).toBe(false);

    const windows: UsageWindow[] = [
      { id: "weekly", label: "Weekly", usedPercent: 20, unit: "percent" },
      { id: "session-5h", label: "Session", usedPercent: 60, unit: "percent" },
    ];
    expect(pickUsageRings("claude:work", windows)).toEqual({
      outer: windows[1],
      inner: windows[0],
    });
  });

  it("uses the Fable weekly window as a Claude inner ring when present", () => {
    const windows: UsageWindow[] = [
      { id: "session-5h", label: "Session", usedPercent: 80, unit: "percent" },
      { id: "weekly-fable", label: "Weekly (Fable)", usedPercent: 25, unit: "percent" },
    ];
    expect(pickUsageRings("claude", windows)).toEqual({
      outer: windows[0],
      inner: windows[1],
    });
  });

  it("rings z.ai with the 5h window only when there is no weekly (MCP/monthly stays off the ring)", () => {
    const windows: UsageWindow[] = [
      { id: "session-5h", label: "Session (5h)", usedPercent: 0 },
      { id: "monthly", label: "MCP", usedPercent: 2 },
    ];
    const rings = pickUsageRings("zai", windows);
    expect(rings.outer?.id).toBe("session-5h");
    expect(rings.inner).toBeUndefined();
  });

  it("rings z.ai with 5h + weekly when a weekly window is present, never the monthly MCP window", () => {
    const windows: UsageWindow[] = [
      { id: "session-5h", label: "Session (5h)", usedPercent: 25 },
      { id: "weekly", label: "Weekly", usedPercent: 9 },
      { id: "monthly", label: "MCP", usedPercent: 22 },
    ];
    const rings = pickUsageRings("zai", windows);
    expect(rings.outer?.id).toBe("session-5h");
    expect(rings.inner?.id).toBe("weekly");
  });

  it("rings Kimi with the 5h rate limit outside and the weekly quota inside", () => {
    const windows: UsageWindow[] = [
      { id: "weekly", label: "Weekly", usedPercent: 10 },
      { id: "session-5h", label: "Session (5h)", usedPercent: 70 },
    ];
    const rings = pickUsageRings("kimi", windows);
    expect(rings.outer?.id).toBe("session-5h");
    expect(rings.inner?.id).toBe("weekly");
  });

  it("rings Muse Code with the 5h window outside and the weekly quota inside", () => {
    const windows: UsageWindow[] = [
      { id: "weekly", label: "Weekly", usedPercent: 10 },
      { id: "session-5h", label: "Session (5h)", usedPercent: 70 },
    ];
    const rings = pickUsageRings("muse", windows);
    expect(rings.outer?.id).toBe("session-5h");
    expect(rings.inner?.id).toBe("weekly");
  });

  it("rings Alibaba Token Plan with the 5h quota outside and weekly quota inside", () => {
    const windows: UsageWindow[] = [
      { id: "monthly", label: "Monthly", usedPercent: 5 },
      { id: "weekly", label: "Weekly", usedPercent: 10 },
      { id: "session-5h", label: "Session (5h)", usedPercent: 70 },
    ];
    const rings = pickUsageRings("qwen", windows);
    expect(rings.outer?.id).toBe("session-5h");
    expect(rings.inner?.id).toBe("weekly");
  });

  describe.each(["opencode", "commandcode"])("%s quota rings", (providerId) => {
    const session: UsageWindow = { id: "session-5h", label: "Session (5h)", usedPercent: 4 };
    const weekly: UsageWindow = { id: "weekly", label: "Weekly", usedPercent: 20 };
    const monthly: UsageWindow = { id: "monthly", label: "Monthly", usedPercent: 90 };

    it("shows the 5h and weekly quotas even when monthly usage is higher", () => {
      expect(pickUsageRings(providerId, [monthly, weekly, session])).toEqual({
        outer: session,
        inner: weekly,
      });
    });

    it("keeps both rings when the 5h and weekly quotas are unused", () => {
      const unusedSession = { ...session, usedPercent: 0 };
      const unusedWeekly = { ...weekly, usedPercent: 0 };
      expect(pickUsageRings(providerId, [unusedSession, unusedWeekly, monthly])).toEqual({
        outer: unusedSession,
        inner: unusedWeekly,
      });
    });

    it("uses the monthly quota inside when weekly is unavailable", () => {
      expect(pickUsageRings(providerId, [monthly, session])).toEqual({
        outer: session,
        inner: monthly,
      });
    });

    it("shows a single ring when only one quota window is available", () => {
      for (const window of [session, weekly, monthly]) {
        expect(pickUsageRings(providerId, [window])).toEqual({ outer: window });
      }
    });
  });

  it("rings Qoder with the monthly credits window", () => {
    const windows: UsageWindow[] = [
      { id: "monthly", label: "Credits", usedPercent: 45, unit: "credits" },
    ];
    const rings = pickUsageRings("qoder", windows);
    expect(rings.outer?.id).toBe("monthly");
  });

  describe("Antigravity ring groups", () => {
    const windows: UsageWindow[] = [
      { id: "antigravity:gemini:session-5h", label: "Gemini · 5h", usedPercent: 60 },
      { id: "antigravity:gemini:weekly", label: "Gemini · Weekly", usedPercent: 11 },
      { id: "antigravity:claude:session-5h", label: "Claude · 5h", usedPercent: 0 },
      { id: "antigravity:claude:weekly", label: "Claude · Weekly", usedPercent: 0 },
    ];

    it("exposes the Gemini and Claude+GPT swap groups", () => {
      expect(usageRingGroups("antigravity").map((g) => g.key)).toEqual(["gemini", "claude"]);
      expect(usageRingGroups("claude")).toEqual([]);
    });

    it("defaults to the Gemini group (5h outer, weekly inner)", () => {
      const rings = pickUsageRings("antigravity", windows);
      expect(rings.outer?.id).toBe("antigravity:gemini:session-5h");
      expect(rings.inner?.id).toBe("antigravity:gemini:weekly");
    });

    it("swaps to the Claude group when selected", () => {
      const rings = pickUsageRings("antigravity", windows, "claude");
      expect(rings.outer?.id).toBe("antigravity:claude:session-5h");
      expect(rings.inner?.id).toBe("antigravity:claude:weekly");
    });

    it("falls back to the most-constrained window when the selected group is absent", () => {
      const onlyClaude = windows.filter((w) => w.id.startsWith("antigravity:claude"));
      // Selecting the Gemini group but only Claude windows are present.
      const rings = pickUsageRings("antigravity", onlyClaude, "gemini");
      expect(rings.outer?.id).toBe("antigravity:claude:session-5h");
      expect(rings.inner).toBeUndefined();
    });

    it("dynamically adds ring groups for new Antigravity quota groups like Gemini 4 Argon", () => {
      const withArgon: UsageWindow[] = [
        ...windows,
        {
          id: "antigravity:gemini-4-argon:weekly",
          label: "Gemini 4 Argon · Weekly",
          usedPercent: 61,
        },
      ];
      expect(usageRingGroups("antigravity", withArgon).map((g) => [g.key, g.label])).toEqual([
        ["gemini", "Gemini"],
        ["claude", "Claude & GPT"],
        ["gemini-4-argon", "Gemini 4 Argon"],
      ]);
      const rings = pickUsageRings("antigravity", withArgon, "gemini-4-argon");
      expect(rings.outer?.id).toBe("antigravity:gemini-4-argon:weekly");
      expect(rings.inner).toBeUndefined();
    });

    it("renders legacy Gemini pool windows when the Gemini ring group is selected", () => {
      const hybridWindows: UsageWindow[] = [
        { id: "antigravity:gemini-pro", label: "Gemini Pro", usedPercent: 25 },
        { id: "antigravity:claude:session-5h", label: "Claude · 5h", usedPercent: 60 },
        { id: "antigravity:claude:weekly", label: "Claude · Weekly", usedPercent: 40 },
      ];
      const rings = pickUsageRings("antigravity", hybridWindows, "gemini");
      expect(rings.outer?.id).toBe("antigravity:gemini-pro");
      expect(rings.inner).toBeUndefined();
    });
  });
});

describe("hasRailUsage", () => {
  const snapshot = (status: UsageStatus): UsageSnapshot => ({
    providerId: "kimi",
    status,
    windows: [],
    fetchedAt: 0,
  });

  // Signed-out and usage-less providers belong in Settings, not the rail;
  // everything else is readable now or recovers on its own. `undefined` keeps a
  // cold start from painting an empty rail.
  it.each<[UsageStatus | "pending", boolean]>([
    ["ok", true],
    ["app-not-running", true],
    ["rate-limited", true],
    ["quota-hit", true],
    ["error", true],
    ["pending", true],
    ["auth-missing", false],
    ["unsupported", false],
  ])("keeps %s in the rail: %s", (status, expected) => {
    expect(hasRailUsage(status === "pending" ? undefined : snapshot(status))).toBe(expected);
  });

  it("keeps retained usage visible when authentication cannot be refreshed", () => {
    expect(
      hasRailUsage({
        ...snapshot("auth-missing"),
        windows: [{ id: "weekly", label: "Weekly", usedPercent: 56 }],
      }),
    ).toBe(true);
  });
});
