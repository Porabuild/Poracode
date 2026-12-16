import { bindNativeStorage } from "@/host/db/nativeStorage";
import { notifyProjectThreadDataChanged } from "@/host/db/projectThreadChanges";
import { runNativeSnapshot } from "@/host/db/runtimePersistenceRuntime";
import type { SupervisorEvent } from "@/shared/ipc";

type ThreadState = Extract<SupervisorEvent, { type: "thread-state" }>;

export interface ThreadControls {
  assertOwner(): void;
  persist(state: ThreadState): Promise<void>;
  reset(threadId: string): Promise<void>;
}

/** Pin the writer before queue admission. A retry cannot change profiles. */
export function bindThreadControls(): ThreadControls {
  const owner = bindNativeStorage();
  const writer = owner.assertOwner();
  if (!writer.required) throw new Error("Thread controls require a managed native writer.");
  return {
    assertOwner: owner.assertOwner,
    async persist(state) {
      const changed = await owner.request("persist_thread_state", state);
      if (typeof changed !== "boolean") throw new Error("Invalid thread state receipt.");
      if (changed) notifyProjectThreadDataChanged();
    },
    reset(threadId) {
      owner.assertOwner();
      return runNativeSnapshot(writer, threadId, "reset", {
        items: [],
        turns: [],
        contextUsage: null,
      });
    },
  };
}
