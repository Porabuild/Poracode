import { describe, expect, it } from "vitest";
import {
  bucketCount,
  bucketDurationMs,
  bucketPromptLength,
  classifyAnalyticsModel,
  classifyModelFamily,
  normalizeAnalyticsProvider,
  normalizeComposerEffort,
  normalizeComposerFastMode,
  normalizeComposerPermission,
  normalizeComposerWorkMode,
  sanitizeProductAnalyticsEvent,
  sanitizeProductAnalyticsProperties,
} from "./posthogPrivacy";

describe("posthog product analytics privacy", () => {
  describe("sanitizeProductAnalyticsProperties", () => {
    it("keeps only allowlisted product analytics properties", () => {
      expect(
        sanitizeProductAnalyticsProperties({
          provider: "codex",
          presentation: "gui",
          effort: "high",
          project_id: "secret",
          repo: "secret-repo",
          prompt: "do something",
          code: "const token = 1",
          branch: "feature/private",
        }),
      ).toEqual({
        provider: "codex",
        presentation: "gui",
        effort: "high",
      });
    });

    it("keeps allowlisted keys that include sensitive words", () => {
      expect(
        sanitizeProductAnalyticsProperties({
          auto_generated_message: true,
          browser_mcp: true,
          file_segment_count: 2,
          has_remote: true,
          has_worktree: true,
          mcp_segment_count: 1,
          skill_segment_count: 1,
          worktree_count_bucket: "2_3",
        }),
      ).toEqual({
        auto_generated_message: true,
        browser_mcp: true,
        file_segment_count: 2,
        has_remote: true,
        has_worktree: true,
        mcp_segment_count: 1,
        skill_segment_count: 1,
        worktree_count_bucket: "2_3",
      });
    });

    it("scrubs sensitive strings even for allowlisted keys", () => {
      expect(
        sanitizeProductAnalyticsProperties({
          source: "/Users/alice/private-repo/src/app.ts token=abc123",
          action: "Bearer abcdef",
        }),
      ).toEqual({
        source: "[path] token=[redacted]",
        action: "Bearer [redacted]",
      });
    });

    it("drops unknown properties regardless of key sensitivity", () => {
      expect(
        sanitizeProductAnalyticsProperties({
          approval_policy: "on-request",
          custom_count: 1,
          fast: true,
          mode: "agent",
          repo: "secret-repo",
          sandbox_mode: "workspace-write",
          worktree_path: "/Users/alice/repo",
        }),
      ).toEqual({});
    });

    it("keeps composer semantics instead of internal provider config", () => {
      expect(
        sanitizeProductAnalyticsProperties({
          fast_mode: "off",
          permission_level: "supervised",
          work_mode: "work",
        }),
      ).toEqual({
        fast_mode: "off",
        permission_level: "supervised",
        work_mode: "work",
      });
    });

    it("keeps null values and drops undefined or empty strings", () => {
      expect(
        sanitizeProductAnalyticsProperties({
          action: "",
          outcome: null,
          provider: undefined,
        }),
      ).toEqual({
        outcome: null,
      });
    });
  });

  it("accepts only known event names", () => {
    expect(sanitizeProductAnalyticsEvent("thread.started", { provider: "claude" })).toEqual({
      event: "thread.started",
      properties: { provider: "claude" },
    });
    expect(
      sanitizeProductAnalyticsEvent(
        "query.captured" as Parameters<typeof sanitizeProductAnalyticsEvent>[0],
        {},
      ),
    ).toBeNull();
    expect(
      sanitizeProductAnalyticsEvent(
        "ui.sidebar_toggled" as Parameters<typeof sanitizeProductAnalyticsEvent>[0],
        {},
      ),
    ).toBeNull();
    expect(
      sanitizeProductAnalyticsEvent("thread.input_submitted", {
        model: "gpt-5.6",
        prompt: "private prompt",
        prompt_length_bucket: "51_200",
        provider: "codex",
      }),
    ).toEqual({
      event: "thread.input_submitted",
      properties: {
        model: "gpt-5.6",
        prompt_length_bucket: "51_200",
        provider: "codex",
      },
    });
  });

  it("drops raw library counts and durations and keeps privacy directives", () => {
    expect(
      sanitizeProductAnalyticsProperties({
        $geoip_disable: true,
        $ip: null,
        duration_bucket: "1m_5m",
        duration_ms: 123_456,
        project_count: 42,
        project_count_bucket: "gt_10",
        thread_count: 7,
        thread_count_bucket: "4_10",
      }),
    ).toEqual({
      $geoip_disable: true,
      $ip: null,
      duration_bucket: "1m_5m",
      project_count_bucket: "gt_10",
      thread_count_bucket: "4_10",
    });
  });

  describe("bucketDurationMs", () => {
    it("500", () => {
      expect(bucketDurationMs(500)).toBe("lt_10s");
    });

    it("70_000", () => {
      expect(bucketDurationMs(70_000)).toBe("1m_5m");
    });

    it("3_700_000", () => {
      expect(bucketDurationMs(3_700_000)).toBe("gte_1h");
    });
  });

  describe("bucketCount", () => {
    it("0", () => {
      expect(bucketCount(0)).toBe("0");
    });

    it("3", () => {
      expect(bucketCount(3)).toBe("2_3");
    });

    it("20", () => {
      expect(bucketCount(20)).toBe("gt_10");
    });
  });

  describe("bucketPromptLength", () => {
    it("0", () => {
      expect(bucketPromptLength(0)).toBe("0");
    });

    it("50", () => {
      expect(bucketPromptLength(50)).toBe("1_50");
    });

    it("201", () => {
      expect(bucketPromptLength(201)).toBe("201_1000");
    });

    it("4_001", () => {
      expect(bucketPromptLength(4_001)).toBe("gt_4000");
    });
  });

  describe("classifyModelFamily", () => {
    it("undefined", () => {
      expect(classifyModelFamily(undefined)).toBe("default");
    });

    it("claude-sonnet-5", () => {
      expect(classifyModelFamily("claude-sonnet-5")).toBe("claude");
    });

    it("gpt-5.6-sol", () => {
      expect(classifyModelFamily("gpt-5.6-sol")).toBe("openai");
    });

    it("foo1", () => {
      expect(classifyModelFamily("foo1")).toBe("other");
    });

    it("composer-2.5-fast", () => {
      expect(classifyModelFamily("composer-2.5-fast")).toBe("composer");
    });

    it("private-model", () => {
      expect(classifyModelFamily("private-model")).toBe("other");
    });
  });

  describe("classifyAnalyticsModel", () => {
    it("GPT-5.6-Sol", () => {
      expect(classifyAnalyticsModel("GPT-5.6-Sol")).toBe("gpt-5.6-sol");
    });

    it("composer-2.5-fast", () => {
      expect(classifyAnalyticsModel("composer-2.5-fast")).toBe("composer-2.5-fast");
    });

    it("openai/gpt-5.6-sol", () => {
      expect(classifyAnalyticsModel("openai/gpt-5.6-sol")).toBe("openai/gpt-5.6-sol");
    });

    it("o3-mini", () => {
      expect(classifyAnalyticsModel("o3-mini")).toBe("o3-mini");
    });

    it("qwen3.8-max-preview", () => {
      expect(classifyAnalyticsModel("qwen3.8-max-preview")).toBe("qwen3.8-max-preview");
    });

    it("deepseek-v4-pro", () => {
      expect(classifyAnalyticsModel("deepseek-v4-pro")).toBe("deepseek-v4-pro");
    });

    it("kimi-k2.5", () => {
      expect(classifyAnalyticsModel("kimi-k2.5")).toBe("kimi-k2.5");
    });

    it("acme-gpt-5-finance-prod", () => {
      expect(classifyAnalyticsModel("acme-gpt-5-finance-prod")).toBe("other");
    });

    it("gpt-5-finance-prod", () => {
      expect(classifyAnalyticsModel("gpt-5-finance-prod")).toBe("other");
    });

    it("claude-acme-private-finetune", () => {
      expect(classifyAnalyticsModel("claude-acme-private-finetune")).toBe("other");
    });

    it("local-model", () => {
      expect(classifyAnalyticsModel("local-model")).toBe("other");
    });
  });

  describe("normalizeAnalyticsProvider", () => {
    it("claude:private-profile", () => {
      expect(normalizeAnalyticsProvider("claude:private-profile")).toBe("claude");
    });

    it("fx", () => {
      expect(normalizeAnalyticsProvider("fx")).toBe("fx");
    });

    it("fx:work", () => {
      expect(normalizeAnalyticsProvider("fx:work")).toBe("fx");
    });

    it("customer-agent", () => {
      expect(normalizeAnalyticsProvider("customer-agent")).toBe("other");
    });
  });

  describe("normalizeComposerEffort", () => {
    it("xHigh", () => {
      expect(normalizeComposerEffort("xHigh")).toBe("xhigh");
    });

    it("Auto", () => {
      expect(normalizeComposerEffort("Auto")).toBe("auto");
    });

    it("provider-internal-level", () => {
      expect(normalizeComposerEffort("provider-internal-level")).toBe("other");
    });
  });

  describe("normalizeComposerFastMode", () => {
    it("true", () => {
      expect(normalizeComposerFastMode(true)).toBe("on");
    });
  });

  describe("normalizeComposerWorkMode", () => {
    it("autopilot", () => {
      expect(normalizeComposerWorkMode("autopilot")).toBe("work");
    });
  });

  describe("normalizeComposerPermission", () => {
    it("Auto-review", () => {
      expect(normalizeComposerPermission("Auto-review")).toBe("auto_review");
    });

    it("Full access", () => {
      expect(normalizeComposerPermission("Full access")).toBe("full_access");
    });

    it("Auto Approve", () => {
      expect(normalizeComposerPermission("Auto Approve")).toBe("auto_approve");
    });

    it("Trusted", () => {
      expect(normalizeComposerPermission("Trusted")).toBe("full_access");
    });
  });
});
