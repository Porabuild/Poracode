import type { ExecdStatusRuleSpec } from "@/shared/contracts/execd";
import { detectTerminalStatusFromHints } from "../base";

export function detectDevinTerminalStatus(text: string) {
  return detectTerminalStatusFromHints(
    text,
    [
      {
        re: /\[y\/n\]|\(y\/N\)|Allow\s+.*\?|Approve\?/i,
        status: "needs_approval",
        attention: "needs_approval",
      },
      {
        re: /esc (?:again |twice )?to (?:interrupt|cancel)|(?:thinking|working)\.{3}/i,
        status: "working",
        attention: "working",
      },
    ],
    [
      {
        re: /\?\s+for shortcuts|\/\s+for commands|Ask Devin to build features, fix bugs, or work on your code|Alt\+Enter for multiline prompts|Use \/help to see all available slash commands/i,
        status: "idle",
        attention: "none",
      },
    ],
  );
}

/**
 * Declarative mirror of `detectDevinTerminalStatus` for executor-backed
 * terminals. Interactive prompts and the working spinner outrank the idle
 * hint footer, which stays uncorroborated like the Node fallback.
 */
export const DEVIN_TERMINAL_STATUS_RULES: readonly ExecdStatusRuleSpec[] = [
  {
    id: "devin-needs-approval",
    status: "needs_approval",
    attention: "needs_approval",
    priority: 40,
    condition: "always",
    kind: "regex",
    pattern: "(?i)\\[y/n\\]|\\(y/N\\)|Allow\\s+.*\\?|Approve\\?",
    hints: { corroborated: true },
  },
  {
    id: "devin-working",
    status: "working",
    attention: "working",
    priority: 30,
    condition: "always",
    kind: "regex",
    pattern: "(?i)esc (?:again |twice )?to (?:interrupt|cancel)|(?:thinking|working)\\.{3}",
    hints: { corroborated: true },
  },
  {
    id: "devin-idle-hints",
    status: "idle",
    attention: "none",
    priority: 10,
    condition: "always",
    kind: "regex",
    pattern:
      "(?i)\\?\\s+for shortcuts|/\\s+for commands|Ask Devin to build features, fix bugs, or work on your code|Alt\\+Enter for multiline prompts|Use /help to see all available slash commands",
  },
];
