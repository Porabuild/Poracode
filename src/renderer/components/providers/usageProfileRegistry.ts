import { devinUsageProfileSupport } from "./devin/usageProfileSupport";
import { claudeUsageProfileSupport } from "./claude/usageProfileSupport";
import { cursorUsageProfileSupport } from "./cursor/usageProfileSupport";
import { grokUsageProfileSupport } from "./grok/usageProfileSupport";
import type { UsageAccountPresentation, UsageProfileSupport } from "./usageProfileTypes";

/** Pure registrations keep usage discovery independent of provider UI bootstrap. */
export const USAGE_PROFILE_SUPPORT: readonly UsageProfileSupport[] = [
  claudeUsageProfileSupport,
  cursorUsageProfileSupport,
  devinUsageProfileSupport,
  grokUsageProfileSupport,
];

export function usageProfileSupportForDriver(driver: string): UsageProfileSupport | undefined {
  return USAGE_PROFILE_SUPPORT.find((support) => support.driver === driver);
}

export function describeUsageAccount(providerId: string): UsageAccountPresentation | undefined {
  for (const support of USAGE_PROFILE_SUPPORT) {
    const account = support.describeAccount?.(providerId);
    if (account) return account;
  }
  return undefined;
}
