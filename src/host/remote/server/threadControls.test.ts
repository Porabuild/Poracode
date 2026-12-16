import { expect, it, vi } from "vitest";
import { bindThreadControls } from "./threadControls";
import { persistSupervisorEvent, hasDeferredThreadReset } from "./runtimePersistence";

it("refuses state and reset before queue admission without a native owner", () => {
  expect(() => bindThreadControls()).toThrow("Native host unavailable");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const publishDeferredEvent = vi.fn<() => void>();
  try {
    const threadId = "absent";
    const refused = { kind: "withhold", reason: "refused", threadIds: [threadId] };
    expect(
      persistSupervisorEvent({ type: "thread-reset", threadId }, { publishDeferredEvent }),
    ).toEqual(refused);
    expect(hasDeferredThreadReset(threadId)).toBe(false);
    expect(publishDeferredEvent).not.toHaveBeenCalled();
    expect(
      persistSupervisorEvent({
        type: "thread-state",
        threadId,
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
      }),
    ).toEqual(refused);
    expect(errors).toHaveBeenCalledTimes(2);
  } finally {
    errors.mockRestore();
  }
});
