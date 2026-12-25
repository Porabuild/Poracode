import { useLingui } from "@lingui/react/macro";
import { CheckCircle2, CircleSlash, Clock3, Loader2, XCircle } from "lucide-react";
import type { ScheduledTaskRun } from "@/shared/contracts";
import { scheduleRunStatusMessages } from "../model/scheduleRunStatus";

export function RunStatusIcon({ status }: { status: ScheduledTaskRun["status"] }) {
  const { i18n } = useLingui();
  const label = i18n._(scheduleRunStatusMessages[status]);
  if (status === "running")
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" aria-label={label} />;
  if (status === "waiting-for-approval")
    return <Clock3 className="size-3.5 shrink-0 text-warning" aria-label={label} />;
  if (status === "succeeded")
    return <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-label={label} />;
  if (status === "failed")
    return <XCircle className="size-3.5 shrink-0 text-danger" aria-label={label} />;
  return <CircleSlash className="size-3.5 shrink-0 text-muted" aria-label={label} />;
}
