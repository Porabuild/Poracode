import { describe, expect, it } from "vitest";
import { cursorIntentFor } from "./intentMap";

describe("cursorIntentFor", () => {
  it("maps sessionStart to session.started", () => {
    expect(cursorIntentFor("sessionStart", undefined)).toBe("session.started");
  });

  it("beforeSubmitPrompt", () => {
    expect(cursorIntentFor("beforeSubmitPrompt", undefined)).toBe("session.turn_started");
  });

  it("preToolUse", () => {
    expect(cursorIntentFor("preToolUse", undefined)).toBe("session.turn_started");
  });

  it("postToolUse", () => {
    expect(cursorIntentFor("postToolUse", undefined)).toBe("session.turn_started");
  });

  // maps stop with completed/missing status to session.turn_finished.
  it("stop with completed status", () => {
    expect(cursorIntentFor("stop", { status: "completed" })).toBe("session.turn_finished");
  });

  it("stop without a payload", () => {
    expect(cursorIntentFor("stop", undefined)).toBe("session.turn_finished");
  });

  it("stop with empty status", () => {
    expect(cursorIntentFor("stop", { status: "" })).toBe("session.turn_finished");
  });

  it("stop with error status", () => {
    expect(cursorIntentFor("stop", { status: "error" })).toBe("session.turn_errored");
  });

  it("stop with aborted status", () => {
    expect(cursorIntentFor("stop", { status: "aborted" })).toBe("session.turn_errored");
  });

  it("stop with uppercase aborted", () => {
    expect(cursorIntentFor("stop", { status: "ABORTED" })).toBe("session.turn_errored");
  });

  // prefers payload.hook_event_name over the argv eventName.
  it("an argv pre-tool event with a stop payload", () => {
    expect(cursorIntentFor("preToolUse", { hook_event_name: "stop", status: "completed" })).toBe(
      "session.turn_finished",
    );
  });

  it("an unknown argv event with a session-start payload", () => {
    expect(cursorIntentFor("anything", { hook_event_name: "sessionStart" })).toBe(
      "session.started",
    );
  });

  // returns undefined for unmapped events (sessionEnd, beforeShellExecution, etc.).
  it("sessionEnd", () => {
    expect(cursorIntentFor("sessionEnd", undefined)).toBeUndefined();
  });

  it("beforeShellExecution", () => {
    expect(cursorIntentFor("beforeShellExecution", undefined)).toBeUndefined();
  });

  it("afterFileEdit", () => {
    expect(cursorIntentFor("afterFileEdit", undefined)).toBeUndefined();
  });

  it("an empty event name", () => {
    expect(cursorIntentFor("", undefined)).toBeUndefined();
  });
});
