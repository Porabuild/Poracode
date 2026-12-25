import type { AgentStatus, ScheduledTaskInput } from "@/shared/contracts";
import { normalizeAnalyticsProvider } from "@/shared/analytics/posthogPrivacy";
import { captureProductEvent } from "@/renderer/analytics/productAnalytics";
import { agentConfigProductProperties } from "@/renderer/analytics/threadAnalyticsProperties";

function properties(task: ScheduledTaskInput, agents: readonly AgentStatus[]) {
  const capabilities = agents.find((agent) => agent.kind === task.agentKind)?.capabilities;
  return {
    ...agentConfigProductProperties({
      agentKind: task.agentKind,
      config: task.config,
      ...(capabilities ? { capabilities } : {}),
    }),
    enabled: task.enabled,
    has_project: Boolean(task.projectId),
    provider: normalizeAnalyticsProvider(task.agentKind),
    recurrence: task.recurrence.kind,
  };
}

export function captureAutomationCreated(
  task: ScheduledTaskInput,
  agents: readonly AgentStatus[],
  source: "editor" | "preset",
) {
  captureProductEvent("schedule.created", { ...properties(task, agents), source });
}

export function captureAutomationRunRequested(
  task: ScheduledTaskInput,
  agents: readonly AgentStatus[],
) {
  captureProductEvent("schedule.run_requested", { ...properties(task, agents), source: "manual" });
}
