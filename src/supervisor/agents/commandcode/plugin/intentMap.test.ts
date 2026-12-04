import { describe, expect, it } from "vitest";
import { commandCodeIntentFor } from "./intentMap";

describe("commandCodeIntentFor", () => {
  describe("maps tool-use events to session.turn_started (working)", () => {
    it("string (10 chars)", () => {
      expect(commandCodeIntentFor("PreToolUse")).toBe("session.turn_started");
    });

    it("string (11 chars)", () => {
      expect(commandCodeIntentFor("PostToolUse")).toBe("session.turn_started");
    });
  });

  it("maps Stop to session.turn_finished (idle)", () => {
    expect(commandCodeIntentFor("Stop")).toBe("session.turn_finished");
  });

  describe("prefers payload.hook_event_name over the argv eventName", () => {
    it("string (10 chars), object (1 fields)", () => {
      expect(commandCodeIntentFor("PreToolUse", { hook_event_name: "Stop" })).toBe(
        "session.turn_finished",
      );
    });

    it("lowercase token (8 chars), object (1 fields)", () => {
      expect(commandCodeIntentFor("anything", { hook_event_name: "PostToolUse" })).toBe(
        "session.turn_started",
      );
    });
  });

  describe("returns undefined for unmapped events", () => {
    it("UserPromptSubmit event", () => {
      // Poracode installs only PreToolUse / PostToolUse / Stop. Other v1 events
      // (including session-level ones) must not fabricate a turn transition.
      expect(commandCodeIntentFor("UserPromptSubmit")).toBeUndefined();
    });

    it("Notification event", () => {
      expect(commandCodeIntentFor("Notification")).toBeUndefined();
    });

    it("SessionStart event", () => {
      expect(commandCodeIntentFor("SessionStart")).toBeUndefined();
    });

    it("empty event name", () => {
      expect(commandCodeIntentFor("")).toBeUndefined();
    });
  });
});
