// @vitest-environment node

import { describe, expect, it } from "vitest";
import { computeCollapsedRailBudget } from "./collapsedRailLayout";

describe("computeCollapsedRailBudget", () => {
  it("returns unclipped defaults before the middle region is measured", () => {
    expect(
      computeCollapsedRailBudget({
        middleHeight: null,
        activeThreadCount: 5,
        usageProviderCount: 11,
        hasUsageEnvPicker: true,
        hasUpdate: true,
        middleItemsCount: 4,
      }),
    ).toEqual({
      threadSlots: Number.POSITIVE_INFINITY,
      usageCircleLimit: 4,
      showUsageEnvPicker: true,
      showUpdate: true,
      visibleMiddleCount: 4,
      needsMoreMenu: false,
      needsMiddleScroll: false,
    });
  });

  it("reclaims unused thread space so all rings and shortcuts fit on short windows", () => {
    // 1 active thread (32px) + 8px gap + 4 rings & +7 & env (218px) + 4 actions (148px) = 406px
    const budget = computeCollapsedRailBudget({
      middleHeight: 430,
      activeThreadCount: 1,
      usageProviderCount: 11,
      hasUsageEnvPicker: true,
      hasUpdate: false,
      middleItemsCount: 4,
    });

    expect(budget).toEqual({
      threadSlots: 1,
      usageCircleLimit: 4,
      showUsageEnvPicker: true,
      showUpdate: false,
      visibleMiddleCount: 4,
      needsMoreMenu: false,
      needsMiddleScroll: false,
    });
  });

  it("steps down usage circles before folding shortcuts into the More menu", () => {
    // 1 thread (40px) leaves 275px: 2 circles (150px) + 4 shortcuts (148px) = 298px > 275px,
    // while 1 circle (116px) + 4 shortcuts (148px) = 264px <= 275px.
    const budget = computeCollapsedRailBudget({
      middleHeight: 315,
      activeThreadCount: 1,
      usageProviderCount: 11,
      hasUsageEnvPicker: true,
      hasUpdate: false,
      middleItemsCount: 4,
    });

    expect(budget).toEqual({
      threadSlots: 1,
      usageCircleLimit: 1,
      showUsageEnvPicker: true,
      showUpdate: false,
      visibleMiddleCount: 4,
      needsMoreMenu: false,
      needsMiddleScroll: false,
    });
  });

  it("folds trailing shortcuts into More and drops env picker on ultra-tight viewports", () => {
    // Tight: enough for 1 thread (40px) + 0 circles with env (82px) + 1 shortcut + More (76px) = 198px
    const mediumTight = computeCollapsedRailBudget({
      middleHeight: 205,
      activeThreadCount: 1,
      usageProviderCount: 11,
      hasUsageEnvPicker: true,
      hasUpdate: false,
      middleItemsCount: 4,
    });
    expect(mediumTight).toEqual({
      threadSlots: 1,
      usageCircleLimit: 0,
      showUsageEnvPicker: true,
      showUpdate: false,
      visibleMiddleCount: 1,
      needsMoreMenu: true,
      needsMiddleScroll: false,
    });

    // Ultra-tight: drops env picker so +11 chip (50px) + More (40px) + 1 thread (40px) = 130px fits
    const ultraTight = computeCollapsedRailBudget({
      middleHeight: 140,
      activeThreadCount: 1,
      usageProviderCount: 11,
      hasUsageEnvPicker: true,
      hasUpdate: false,
      middleItemsCount: 4,
    });
    expect(ultraTight).toEqual({
      threadSlots: 1,
      usageCircleLimit: 0,
      showUsageEnvPicker: false,
      showUpdate: false,
      visibleMiddleCount: 0,
      needsMoreMenu: true,
      needsMiddleScroll: false,
    });
  });

  it("balances active threads with bottom controls and gives all space when bottom is empty", () => {
    const busy = computeCollapsedRailBudget({
      middleHeight: 375,
      activeThreadCount: 7,
      usageProviderCount: 11,
      hasUsageEnvPicker: true,
      hasUpdate: false,
      middleItemsCount: 4,
    });
    expect(busy.threadSlots).toBeGreaterThanOrEqual(3);
    expect(busy.threadSlots).toBeLessThan(7);
    expect(busy.needsMiddleScroll).toBe(false);

    const threadsOnly = computeCollapsedRailBudget({
      middleHeight: 375,
      activeThreadCount: 7,
      usageProviderCount: 0,
      hasUsageEnvPicker: false,
      hasUpdate: false,
      middleItemsCount: 0,
    });
    expect(threadsOnly.threadSlots).toBe(7);
  });

  it("falls back to scrolling only when the middle zone cannot hold the minimal overflow controls", () => {
    const tiny = computeCollapsedRailBudget({
      middleHeight: 40,
      activeThreadCount: 3,
      usageProviderCount: 5,
      hasUsageEnvPicker: true,
      hasUpdate: true,
      middleItemsCount: 3,
    });
    expect(tiny.needsMiddleScroll).toBe(true);
    expect(tiny.needsMoreMenu).toBe(true);
    expect(tiny.threadSlots).toBeGreaterThanOrEqual(1);
  });
});
