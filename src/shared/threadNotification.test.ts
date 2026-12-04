import { describe, expect, it } from "vitest";
import { classifyThreadNotification, shouldPublishThreadNotification } from "./threadNotification";

describe("classifyThreadNotification", () => {
  it("reports completion when a working thread finishes", () => {
    expect(classifyThreadNotification("working", "finished", "none")).toBe("done");
  });

  it("reports completion when a working thread becomes idle", () => {
    expect(classifyThreadNotification("working", "idle", "none")).toBe("done");
  });

  it("reports attention when a thread starts waiting for approval", () => {
    expect(classifyThreadNotification("working", "needs_approval", "needs_approval")).toBe(
      "needsAttention",
    );
  });

  it("reports an error when a working thread fails", () => {
    expect(classifyThreadNotification("working", "error", "error")).toBe("error");
  });

  it("reports attention when an idle thread receives a question", () => {
    expect(classifyThreadNotification("idle", "idle", "needs_reply")).toBe("needsAttention");
  });

  it("reports attention when a working thread receives a question", () => {
    expect(classifyThreadNotification("working", "working", "needs_reply", "working")).toBe(
      "needsAttention",
    );
  });

  it("suppresses a repeat notification for the same working question", () => {
    expect(
      classifyThreadNotification("working", "working", "needs_reply", "needs_reply"),
    ).toBeNull();
  });

  it("suppresses a repeat notification when a thread with a question becomes idle", () => {
    expect(classifyThreadNotification("working", "idle", "needs_reply", "needs_reply")).toBeNull();
  });

  it("suppresses a notification when an idle thread's question clears", () => {
    expect(classifyThreadNotification("idle", "idle", "none", "needs_reply")).toBeNull();
  });

  it("suppresses a notification when a finished thread's question clears", () => {
    expect(classifyThreadNotification("finished", "finished", "none", "needs_reply")).toBeNull();
  });

  it("reports an error when a working thread with a question fails", () => {
    expect(classifyThreadNotification("working", "error", "error", "needs_reply")).toBe("error");
  });

  it("reports attention when a question is replaced by an approval", () => {
    expect(
      classifyThreadNotification("working", "needs_approval", "needs_approval", "needs_reply"),
    ).toBe("needsAttention");
  });
});

describe("shouldPublishThreadNotification", () => {
  const allowed = {
    notificationsEnabled: true,
    notificationStatuses: { done: true, needsAttention: true, error: true },
    notifyL2Cli: true,
  };

  it("publishes completion when the settings allow it", () => {
    expect(shouldPublishThreadNotification({ ...allowed, category: "done" })).toBe(true);
  });

  it("suppresses completion when the user forced the turn to close", () => {
    expect(
      shouldPublishThreadNotification({
        ...allowed,
        category: "done",
        forceCloseActiveTurn: true,
      }),
    ).toBe(false);
  });

  it("suppresses completion when notifications are disabled", () => {
    expect(
      shouldPublishThreadNotification({
        ...allowed,
        category: "done",
        notificationsEnabled: false,
      }),
    ).toBe(false);
  });

  it("suppresses completion when the completion category is disabled", () => {
    expect(
      shouldPublishThreadNotification({
        ...allowed,
        category: "done",
        notificationStatuses: { done: false, needsAttention: true, error: true },
      }),
    ).toBe(false);
  });

  it("suppresses terminal-reported completion when terminal notifications are disabled", () => {
    expect(
      shouldPublishThreadNotification({
        ...allowed,
        category: "done",
        notifyL2Cli: false,
        threadStatusSource: "terminal_parse",
      }),
    ).toBe(false);
  });
});
