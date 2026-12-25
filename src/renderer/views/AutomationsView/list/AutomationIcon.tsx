import { SquareTerminal } from "lucide-react";
import { isShellAutomation, type ScheduledTask } from "@/shared/contracts";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { isAutomationRunning } from "../model/automationGroups";

/** The agent that runs an automation, or a terminal for a shell command. */
export function AutomationIcon(props: { task: ScheduledTask; className: string }) {
  const running = isAutomationRunning(props.task);
  if (isShellAutomation(props.task))
    return (
      <SquareTerminal
        aria-hidden
        className={`${props.className} ${running ? "text-foreground" : "text-muted"}`}
      />
    );
  return (
    <ProviderIcon
      kind={props.task.agentKind}
      tone={running ? "working" : "inactive"}
      className={props.className}
    />
  );
}
