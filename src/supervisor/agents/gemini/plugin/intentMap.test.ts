import { describe, expect, it } from "vitest";
import { geminiIntentFor } from "./intentMap";

describe("geminiIntentFor", () => {
  describe("maps the trimmed lifecycle hooks to universal intents", () => {
    it("SessionStart", () => {
      expect(geminiIntentFor("SessionStart", undefined)).toBe("session.started");
    });

    it("BeforeAgent", () => {
      expect(geminiIntentFor("BeforeAgent", undefined)).toBe("session.turn_started");
    });

    it("AfterAgent", () => {
      expect(geminiIntentFor("AfterAgent", undefined)).toBe("session.turn_finished");
    });
  });

  describe("ignores dropped redundant turn-open events", () => {
    it("BeforeModel", () => {
      expect(geminiIntentFor("BeforeModel", undefined)).toBeUndefined();
    });

    it("BeforeTool", () => {
      expect(geminiIntentFor("BeforeTool", undefined)).toBeUndefined();
    });

    it("AfterTool", () => {
      expect(geminiIntentFor("AfterTool", undefined)).toBeUndefined();
    });
  });

  describe("maps only approval-style notifications to needs_approval", () => {
    it("notification with ToolPermission type", () => {
      expect(
        geminiIntentFor("Notification", {
          notification_type: "ToolPermission",
          message: "Allow tool?",
        }),
      ).toBe("session.needs_approval");
    });

    it("informational notification", () => {
      expect(geminiIntentFor("Notification", { message: "FYI only" })).toBeUndefined();
    });
  });

  it("hook_event_name AfterAgent overrides BeforeAgent", () => {
    expect(geminiIntentFor("BeforeAgent", { hook_event_name: "AfterAgent" })).toBe(
      "session.turn_finished",
    );
  });

  it("a Notification with notification_type permission_required", () => {
    expect(geminiIntentFor("Notification", { notification_type: "permission_required" })).toBe(
      "session.needs_approval",
    );
  });

  it("a Notification with type TOOLPERMISSION", () => {
    expect(geminiIntentFor("Notification", { type: "TOOLPERMISSION" })).toBe(
      "session.needs_approval",
    );
  });

  it("a Notification with message 'Permission is required'", () => {
    expect(geminiIntentFor("Notification", { message: "Permission is required" })).toBe(
      "session.needs_approval",
    );
  });

  it("a Notification with message 'Needs your approval'", () => {
    expect(geminiIntentFor("Notification", { message: "Needs your approval" })).toBe(
      "session.needs_approval",
    );
  });

  it("a Notification without payload", () => {
    expect(geminiIntentFor("Notification", undefined)).toBeUndefined();
  });
});
