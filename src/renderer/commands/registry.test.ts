import "fake-indexeddb/auto";
import type { MessageDescriptor } from "@lingui/core";
import { toast } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupThread } from "@/shared/test/threadGroups";
import { useAppStore } from "@/renderer/state/appStore";
import { buildCommandRegistry } from "./registry";

const toggleStarThread = vi.hoisted(() => vi.fn<(threadId: string) => void>());
vi.mock("@/renderer/actions/threadActions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toggleStarThread,
}));

const initialState = useAppStore.getState();

afterEach(() => {
  useAppStore.setState(initialState, true);
  vi.restoreAllMocks();
  toggleStarThread.mockClear();
});

function pinCommand() {
  const command = buildCommandRegistry().find((item) => item.id === "thread.star");
  if (!command) throw new Error("thread.star is not registered");
  return command;
}

describe("thread.star command", () => {
  it("names both the chat pin and the model favorite, and stays searchable by star", () => {
    const command = pinCommand();
    expect((command.title as MessageDescriptor).message).toBe("Pin chat or favorite model");
    expect(command.keywords).toEqual(expect.arrayContaining(["star", "unstar", "pin", "unpin"]));
  });

  it.each([
    { starred: false, message: "Chat pinned to top" },
    { starred: true, message: "Chat unpinned" },
  ])("reports $message when the chat's starred flag was $starred", ({ starred, message }) => {
    const success = vi.spyOn(toast, "success").mockReturnValue("toast");
    const thread = { ...groupThread("thread-1", ""), starred };
    useAppStore.setState({
      threads: [thread],
      view: { kind: "thread", panes: [thread.id] },
      focusedPaneId: thread.id,
    });

    void pinCommand().run();

    expect(toggleStarThread).toHaveBeenCalledWith(thread.id);
    expect(success).toHaveBeenCalledWith(message);
  });
});
