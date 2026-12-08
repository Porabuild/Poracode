import { describe, expect, it, vi } from "vitest";
import { SupervisorRuntime } from "./supervisorRuntime";

/**
 * One acknowledgement path, two executor kinds. The Windows executor service is
 * private to the runtime, so the test composes the two collaborators directly
 * on the prototype instead of constructing the full service graph.
 */
function runtimeWith(wslexecClient: unknown) {
  const executorService = { sendOutputAck: vi.fn<(id: string, highWater: number) => void>() };
  const runtime = Object.assign(Object.create(SupervisorRuntime.prototype), {
    wslexecClient,
    executorService,
  }) as SupervisorRuntime;
  return { runtime, executorService };
}

describe("SupervisorRuntime execution output acknowledgement routing", () => {
  it("routes a tracked WSL v2 execution to its daemon", () => {
    const acknowledgeOutput = vi.fn<(id: string, highWater: number) => boolean>(() => true);
    const { runtime, executorService } = runtimeWith({ acknowledgeOutput });
    runtime.acknowledgeExecutionOutput("execution-1", 42);
    expect(acknowledgeOutput).toHaveBeenCalledExactlyOnceWith("execution-1", 42);
    expect(executorService.sendOutputAck).not.toHaveBeenCalled();
  });

  it("keeps the Windows executor path for executions it does not own", () => {
    const acknowledgeOutput = vi.fn<(id: string, highWater: number) => boolean>(() => false);
    const { runtime, executorService } = runtimeWith({ acknowledgeOutput });
    runtime.acknowledgeExecutionOutput("execution-1", 42);
    expect(acknowledgeOutput).toHaveBeenCalledExactlyOnceWith("execution-1", 42);
    expect(executorService.sendOutputAck).toHaveBeenCalledExactlyOnceWith("execution-1", 42);
  });

  it("uses the Windows executor path when no WSL client exists", () => {
    const { runtime, executorService } = runtimeWith(undefined);
    runtime.acknowledgeExecutionOutput("execution-1", 7);
    expect(executorService.sendOutputAck).toHaveBeenCalledExactlyOnceWith("execution-1", 7);
  });

  it("drops an acknowledgement whose routing throws instead of failing the stream", () => {
    const acknowledgeOutput = vi.fn<() => boolean>(() => {
      throw new Error("client disposed");
    });
    const { runtime, executorService } = runtimeWith({ acknowledgeOutput });
    expect(() => runtime.acknowledgeExecutionOutput("execution-1", 1)).not.toThrow();
    expect(executorService.sendOutputAck).not.toHaveBeenCalled();
  });
});
