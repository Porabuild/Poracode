// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { AgentStatus, Thread } from "@/shared/contracts";
import { formatTokenCount } from "./formatTokenCount";
import { hasReportedContextUsage, resolveThreadContextUsageSummary } from "./threadContextUsage";

const baseThread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  title: "Thread",
  agentKind: "claude",
  config: { model: "claude-opus-4-7", contextSize: "200k" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  presentationMode: "gui",
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const baseAgent: AgentStatus = {
  kind: "claude",
  label: "Claude Code",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [{ id: "claude-opus-4-7", label: "Opus 4.7" }],
    efforts: [],
    modelEfforts: {},
    contextSizes: [
      { id: "200k", label: "200K" },
      { id: "1m", label: "1M" },
    ],
    defaultContextSize: "200k",
    modes: ["agent"],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "gui",
    settingDefs: [],
  },
};

describe("threadContextUsage", () => {
  describe("formatTokenCount", () => {
    // formats compact token counts.
    it("595 tokens", () => {
      expect(formatTokenCount(595)).toBe("595");
    });

    it("8400 tokens", () => {
      expect(formatTokenCount(8_400)).toBe("8.4K");
    });

    it("200K tokens", () => {
      expect(formatTokenCount(200_000)).toBe("200K");
    });

    it("1M tokens", () => {
      expect(formatTokenCount(1_000_000)).toBe("1M");
    });

    it("1.5M tokens", () => {
      expect(formatTokenCount(1_500_000)).toBe("1.5M");
    });

    it("24.767M tokens", () => {
      expect(formatTokenCount(24_767_000)).toBe("24.8M");
    });

    it("150M tokens", () => {
      expect(formatTokenCount(150_000_000)).toBe("150M");
    });
  });

  it("combines provider usage with configured context limit", () => {
    const summary = resolveThreadContextUsageSummary({
      thread: baseThread,
      agentStatus: baseAgent,
      reportedUsage: {
        usedTokens: 71_000,
        breakdown: [{ id: "input", label: "Input", tokens: 71_000 }],
      },
    });

    expect(summary.maxTokens).toBe(200_000);
    expect(summary.percent).toBe(36);
    expect(summary.detail).toBe("71K / 200K tokens");
    expect(summary.remainingLabel).toBe("129K");
    expect(summary.breakdown).toEqual([{ id: "input", label: "Input", tokens: 71_000 }]);
  });

  it("uses the session-pinned runtime's context catalog", () => {
    const sdkCapabilities = {
      ...baseAgent.capabilities,
      models: [{ id: "sdk-model", label: "Pinned SDK model" }],
      contextSizes: [{ id: "272k", label: "272K" }],
      modelContextSizes: { "sdk-model": ["272k"] },
      defaultContextSize: "272k",
    };
    const summary = resolveThreadContextUsageSummary({
      thread: {
        ...baseThread,
        agentKind: "cursor",
        config: { model: "sdk-model" },
        sessionRef: {
          providerSessionId: "sdk:session-1",
          discoveredAt: "2026-01-01T00:00:00.000Z",
        },
      },
      agentStatus: {
        ...baseAgent,
        kind: "cursor",
        runtimeVariants: {
          sdk: {
            presentationMode: "gui",
            installed: true,
            authState: "authenticated",
            authUsesProviderLogin: false,
            capabilities: sdkCapabilities,
          },
        },
        sessionRuntimeRouting: { prefixes: { "sdk:": "sdk" } },
      },
      reportedUsage: { usedTokens: 68_000 },
    });

    expect(summary.maxTokens).toBe(272_000);
    expect(summary.percent).toBe(25);
  });

  it("keeps provider-reported max authoritative over the selected context intent", () => {
    const summary = resolveThreadContextUsageSummary({
      thread: { ...baseThread, config: { model: "claude-opus-4-7", contextSize: "1m" } },
      agentStatus: baseAgent,
      reportedUsage: { usedTokens: 71_000, maxTokens: 200_000 },
    });

    expect(summary.maxTokens).toBe(200_000);
    expect(summary.detail).toBe("71K / 200K tokens");
    expect(summary.remainingLabel).toBe("129K");
  });

  describe("hasReportedContextUsage", () => {
    describe("treats zero-token provider context usage as reportable", () => {
      it("undefined", () => {
        expect(hasReportedContextUsage(undefined)).toBe(false);
      });

      it("empty object", () => {
        expect(hasReportedContextUsage({})).toBe(false);
      });

      it("maxTokens 200000", () => {
        expect(hasReportedContextUsage({ maxTokens: 200_000 })).toBe(false);
      });

      it("usedTokens 0, maxTokens 200000", () => {
        expect(hasReportedContextUsage({ usedTokens: 0, maxTokens: 200_000 })).toBe(true);
      });

      it("usedTokens 1, maxTokens 200000", () => {
        expect(hasReportedContextUsage({ usedTokens: 1, maxTokens: 200_000 })).toBe(true);
      });
    });
  });

  it("infers Cursor-style context suffixes from model ids", () => {
    const summary = resolveThreadContextUsageSummary({
      thread: {
        ...baseThread,
        agentKind: "cursor",
        config: { model: "gpt-5.5[context=272k,reasoning=medium,fast=false]" },
      },
      agentStatus: undefined,
      reportedUsage: undefined,
    });

    expect(summary.maxTokens).toBe(272_000);
    expect(summary.headline).toBe("272K context");
  });
});
