import { replaceThreadRuntimeSnapshotUnchecked } from "@/host/db/runtimeMutations.testFixtures";
import { beforeEach, vi } from "vitest";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { runThreadRuntimeMutation } from "@/host/db/runtimePersistenceRuntime";
import { persistThreadStateEvent } from "./threadStatePersistence.testFixtures";
import * as controls from "./threadControls";

// Fault tests need to mutate the very handle holding a lock or query_only.
// Tests starting a real host still exercise the production Rust path.
const native = controls.bindThreadControls;
beforeEach(() => {
  const binding = vi.spyOn(controls, "bindThreadControls").mockImplementation(() => {
    if (getAsyncDatabaseWrites()?.required) return native();
    return {
      assertOwner() {},
      async persist(state) {
        persistThreadStateEvent(state);
      },
      reset(threadId) {
        return runThreadRuntimeMutation(threadId, "reset", () =>
          replaceThreadRuntimeSnapshotUnchecked(threadId, [], [], null),
        );
      },
    };
  });
  return () => binding.mockRestore();
});
