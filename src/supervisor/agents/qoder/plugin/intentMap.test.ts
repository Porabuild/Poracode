import { describe, expect, it } from "vitest";
import { qoderIntentFor } from "./intentMap";

describe("qoderIntentFor", () => {
  describe("maps turn lifecycle events to working and finished states", () => {
    it("string (16 chars), undefined", () => {
      expect(qoderIntentFor("UserPromptSubmit", undefined)).toBe("session.turn_started");
    });

    it("string (4 chars), undefined", () => {
      expect(qoderIntentFor("Stop", undefined)).toBe("session.turn_finished");
    });

    it("string (11 chars), undefined", () => {
      expect(qoderIntentFor("StopFailure", undefined)).toBe("session.turn_errored");
    });
  });

  describe("maps permission and tool events to approval-aware states", () => {
    it("string (17 chars), undefined", () => {
      expect(qoderIntentFor("PermissionRequest", undefined)).toBe("session.needs_approval");
    });

    it("string (11 chars), undefined", () => {
      expect(qoderIntentFor("PostToolUse", undefined)).toBe("session.turn_started");
    });

    it("string (18 chars), undefined", () => {
      expect(qoderIntentFor("PostToolUseFailure", undefined)).toBe("session.turn_started");
    });
  });

  describe("maps only idle_prompt notifications to needs_reply", () => {
    it("idle_prompt notification", () => {
      expect(qoderIntentFor("Notification", { notification_type: "idle_prompt" })).toBe(
        "session.needs_reply",
      );
    });

    it("permission_prompt notification", () => {
      expect(
        qoderIntentFor("Notification", { notification_type: "permission_prompt" }),
      ).toBeUndefined();
    });

    it("notification with no payload", () => {
      expect(qoderIntentFor("Notification", undefined)).toBeUndefined();
    });
  });

  describe("maps declined or cancelled elicitations to turn_finished", () => {
    it("decline action", () => {
      expect(qoderIntentFor("ElicitationResult", { action: "decline" })).toBe(
        "session.turn_finished",
      );
    });

    it("cancel action", () => {
      expect(qoderIntentFor("ElicitationResult", { action: "cancel" })).toBe(
        "session.turn_finished",
      );
    });

    it("accept action", () => {
      expect(qoderIntentFor("ElicitationResult", { action: "accept" })).toBeUndefined();
    });
  });

  describe("maps session start and ignores unknown events", () => {
    it("string (12 chars), undefined", () => {
      expect(qoderIntentFor("SessionStart", undefined)).toBe("session.started");
    });

    it("string (10 chars), undefined", () => {
      expect(qoderIntentFor("PreCompact", undefined)).toBeUndefined();
    });
  });
});
