import { useLingui } from "@lingui/react/macro";
import { Ban, CheckCircle2, CircleDot, Clock3, SkipForward, XCircle } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { runTone } from "./gitHubActionsFormat";

export function StatusIndicator(props: {
  status: string;
  conclusion: string;
  showLabel?: boolean;
  size?: "sm" | "md";
}) {
  const { t } = useLingui();
  const tone = runTone(props);
  const normalizedConclusion = props.conclusion.toLowerCase();
  const normalizedStatus = props.status.toLowerCase();
  const label =
    normalizedConclusion === "success"
      ? t`Succeeded`
      : normalizedConclusion === "failure" ||
          normalizedConclusion === "startup_failure" ||
          normalizedConclusion === "action_required"
        ? t`Failed`
        : normalizedConclusion === "cancelled"
          ? t`Cancelled`
          : normalizedConclusion === "skipped"
            ? t`Skipped`
            : normalizedConclusion === "timed_out"
              ? t`Timed out`
              : normalizedStatus === "in_progress"
                ? t`In progress`
                : normalizedStatus === "queued" || normalizedStatus === "requested"
                  ? t`Queued`
                  : normalizedStatus === "waiting" || normalizedStatus === "pending"
                    ? t`Waiting`
                    : t`Unknown`;
  const sizeClass = props.size === "sm" ? "size-3.5" : "size-4";
  const colorClass =
    tone === "success"
      ? "text-success"
      : tone === "danger"
        ? "text-danger"
        : tone === "accent"
          ? "text-accent"
          : tone === "warning"
            ? "text-warning"
            : "text-muted";
  const iconClass = `${sizeClass} shrink-0 ${colorClass}`;
  const icon =
    tone === "success" ? (
      <CheckCircle2 className={iconClass} aria-hidden />
    ) : tone === "danger" ? (
      <XCircle className={iconClass} aria-hidden />
    ) : tone === "accent" ? (
      <span className={`inline-flex ${sizeClass} shrink-0 items-center justify-center`}>
        <PixelLoader size="xs" className="text-accent" aria-hidden />
      </span>
    ) : tone === "warning" ? (
      <Clock3 className={iconClass} aria-hidden />
    ) : normalizedConclusion === "cancelled" ? (
      <Ban className={iconClass} aria-hidden />
    ) : normalizedConclusion === "skipped" ? (
      <SkipForward className={iconClass} aria-hidden />
    ) : (
      <CircleDot className={iconClass} aria-hidden />
    );

  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-muted"
      title={label}
    >
      {icon}
      {props.showLabel === false ? (
        <span className="sr-only">{label}</span>
      ) : (
        <span className={tone === "danger" ? "font-medium text-danger" : "text-foreground"}>
          {label}
        </span>
      )}
    </span>
  );
}
