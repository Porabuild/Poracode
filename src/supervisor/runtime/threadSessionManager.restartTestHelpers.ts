import type { RuntimeEvent } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";

export function observeRestartErrors(threadId: string, expectedMessage?: string) {
  const events: SupervisorEvent[] = [];
  const allErrors: Extract<RuntimeEvent, { type: "error" }>[] = [];
  const errors: typeof allErrors = [];
  const expectedError = Promise.withResolvers<void>();

  function observe(envelopeThreadId: string, event: RuntimeEvent): void {
    if (event.type !== "error") return;
    allErrors.push(event);
    // Count misrouted errors too when either ID names the observed thread.
    if (envelopeThreadId !== threadId && event.threadId !== threadId) return;
    errors.push(event);
    if (
      envelopeThreadId === threadId &&
      event.threadId === threadId &&
      event.message === expectedMessage
    ) {
      expectedError.resolve();
    }
  }

  return {
    events,
    allErrors,
    errors,
    emit(event: SupervisorEvent): void {
      events.push(event);
      switch (event.type) {
        case "thread-runtime-event":
          observe(event.threadId, event.event);
          break;
        case "thread-runtime-events":
          for (const runtimeEvent of event.events) observe(event.threadId, runtimeEvent);
          break;
        case "thread-runtime-events-multi":
          for (const batch of event.batches) {
            for (const runtimeEvent of batch.events) observe(batch.threadId, runtimeEvent);
          }
          break;
      }
    },
    async waitForExpectedError(timeoutMs?: number): Promise<void> {
      if (timeoutMs === undefined) return expectedError.promise;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          expectedError.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Missing runtime error for ${threadId}: ${expectedMessage}`));
            }, timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
