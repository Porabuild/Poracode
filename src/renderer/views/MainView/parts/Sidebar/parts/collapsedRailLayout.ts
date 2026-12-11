import {
  RAIL_CIRCLE_SIZE,
  RAIL_COLUMN_GAP,
  RAIL_COLUMN_MAX,
} from "@/renderer/components/providers/usageRailFit";

export interface CollapsedRailLayoutInput {
  /**
   * Measured height of the flexible middle zone (between the pinned top
   * actions and pinned bottom footer), or `null` before first measurement.
   */
  middleHeight: number | null;
  activeThreadCount: number;
  usageProviderCount: number;
  hasUsageEnvPicker: boolean;
  hasUpdate: boolean;
  middleItemsCount: number;
}

export interface CollapsedRailBudget {
  threadSlots: number;
  usageCircleLimit: number;
  showUsageEnvPicker: boolean;
  showUpdate: boolean;
  visibleMiddleCount: number;
  needsMoreMenu: boolean;
  needsMiddleScroll: boolean;
}

const THREAD_BUTTON_SIZE = 32;
const THREAD_GAP = 2;
const THREAD_PITCH = THREAD_BUTTON_SIZE + THREAD_GAP; // 34px
const THREAD_BOTTOM_GAP = 8;

const USAGE_TOP_CHROME = 9; // border-t + pt-2
const USAGE_ENV_PICKER_HEIGHT = 32; // 28px button + 4px gap
const USAGE_DIVIDER_WITH_ACTIONS = 13; // pb-2 (8) + border-b (1) + mb-1 (4)
const USAGE_DIVIDER_ONLY = 8; // pb-2 (8)

const ACTION_SIZE = 32;
const ACTION_GAP = 4;
const ACTION_PITCH = ACTION_SIZE + ACTION_GAP; // 36px
const ACTIONS_TOP_CHROME_NO_USAGE = 9; // border-t + pt-2
const ACTIONS_BOTTOM_PAD = 8; // pb-2

const MIN_GUARANTEED_THREAD_SLOTS = 3;

function threadsHeight(slots: number): number {
  if (slots <= 0) return 0;
  return slots * THREAD_PITCH - THREAD_GAP;
}

function usageHeight(
  circles: number,
  totalProviders: number,
  showEnvPicker: boolean,
  hasActionsBelow: boolean,
): number {
  if (!showEnvPicker && totalProviders === 0) return 0;
  const divider = hasActionsBelow ? USAGE_DIVIDER_WITH_ACTIONS : USAGE_DIVIDER_ONLY;
  const env = showEnvPicker ? USAGE_ENV_PICKER_HEIGHT : 0;
  if (totalProviders === 0) {
    return USAGE_TOP_CHROME + env + RAIL_CIRCLE_SIZE + divider;
  }
  const shown = Math.min(circles, totalProviders);
  const items = shown + (shown < totalProviders ? 1 : 0);
  const strip = items * RAIL_CIRCLE_SIZE + Math.max(0, items - 1) * RAIL_COLUMN_GAP;
  return USAGE_TOP_CHROME + env + strip + divider;
}

function actionsHeight(buttonCount: number, hasUsageAbove: boolean): number {
  if (buttonCount <= 0) return 0;
  const top = hasUsageAbove ? 0 : ACTIONS_TOP_CHROME_NO_USAGE;
  return (
    top + buttonCount * ACTION_SIZE + Math.max(0, buttonCount - 1) * ACTION_GAP + ACTIONS_BOTTOM_PAD
  );
}

function maxActionsFitting(space: number, hasUsageAbove: boolean): number {
  const top = hasUsageAbove ? 0 : ACTIONS_TOP_CHROME_NO_USAGE;
  const usable = space - top - ACTIONS_BOTTOM_PAD;
  if (usable < ACTION_SIZE) return 0;
  return Math.floor((usable + ACTION_GAP) / ACTION_PITCH);
}

