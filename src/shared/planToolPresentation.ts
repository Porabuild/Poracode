import type { ToolCallPayload } from "./contracts";
import { isPlanToolPayload } from "./toolCallClassification";
import { presentToolArguments, type ToolTextPart } from "./toolResultPresentation";

export interface PlanToolBody {
  markdown: string;
  extraArgs?: ToolTextPart;
}

const PLAN_FIRST_NAMES = new Set(["plan_handoff", "ExitPlanMode", "exit_plan_mode"]);

function candidatePlanFields(name: string): readonly ["plan" | "reason", "plan" | "reason"] {
  return PLAN_FIRST_NAMES.has(name.trim()) ? ["plan", "reason"] : ["reason", "plan"];
}

/**
 * Extract the primary markdown document (`args.plan` or `args.reason`, or a raw
 * string `args`) from canonical plan-mode / plan-handoff / plan-review tool
 * calls, preserving any non-empty secondary argument keys for code inspection.
 */
export function extractPlanToolBody(
  payload: ToolCallPayload | undefined,
): PlanToolBody | undefined {
  if (!payload || !isPlanToolPayload(payload)) return undefined;
  const args = payload.args;
  if (typeof args === "string") {
    return args.trim().length > 0 ? { markdown: args } : undefined;
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;

  const record = args as Record<string, unknown>;
  let matchedKey: "plan" | "reason" | undefined;
  let markdown: string | undefined;
  for (const key of candidatePlanFields(payload.name)) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      matchedKey = key;
      markdown = value;
      break;
    }
  }
  if (!matchedKey || markdown === undefined) return undefined;

  const restEntries = Object.entries(record).filter(
    ([key, value]) => key !== matchedKey && value !== undefined,
  );
  if (restEntries.length === 0) return { markdown };

  const extraArgs = presentToolArguments({ args: Object.fromEntries(restEntries) });
  return {
    markdown,
    ...(extraArgs.text.length > 0 ? { extraArgs } : {}),
  };
}
