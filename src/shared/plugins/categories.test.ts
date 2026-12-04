import { describe, expect, it } from "vitest";
import {
  canonicalPluginCategory,
  PLUGIN_CATEGORY_OTHER,
  PLUGIN_CATEGORY_ORDER,
  pluginCategorySortOrder,
} from "./categories";

describe("plugin category normalization", () => {
  describe("canonicalPluginCategory", () => {
    it.each([
      ["development", "developer-tools"],
      ["Developer Tools", "developer-tools"],
      ["developer-tools", "developer-tools"],
      ["DevTools", "developer-tools"],
      ["Productivity", "productivity"],
      ["automation", "automation"],
      ["Communication", "communication"],
      ["database", "data-analytics"],
      ["Data & Analytics", "data-analytics"],
      ["monitoring", "monitoring"],
      ["Security", "security"],
      ["design", "design"],
      ["Creativity", "design"],
      ["deployment", "deployment"],
      ["Education & Research", "learning-research"],
      ["math", "learning-research"],
      ["finance", "finance"],
      ["Testing", "testing"],
      ["location", "location"],
      ["Migration", "migration"],
      ["Business & Operations", "business-operations"],
    ])("maps %s to %s", (raw, expected) => {
      expect(canonicalPluginCategory(raw)).toBe(expected);
    });
  });

  it("leaves an undefined value for the caller to decide", () => {
    expect(canonicalPluginCategory(undefined)).toBeUndefined();
  });

  it("leaves a whitespace-only value for the caller to decide", () => {
    expect(canonicalPluginCategory("   ")).toBeUndefined();
  });

  it("leaves the unknown customer success value for the caller to decide", () => {
    expect(canonicalPluginCategory("customer success")).toBeUndefined();
  });

  it("leaves the Other value for the caller to decide", () => {
    expect(canonicalPluginCategory("Other")).toBeUndefined();
  });

  it("keeps every canonical id ordered and puts other last", () => {
    const ranks = PLUGIN_CATEGORY_ORDER.map(pluginCategorySortOrder);

    expect(PLUGIN_CATEGORY_ORDER.length).toBeGreaterThan(0);
    expect(new Set(PLUGIN_CATEGORY_ORDER).size).toBe(PLUGIN_CATEGORY_ORDER.length);
    expect(ranks).toEqual(PLUGIN_CATEGORY_ORDER.map((_, index) => index));
    expect(Math.max(...ranks)).toBeLessThan(100);
    expect(pluginCategorySortOrder(PLUGIN_CATEGORY_OTHER)).toBeGreaterThan(100);
  });
});
