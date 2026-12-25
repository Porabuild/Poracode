import { useLingui } from "@lingui/react/macro";
import type { ScheduledTask, ScheduleRecurrence } from "@/shared/contracts";
import { deviceTimeZone, weekdayShortNames } from "../model/scheduleDraft";

/** Localized dates, recurrence and next-run wording shared by the list, detail and editor. */
export function useAutomationFormat() {
  const { t, i18n } = useLingui();
  const dateTimeFormatter = new Intl.DateTimeFormat(i18n.locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const timeFormatter = new Intl.DateTimeFormat(i18n.locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const dateTime = (iso: string) => dateTimeFormatter.format(new Date(iso));

  function recurrence(value: ScheduleRecurrence): string {
    if (value.kind === "once") return t`Once on ${dateTime(value.runAt)}`;
    if (value.kind === "hourly")
      return value.minute === 0 ? t`Every hour` : t`Every hour at ${value.minute} minutes past`;
    if (value.kind === "interval") {
      const { every, unit } = value;
      return unit === "minutes"
        ? t`Every ${every} minutes`
        : unit === "hours"
          ? t`Every ${every} hours`
          : t`Every ${every} days`;
    }
    if (value.kind === "cron") return t`Cron ${value.expression} (${value.timeZone})`;

    const [hour, minute] = value.time.split(":").map(Number);
    const time = timeFormatter.format(new Date(2026, 0, 1, hour, minute));
    const names = weekdayShortNames(i18n.locale);
    const description =
      value.days.length === 7
        ? t`Every day at ${time}`
        : value.days.join(",") === "1,2,3,4,5"
          ? t`Weekdays at ${time}`
          : t`${value.days.map((day) => names[day]).join(", ")} at ${time}`;
    return value.timeZone && value.timeZone !== deviceTimeZone()
      ? `${description} (${value.timeZone})`
      : description;
  }

  /** The end day, with the time only when it is not simply the end of that day. */
  function endsAt(iso: string): string {
    const end = new Date(iso);
    return end.getHours() === 23 && end.getMinutes() === 59
      ? new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" }).format(end)
      : dateTime(iso);
  }

  function nextRun(task: ScheduledTask): string {
    if (task.lastStatus === "running") return t`Running now`;
    if (task.lastStatus === "waiting-for-approval") return t`Waiting for approval`;
    if (!task.enabled || !task.nextRunAt) return t`Not scheduled`;
    return dateTime(task.nextRunAt);
  }

  return { dateTime, endsAt, recurrence, nextRun };
}
