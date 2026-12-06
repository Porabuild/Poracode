import { beforeEach, describe, expect, it } from "vitest";
import type { PromptSegment } from "@/shared/contracts";
import { useAppStore } from "../appStore";

function text(content: string): PromptSegment[] {
  return [{ kind: "text", content }];
}

describe("launchSlice queueThreadLaunch", () => {
  beforeEach(() => {
    useAppStore.setState((state) => ({
      ...state,
      pendingThreadLaunches: {},
      pendingLaunchSegments: {},
      pendingLaunchUserMessageItemIds: {},
      pendingLaunchProviderSwitches: {},
      pendingLaunchMentionHandoffs: {},
      pendingLaunchAutomaticPrompts: {},
    }));
  });

  it("clears the previous launch's segments and message id when a requeue omits them", () => {
    const store = useAppStore.getState();
    store.queueThreadLaunch("thread-1", "first", text("first"), "hidden-row", {
      automaticPrompt: true,
    });
    store.queueThreadLaunch("other", "other", text("other"), "other-row");

    store.queueThreadLaunch("thread-1", "typed requeue");

    const state = useAppStore.getState();
    expect(state.pendingThreadLaunches["thread-1"]).toBe("typed requeue");
    expect(state.pendingLaunchSegments["thread-1"]).toBeUndefined();
    expect(state.pendingLaunchUserMessageItemIds["thread-1"]).toBeUndefined();
    expect(state.pendingLaunchAutomaticPrompts["thread-1"]).toBeUndefined();
    // Another thread's queued launch is untouched.
    expect(state.pendingLaunchSegments["other"]).toEqual(text("other"));
    expect(state.pendingLaunchUserMessageItemIds["other"]).toBe("other-row");
  });

  it("replaces the previous launch's segments and message id when a requeue supplies them", () => {
    const store = useAppStore.getState();
    store.queueThreadLaunch("thread-1", "first", text("first"), "row-1");

    store.queueThreadLaunch("thread-1", "second", text("second"), "row-2");

    const state = useAppStore.getState();
    expect(state.pendingThreadLaunches["thread-1"]).toBe("second");
    expect(state.pendingLaunchSegments["thread-1"]).toEqual(text("second"));
    expect(state.pendingLaunchUserMessageItemIds["thread-1"]).toBe("row-2");
  });

  it("replaces only the field a requeue supplies and clears the other", () => {
    const store = useAppStore.getState();
    store.queueThreadLaunch("thread-1", "first", text("first"), "row-1");

    store.queueThreadLaunch("thread-1", "second", text("second"));
    let state = useAppStore.getState();
    expect(state.pendingLaunchSegments["thread-1"]).toEqual(text("second"));
    expect(state.pendingLaunchUserMessageItemIds["thread-1"]).toBeUndefined();

    store.queueThreadLaunch("thread-1", "third", undefined, "row-3");
    state = useAppStore.getState();
    expect(state.pendingLaunchSegments["thread-1"]).toBeUndefined();
    expect(state.pendingLaunchUserMessageItemIds["thread-1"]).toBe("row-3");
  });

  it("drops every per-launch field when the launch is consumed", () => {
    const store = useAppStore.getState();
    store.queueThreadLaunch("thread-1", "first", text("first"), "row-1");

    store.consumeThreadLaunch("thread-1");

    const state = useAppStore.getState();
    expect(state.pendingThreadLaunches["thread-1"]).toBeUndefined();
    expect(state.pendingLaunchSegments["thread-1"]).toBeUndefined();
    expect(state.pendingLaunchUserMessageItemIds["thread-1"]).toBeUndefined();
  });
});
