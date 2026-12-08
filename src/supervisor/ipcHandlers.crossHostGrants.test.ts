import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { describe, expect, it, vi } from "vitest";
import { createSupervisorIpcHandlers } from "./ipcHandlers";
import type { SupervisorRuntime } from "./supervisorRuntime";
import type { StartThreadRuntimeInput } from "./runtime/sessionTypes";

describe("host-only prompt provenance", () => {
  it("strips a forged launch marker and admits only the private host flag", async () => {
    const startThreadForIpc = vi.fn<
      (payload: StartThreadRuntimeInput) => Promise<{ threadId: string }>
    >(async () => ({ threadId: "thread" }));
    const runtime = { threadSessionManager: { startThreadForIpc } } as unknown as SupervisorRuntime;
    const launch = {
      threadId: "thread",
      agentKind: "codex",
      projectLocation: { kind: "posix" as const, path: "/repo" },
      config: { model: "model" },
      prompt: "hello",
      initialSize: { cols: 80, rows: 24 },
      trustedUserPrompt: true,
    };
    await createSupervisorIpcHandlers(runtime).startThread(launch);
    expect(startThreadForIpc.mock.calls[0]?.[0]).not.toHaveProperty("trustedUserPrompt");
    await createSupervisorIpcHandlers(runtime, true).startThread(launch);
    expect(startThreadForIpc.mock.calls[1]?.[0]).toHaveProperty("trustedUserPrompt", true);
  });

  it("does not trust agent input even if it supplies a provenance field", async () => {
    const sendThreadInput = vi.fn<(payload: unknown, trusted: boolean) => Promise<void>>(
      async () => {},
    );
    const runtime = { threadSessionManager: { sendThreadInput } } as unknown as SupervisorRuntime;
    const input = {
      threadId: "thread",
      prompt: "look",
      config: { model: "model" },
      segments: [{ kind: "thread" as const, threadId: foreignThreadReference(), title: "Source" }],
      trustedUserPrompt: true,
    };
    await createSupervisorIpcHandlers(runtime).sendThreadInput(input);
    expect(sendThreadInput).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ trustedUserPrompt: true }),
      false,
    );
    await createSupervisorIpcHandlers(runtime, true).sendThreadInput(input);
    expect(sendThreadInput).toHaveBeenLastCalledWith(expect.anything(), true);
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
