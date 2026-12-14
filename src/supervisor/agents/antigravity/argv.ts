import type { ThreadConfig } from "@/shared/contracts";
import {
  ANTIGRAVITY_KNOWN_MODEL_VARIANTS,
  splitModelEffort,
  type AntigravityOrchestratorPlanner,
} from "./models";

/** Looks up the planner behind an Orchestrator model id, if it is one. */
export type AntigravityOrchestratorPlannerResolver = (
  modelId: string,
) => AntigravityOrchestratorPlanner | undefined;

function slugifyModelPart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-|-$/g, "");
}

function isAgyModelSlug(value: string): boolean {
  return value === value.toLowerCase() && /^[a-z0-9._]+(?:-[a-z0-9._]+)*$/.test(value);
}

function resolvedModelSelection(model: string | undefined, effort?: string, defaultModel?: string) {
  const trimmedModel = model?.trim();
  const normalizedModel =
    !trimmedModel || trimmedModel === "auto" ? defaultModel?.trim() : trimmedModel;
  const trimmedEffort = effort?.trim() || undefined;
  if (!normalizedModel) {
    return { baseModel: undefined, selectedEffort: trimmedEffort };
  }
  const persisted = splitModelEffort(normalizedModel);
  const baseModel = persisted?.model ?? normalizedModel;
  const selectedEffort = trimmedEffort ?? persisted?.effort;
  return { baseModel, selectedEffort };
}

export function resolveAntigravityModel(
  model: string | undefined,
  effort?: string,
  defaultModel?: string,
): string | undefined {
  const { baseModel, selectedEffort } = resolvedModelSelection(model, effort, defaultModel);
  if (!baseModel) return undefined;
  if (isAgyModelSlug(baseModel)) {
    return selectedEffort ? `${baseModel}-${slugifyModelPart(selectedEffort)}` : baseModel;
  }
  const variant = ANTIGRAVITY_KNOWN_MODEL_VARIANTS.find(
    (item) => item.model === baseModel && (selectedEffort ? item.effort === selectedEffort : true),
  );
  if (variant) return variant.cliModel;
  if (selectedEffort && ANTIGRAVITY_KNOWN_MODEL_VARIANTS.some((item) => item.model === baseModel)) {
    return `${slugifyModelPart(baseModel)}-${slugifyModelPart(selectedEffort)}`;
  }
  return selectedEffort ? `${baseModel} (${selectedEffort})` : baseModel;
}

function buildSeparateModelEffortArgs(
  model: string | undefined,
  effort?: string,
  defaultModel?: string,
): string[] {
  const selection = resolvedModelSelection(model, effort, defaultModel);
  if (!selection.baseModel) {
    const effortSlug =
      selection.selectedEffort && selection.selectedEffort.toLowerCase() !== "thinking"
        ? slugifyModelPart(selection.selectedEffort)
        : undefined;
    return effortSlug ? ["--effort", effortSlug] : [];
  }
  const variant = ANTIGRAVITY_KNOWN_MODEL_VARIANTS.find(
    (item) =>
      item.model === selection.baseModel &&
      (selection.selectedEffort ? item.effort === selection.selectedEffort : true),
  );
  const selectedEffort = selection.selectedEffort ?? variant?.effort;
  const effortSlug = selectedEffort ? slugifyModelPart(selectedEffort) : undefined;

  let modelSlug: string;
  if (isAgyModelSlug(selection.baseModel)) {
    modelSlug = selection.baseModel;
  } else if (variant?.cliSlug) {
    modelSlug =
      effortSlug &&
      selectedEffort?.toLowerCase() !== "thinking" &&
      variant.cliSlug.endsWith(`-${effortSlug}`)
        ? variant.cliSlug.slice(0, -(effortSlug.length + 1))
        : variant.cliSlug;
  } else {
    modelSlug = slugifyModelPart(selection.baseModel);
  }

  // Dynamically discovered slug models only expose efforts accepted by the
  // installed CLI's `--effort` flag. Legacy persisted-config metadata still
  // models Claude's baked-in "Thinking" suffix as an effort, so do not emit it there.
  const canPassEffort = Boolean(
    selectedEffort &&
    (isAgyModelSlug(selection.baseModel) || selectedEffort.toLowerCase() !== "thinking"),
  );
  return ["--model", modelSlug, ...(canPassEffort && effortSlug ? ["--effort", effortSlug] : [])];
}

export function buildAntigravityModelArgs(
  model: string | undefined,
  effort?: string,
  separateModelEffort = true,
  defaultModel?: string,
  resolveOrchestratorPlanner?: AntigravityOrchestratorPlannerResolver,
): string[] {
  const modelId = model?.trim();
  const requestedEffort = effort?.trim().toLowerCase();
  const planner = modelId && requestedEffort ? resolveOrchestratorPlanner?.(modelId) : undefined;
  if (planner) {
    // An Orchestrator row takes its effort through the planner role; `--settings`
    // applies to this session only and is never written to settings.json.
    const plannerEffort = planner.efforts.find(
      (candidate) => candidate.toLowerCase() === requestedEffort,
    );
    const modelArgs = buildAntigravityModelArgs(
      model,
      undefined,
      separateModelEffort,
      defaultModel,
    );
    if (!plannerEffort) return modelArgs;
    const settings = { orchestrator: { planner: `${planner.label} (${plannerEffort})` } };
    return [...modelArgs, "--settings", JSON.stringify(settings)];
  }
  if (separateModelEffort) {
    return buildSeparateModelEffortArgs(model, effort, defaultModel);
  }
  const resolved = resolveAntigravityModel(model, effort, defaultModel);
  return resolved ? ["--model", resolved] : [];
}

export function buildAntigravityArgs(
  config: ThreadConfig,
  prompt: string,
  resumeConversationId?: string,
  separateModelEffort = true,
  defaultModel?: string,
  resolveOrchestratorPlanner?: AntigravityOrchestratorPlannerResolver,
): string[] {
  const args: string[] = [];

  if (resumeConversationId) {
    args.push("--conversation", resumeConversationId);
  }
  args.push(
    ...buildAntigravityModelArgs(
      config.model,
      config.effort,
      separateModelEffort,
      defaultModel,
      resolveOrchestratorPlanner,
    ),
  );
  if (config.mode === "plan") {
    args.push("--mode", "plan");
  } else if (config.approvalPolicy === "accept-edits") {
    args.push("--mode", "accept-edits");
  } else if (config.approvalPolicy === "auto") {
    args.push("--mode", "auto");
  }
  if (config.approvalPolicy === "never" || config.approvalPolicy === "yolo") {
    args.push("--dangerously-skip-permissions");
  }
  if (config.sandboxMode === "sandbox") {
    args.push("--sandbox");
  }
  if (prompt.trim().length > 0) {
    args.push("--prompt-interactive", prompt);
  }
  return args;
}
