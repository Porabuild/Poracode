import type { ReactNode } from "react";
import { Trans } from "@lingui/react/macro";
import { CalendarClock } from "lucide-react";

export function EmptyState(props: { hasAgent: boolean; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-xl space-y-6 py-10">
      <div className="space-y-1 text-center">
        <CalendarClock className="mx-auto mb-3 size-8 text-muted" />
        <h2 className="text-sm font-medium text-foreground">
          <Trans>Put an agent on a schedule</Trans>
        </h2>
        <p className="text-xs text-muted">
          {props.hasAgent ? (
            <Trans>Automations run while this device is awake and Poracode is open.</Trans>
          ) : (
            <Trans>Connect an agent to put it on a schedule.</Trans>
          )}
        </p>
      </div>
      {props.children}
    </div>
  );
}
