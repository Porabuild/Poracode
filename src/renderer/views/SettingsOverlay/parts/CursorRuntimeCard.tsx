import type { ReactNode } from "react";

/**
 * Compact label/description + control row used inside a runtime card body.
 * The `stacked` layout gives credential fields their own line.
 */
export function CursorRuntimeCardRow(props: {
  label: string;
  description: ReactNode;
  stacked?: boolean;
  children?: ReactNode;
}) {
  const text = (
    <div className="min-w-0">
      <p className="text-xs font-medium text-foreground/90">{props.label}</p>
      <p className="truncate text-[11px] text-muted">{props.description}</p>
    </div>
  );
  if (props.stacked) {
    return (
      <div className="space-y-1">
        {text}
        {props.children}
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between gap-3">
      {text}
      {props.children}
    </div>
  );
}
