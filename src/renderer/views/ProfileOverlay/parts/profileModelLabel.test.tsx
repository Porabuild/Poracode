import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, ProfileSkillUsage } from "@/shared/contracts";
import { formatHumanModelLabel } from "@/shared/modelLabels";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ModelUsage } from "./ModelUsage";
import { PluginUsage } from "./PluginUsage";
import { formatProfileModelEntry } from "./profileModelLabel";

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: ({ kind }: { kind: string }) => <span data-testid={`provider-icon-${kind}`} />,
}));

afterEach(() => {
  cleanup();
});

describe("formatHumanModelLabel", () => {
  it("formats historical and gateway-prefixed model ids into Poracode display names", () => {
    expect(formatHumanModelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(formatHumanModelLabel("claude-sonnet-5-6")).toBe("Sonnet 5.6");
    expect(formatHumanModelLabel("claude-fable-5-2")).toBe("Fable 5.2");
    expect(formatHumanModelLabel("gpt-6.2-sol")).toBe("GPT-6.2 Sol");
    expect(formatHumanModelLabel("gpt-6-astra")).toBe("GPT-6 Astra");
    expect(formatHumanModelLabel("gpt-6.1-terra")).toBe("GPT-6.1 Terra");
    expect(formatHumanModelLabel("google-ai-plan/gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(formatHumanModelLabel("zai-coding-plan/glm-5.4")).toBe("GLM 5.4");
    expect(formatHumanModelLabel("openrouter/deepseek/deepseek-v4.1-flash")).toBe(
      "DeepSeek V4.1 Flash",
    );
    expect(formatHumanModelLabel("glm-5.4[1m]")).toBe("GLM 5.4 · 1M");
    expect(formatHumanModelLabel("claude-opus-4-6[1m]")).toBe("Opus 4.6 · 1M");
  });
});

describe("formatProfileModelEntry", () => {
  it("prefers installed provider capability labels and omits redundant provider suffixes", () => {
    const statuses: AgentStatus[] = [
      {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol (Live)" }],
        } as unknown as AgentStatus["capabilities"],
      },
    ];
    expect(
      formatProfileModelEntry(
        { key: "codex\x1fgpt-6.2-sol", label: "gpt-6.2-sol (Codex)" },
        statuses,
      ),
    ).toEqual({
      providerKey: "codex",
      modelLabel: "GPT-6.2 Sol (Live)",
      accountSuffix: undefined,
    });
  });

  it("keeps non-default account suffixes while dropping default instance suffixes", () => {
    expect(
      formatProfileModelEntry({
        key: "claude:work\x1fclaude-opus-5-5",
        label: "claude-opus-5-5 (Claude - work)",
      }),
    ).toEqual({
      providerKey: "claude",
      modelLabel: "Opus 5.5",
      accountSuffix: "work",
    });
    expect(
      formatProfileModelEntry({
        key: "gemini:default\x1fgemini-4-neon",
        label: "gemini-4-neon (Gemini - default)",
      }),
    ).toEqual({
      providerKey: "gemini",
      modelLabel: "Gemini 4 Neon",
      accountSuffix: undefined,
    });
    // Preserves host-formatted display suffix without hardcoding vendor literals.
    expect(
      formatProfileModelEntry({
        key: "claude:custom-1\x1fglm-5.4",
        label: "glm-5.4 (Claude - Work Account)",
      }),
    ).toEqual({
      providerKey: "claude",
      modelLabel: "GLM 5.4",
      accountSuffix: "Work Account",
    });
  });
});

describe("PluginUsage and ModelUsage presentation", () => {
  it("renders proportional progress bars for skills and MCP servers", () => {
    const items: ProfileSkillUsage[] = [
      { kind: "skill", name: "deep-review", displayName: "deep-review", runCount: 20 },
      { kind: "skill", name: "verify", displayName: "verify", runCount: 5 },
    ];
    const { container } = render(<PluginUsage items={items} title="Skills" />);
    const bars = [...container.querySelectorAll<HTMLElement>(".bg-foreground.rounded-full")];
    expect(bars).toHaveLength(2);
    expect(bars[0]!.style.width).toBe("100%");
    expect(bars[1]!.style.width).toBe("25%");
  });

  it("renders model usage with provider icon prefix and nice labels without redundant footer", () => {
    render(
      <ModelUsage
        tokens={{
          available: true,
          scope: "device",
          device: {
            id: "d1",
            label: "Mac",
            platform: "darwin",
            isCurrent: true,
            lastActiveAt: 0,
          },
          generatedAt: 0,
          timezoneOffsetMinutes: 0,
          windowDays: 30,
          lifetimeTokens: 1_000,
          peakDayTokens: 1_000,
          providers: [{ provider: "codex", label: "Codex", tokens: 1_000, percent: 100 }],
          accounts: [],
          models: [
            {
              key: "codex\x1fgpt-6.2-sol",
              label: "gpt-6.2-sol (Codex)",
              count: 1_000,
              percent: 100,
            },
          ],
          tokenHeatmap: { metric: "tokens", windowDays: 30, max: 1_000, cells: [] },
          unavailableProviders: [],
        }}
        coreModels={[]}
        loading={false}
        metric="tokens"
      />,
    );
    expect(screen.getByTestId("provider-icon-codex")).toBeTruthy();
    expect(screen.getByText("GPT-6.2 Sol")).toBeTruthy();
    expect(screen.queryByText(/gpt-6\.2-sol/)).toBeNull();
    expect(screen.queryByText(/Tokens from/)).toBeNull();
  });
});
