import { describe, expect, it } from "vitest";
import { claudeIntentFor } from "./intentMap";

describe("claudeIntentFor", () => {
  describe("maps workflow task lifecycle events to active and finished states", () => {
    it("string (11 chars), undefined", () => {
      expect(claudeIntentFor("TaskCreated", undefined)).toBe("session.turn_started");
    });

    it("string (13 chars), undefined", () => {
      expect(claudeIntentFor("TaskCompleted", undefined)).toBe("session.turn_finished");
    });
  });
});