function expandThreadSlots(
  middleHeight: number,
  currentSlots: number,
  activeThreadCount: number,
  usedBottomH: number,
): number {
  if (currentSlots <= 0 || currentSlots >= activeThreadCount) return currentSlots;
  const avail = middleHeight - usedBottomH - (usedBottomH > 0 ? THREAD_BOTTOM_GAP : 0);
  const maxSlots = Math.floor((avail + THREAD_GAP) / THREAD_PITCH);
  return Math.min(activeThreadCount, Math.max(currentSlots, maxSlots));
}

/**
 * Computes how vertical space inside the collapsed icon rail's flexible middle
 * region is distributed across active threads, usage rings, update/changelog
 * status, and configurable shortcuts, keeping core footer buttons pinned.
 */
export function computeCollapsedRailBudget(input: CollapsedRailLayoutInput): CollapsedRailBudget {
  const {
    middleHeight,
    activeThreadCount,
    usageProviderCount,
    hasUsageEnvPicker,
    hasUpdate,
    middleItemsCount,
  } = input;

  if (middleHeight === null) {
    return {
      threadSlots: Number.POSITIVE_INFINITY,
      usageCircleLimit: RAIL_COLUMN_MAX,
      showUsageEnvPicker: hasUsageEnvPicker,
      showUpdate: hasUpdate,
      visibleMiddleCount: middleItemsCount,
      needsMoreMenu: false,
      needsMiddleScroll: false,
    };
  }

  const hasUsage = hasUsageEnvPicker || usageProviderCount > 0;
  const hasAnyActions = hasUpdate || middleItemsCount > 0;

  // 1. Check whether everything fits cleanly at full capacity.
  const idealUsageH = usageHeight(
    RAIL_COLUMN_MAX,
    usageProviderCount,
    hasUsageEnvPicker,
    hasAnyActions,
  );
  const idealActionsH = actionsHeight((hasUpdate ? 1 : 0) + middleItemsCount, hasUsage);
  const idealBottomH = idealUsageH + idealActionsH;
  const idealThreadsH =
    activeThreadCount > 0
      ? threadsHeight(activeThreadCount) + (idealBottomH > 0 ? THREAD_BOTTOM_GAP : 0)
      : 0;

  if (idealThreadsH + idealBottomH <= middleHeight) {
    return {
      threadSlots: activeThreadCount,
      usageCircleLimit: RAIL_COLUMN_MAX,
      showUsageEnvPicker: hasUsageEnvPicker,
      showUpdate: hasUpdate,
      visibleMiddleCount: middleItemsCount,
      needsMoreMenu: false,
      needsMiddleScroll: false,
    };
  }

  // 2. Reserve a minimum bottom footprint so threads cannot starve core overflow triggers.
  const minUsageH = hasUsage ? usageHeight(0, usageProviderCount, false, hasAnyActions) : 0;
  const minActionButtons = (hasUpdate ? 1 : 0) + (middleItemsCount > 0 ? 1 : 0);
  const minActionsH = actionsHeight(minActionButtons, hasUsage);
  const minBottomH = minUsageH + minActionsH;

  let threadSlots = 0;
  if (activeThreadCount > 0) {
    const availForThreads = middleHeight - minBottomH - (minBottomH > 0 ? THREAD_BOTTOM_GAP : 0);
    const maxByMinBottom = Math.max(1, Math.floor((availForThreads + THREAD_GAP) / THREAD_PITCH));
    const guaranteed = Math.min(activeThreadCount, MIN_GUARANTEED_THREAD_SLOTS);
    threadSlots = Math.min(guaranteed, maxByMinBottom);
  }

  const threadBlockH =
    threadSlots > 0
      ? threadsHeight(threadSlots) + (hasUsage || hasAnyActions ? THREAD_BOTTOM_GAP : 0)
      : 0;
  const remForBottom = middleHeight - threadBlockH;

  // 3. First try keeping all middle items visible by stepping usage circles down (4 -> 0).
  const maxCircles = usageProviderCount > 0 ? Math.min(RAIL_COLUMN_MAX, usageProviderCount) : 0;
  const fullActionCount = (hasUpdate ? 1 : 0) + middleItemsCount;
  for (let circles = maxCircles; circles >= 0; circles--) {
    const uH = usageHeight(circles, usageProviderCount, hasUsageEnvPicker, hasAnyActions);
    const aH = actionsHeight(fullActionCount, hasUsage);
    if (uH + aH <= remForBottom) {
      const expandedThreads = expandThreadSlots(
        middleHeight,
        threadSlots,
        activeThreadCount,
        uH + aH,
      );
      return {
        threadSlots: expandedThreads,
        usageCircleLimit: circles,
        showUsageEnvPicker: hasUsageEnvPicker,
        showUpdate: hasUpdate,
        visibleMiddleCount: middleItemsCount,
        needsMoreMenu: false,
        needsMiddleScroll: false,
      };
    }
  }

  // 4. Shrink usage to minimal tiers and fold overflowing middle items into More (...).
  let chosenCircles = 0;
  let chosenEnvPicker = hasUsageEnvPicker;
  let chosenUsageH = 0;

  if (hasUsage) {
    const oneCircleWithEnvH =
      usageProviderCount > 0
        ? usageHeight(1, usageProviderCount, hasUsageEnvPicker, hasAnyActions)
        : Number.POSITIVE_INFINITY;
    const minActionsWithOneVisible = actionsHeight(
      minActionButtons + (middleItemsCount > 0 ? 1 : 0),
      true,
    );
    const zeroCirclesWithEnvH = usageHeight(
      0,
      usageProviderCount,
      hasUsageEnvPicker,
      hasAnyActions,
    );
    const neededMinActions = actionsHeight(minActionButtons, true);

    if (oneCircleWithEnvH + minActionsWithOneVisible <= remForBottom) {
      chosenCircles = 1;
      chosenEnvPicker = hasUsageEnvPicker;
      chosenUsageH = oneCircleWithEnvH;
    } else if (zeroCirclesWithEnvH + neededMinActions <= remForBottom || !hasUsageEnvPicker) {
      chosenCircles = 0;
      chosenEnvPicker = hasUsageEnvPicker;
      chosenUsageH = zeroCirclesWithEnvH;
    } else {
      chosenCircles = 0;
      chosenEnvPicker = false;
      chosenUsageH = usageHeight(0, usageProviderCount, false, hasAnyActions);
    }
  }

  const actionSpace = remForBottom - chosenUsageH;
  const maxBtns = maxActionsFitting(actionSpace, chosenUsageH > 0);
  const showUpdate = hasUpdate && maxBtns >= 1;
  const slotsAfterUpdate = Math.max(0, maxBtns - (showUpdate ? 1 : 0));

  let visibleMiddleCount = 0;
  let needsMoreMenu = false;
  let needsMiddleScroll = false;

  if (middleItemsCount > 0) {
    if (slotsAfterUpdate >= middleItemsCount) {
      visibleMiddleCount = middleItemsCount;
    } else if (slotsAfterUpdate >= 1) {
      visibleMiddleCount = slotsAfterUpdate - 1;
      needsMoreMenu = true;
    } else {
      visibleMiddleCount = 0;
      needsMoreMenu = true;
      needsMiddleScroll = true;
    }
  } else if (hasUpdate && !showUpdate) {
    needsMiddleScroll = true;
  }

  if (chosenUsageH > remForBottom) {
    needsMiddleScroll = true;
  }

  const actualActionButtons = (showUpdate ? 1 : 0) + visibleMiddleCount + (needsMoreMenu ? 1 : 0);
  const usedBottom = chosenUsageH + actionsHeight(actualActionButtons, chosenUsageH > 0);
  const expandedThreads = needsMiddleScroll
    ? threadSlots
    : expandThreadSlots(middleHeight, threadSlots, activeThreadCount, usedBottom);

  return {
    threadSlots: expandedThreads,
    usageCircleLimit: chosenCircles,
    showUsageEnvPicker: chosenEnvPicker,
    showUpdate,
    visibleMiddleCount,
    needsMoreMenu,
    needsMiddleScroll,
  };
}
