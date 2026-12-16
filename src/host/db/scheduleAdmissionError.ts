export type ScheduleExecutionRefusalReason = "missing" | "stale" | "unsupported";

export class ScheduleExecutionAdmissionError extends Error {
  readonly reason: ScheduleExecutionRefusalReason;

  constructor(reason: ScheduleExecutionRefusalReason, message: string) {
    super(message);
    this.name = "ScheduleExecutionAdmissionError";
    this.reason = reason;
  }
}
