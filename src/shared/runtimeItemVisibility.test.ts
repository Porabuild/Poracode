import { describe, expect, it } from "vitest";
import {
  getRuntimeItemPayload,
  isAutomaticUserMessage,
  isVisibleRuntimeItem,
  isVisibleUserPromptItem,
  type CheckpointRuntimeItem,
} from "./runtimeItemVisibility";

function assistant(payload: unknown, text = ""): CheckpointRuntimeItem {
  return {
    type: "assistant_message",
    state: "completed",
    payload,
    streams: { assistant_text: text },
  };
}

describe("isVisibleRuntimeItem", () => {
  it("tolerates a completed assistant payload without content instead of throwing", () => {
    // A malformed host or provider payload must not crash the whole chat.
    expect(() => isVisibleRuntimeItem(assistant({}))).not.toThrow();
    expect(isVisibleRuntimeItem(assistant({}))).toBe(false);
    expect(isVisibleRuntimeItem(assistant({}, "Done."))).toBe(true);
  });

  it("keeps a completed assistant row with inline media even without text", () => {
    expect(
      isVisibleRuntimeItem(
        assistant({ content: [{ kind: "image", url: "https://example.test/a.png" }] }),
      ),
    ).toBe(true);
  });

  it("reads a message payload without content as empty content", () => {
    expect(getRuntimeItemPayload(assistant({ replyForm: undefined }), "assistant_message")).toEqual(
      { replyForm: undefined, content: [] },
    );
    const intact = { content: [{ kind: "text", text: "ok" }] };
    expect(getRuntimeItemPayload(assistant(intact), "assistant_message")).toBe(intact);
    expect(getRuntimeItemPayload(assistant(undefined), "assistant_message")).toBeUndefined();
    // Stable per stored payload, so memoized readers keep their identity.
    const legacy = { prompt: "Continue" };
    const item = { ...assistant(legacy), type: "user_message" };
    expect(getRuntimeItemPayload(item, "user_message")).toBe(
      getRuntimeItemPayload(item, "user_message"),
    );
  });
});

describe("automatic user messages", () => {
  function userMessage(payload: unknown): CheckpointRuntimeItem {
    return { type: "user_message", state: "completed", payload, streams: {} };
  }
  const content = [{ kind: "text", text: "Continue where you left off." }];

  it("hides a prompt the app sent on the user's behalf", () => {
    const item = userMessage({ content, automatic: true });
    expect(isAutomaticUserMessage(item)).toBe(true);
    expect(isVisibleRuntimeItem(item)).toBe(false);
  });

  it("keeps a message written before the field existed, or marked false, visible", () => {
    // The pre-upgrade shape: no `automatic` key at all.
    expect(isVisibleRuntimeItem(userMessage({ content }))).toBe(true);
    expect(isAutomaticUserMessage(userMessage({ content }))).toBe(false);
    expect(isVisibleRuntimeItem(userMessage({ content, automatic: false }))).toBe(true);
    // A malformed or prompt-only payload is never mistaken for an automatic one.
    expect(isVisibleRuntimeItem(userMessage(undefined))).toBe(true);
    expect(isVisibleRuntimeItem(userMessage({ prompt: "Continue" }))).toBe(true);
  });

  it("applies only to user messages", () => {
    const assistantWithFlag = assistant({ content, automatic: true }, "Done.");
    expect(isAutomaticUserMessage(assistantWithFlag)).toBe(false);
    expect(isVisibleRuntimeItem(assistantWithFlag)).toBe(true);
  });

  it("identifies only visible top-level user prompts", () => {
    expect(isVisibleUserPromptItem(userMessage({ content }))).toBe(true);
    expect(isVisibleUserPromptItem(userMessage({ content, automatic: true }))).toBe(false);
    expect(
      isVisibleUserPromptItem({ ...userMessage({ content }), parentItemId: "subagent-1" }),
    ).toBe(false);
    expect(isVisibleUserPromptItem(assistant({ content }, "Done."))).toBe(false);
    expect(isVisibleUserPromptItem(undefined)).toBe(false);
  });
});
