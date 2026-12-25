import { describe, expect, it } from "vitest";
import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { usageDisplayLabel } from "./usageDisplayLabel";

describe("usageDisplayLabel", () => {
  it("identifies a direct DeepSeek balance without relabeling other Qwen plans", () => {
    const snapshot: UsageSnapshot = {
      providerId: "qwen",
      status: "ok",
      windows: [],
      plan: "DeepSeek",
      fetchedAt: 0,
    };
    expect(usageDisplayLabel("qwen", "Alibaba Token Plan", snapshot)).toBe("DeepSeek");
    expect(usageDisplayLabel("qwen", "Alibaba Token Plan", { ...snapshot, plan: "Alibaba" })).toBe(
      "Alibaba Token Plan",
    );
  });
});
