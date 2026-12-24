import "fake-indexeddb/auto";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppProvider } from "@/renderer/components/ui/provider";
import {
  __resetDirectImageSessionsForTest,
  directImageSessionFor,
} from "@/renderer/state/remoteServers/directImages";
import { useAppStore } from "@/renderer/state/appStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { ChatPaneActionsContext, type ChatPaneActions } from "../../chatPaneActionsContext";
import { createMarkdownLocalImageAuthority } from "../../markdownLocalImageAuthority";
import { ChatItemRow } from "./ChatItemRow";
import { collectThreadGalleryImages } from "./threadGalleryImages";

const root = { kind: "posix", path: "/project" } as const;

function message(id: string, alt: string): RuntimeChatItem {
  return {
    id,
    type: "assistant_message",
    state: "completed",
    payload: { content: [] },
    streams: { assistant_text: `![${alt}](/tmp/shot.png)` },
  };
}

function subagentResult(id: string, alt: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: {
      name: "Agent",
      isSubAgent: true,
      status: "success",
      result: `![${alt}](/tmp/shot.png)`,
    },
    streams: {},
  };
}

const before = message("before", "Before");
const after = message("after", "After");

function transcript(items: RuntimeChatItem[], actions: ChatPaneActions) {
  useAppStore.setState({
    runtimeItemIdsByThread: { thread: items.map((item) => item.id) },
    runtimeItemsByIdByThread: { thread: Object.fromEntries(items.map((item) => [item.id, item])) },
  });
  return (
    <AppProvider syncWindowChrome={false}>
      <ChatPaneActionsContext.Provider value={actions}>
        {items.map((item) => (
          <ChatItemRow
            key={item.id}
            threadId="thread"
            entry={{ kind: "item", id: item.id }}
            checkpointRevert={null}
          />
        ))}
      </ChatPaneActionsContext.Provider>
    </AppProvider>
  );
}

beforeEach(() => {
  let sequence = 0;
  class ImageUrl extends URL {
    static override createObjectURL = () => `blob:shot-${++sequence}`;
    static override revokeObjectURL = () => undefined;
  }
  vi.stubGlobal("URL", ImageUrl);
});

afterEach(() => {
  cleanup();
  __resetDirectImageSessionsForTest();
  useAppStore.setState({ runtimeItemIdsByThread: {}, runtimeItemsByIdByThread: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("loads a rewritten desktop image under a new URL that the gallery shares", async () => {
  render(transcript([before, after], { projectLocation: root }));
  const first = (await screen.findByAltText("Before")).getAttribute("src");
  const second = (await screen.findByAltText("After")).getAttribute("src");
  expect(second).not.toBe(first);
  // Opening a card finds its gallery entry by URL.
  expect(collectThreadGalleryImages([before, after]).map((image) => image.src)).toEqual([
    second,
    first,
  ]);
});

it("loads a rewritten image again in a later subagent result", async () => {
  const items = [subagentResult("sub-1", "First"), subagentResult("sub-2", "Second")];
  render(transcript(items, { projectLocation: root }));
  for (const button of screen.getAllByRole("button", { name: "Subagent Result" }))
    fireEvent.click(button);
  const first = (await screen.findByAltText("First")).getAttribute("src");
  const second = (await screen.findByAltText("Second")).getAttribute("src");
  expect(second).not.toBe(first);
});

it("fetches a rewritten remote image again for the message that shows it", async () => {
  const client = new RemoteDesktopClient("https://owner.test/", "token");
  let version = 1;
  const fetch = vi.spyOn(client, "fetchTicketedImageBytes").mockImplementation(async () => ({
    bytes: new Uint8Array([version]),
    contentType: "image/png",
  }));
  const { readiness } = directImageSessionFor("owner", "token", () => client);
  const actions: ChatPaneActions = {
    projectLocation: root,
    ...createMarkdownLocalImageAuthority({
      projectLocation: root,
      isManagedThread: false,
      remote: { available: true, readiness, resolvePath: () => "" },
    }),
  };
  const view = render(transcript([before], actions));
  const first = (await screen.findByAltText("Before")).getAttribute("src");

  version = 2;
  view.rerender(transcript([before, after], actions));
  await waitFor(() => expect(screen.getByAltText("After")).toHaveAttribute("src"));
  expect(screen.getByAltText("After").getAttribute("src")).not.toBe(first);
  expect(screen.getByAltText("Before")).toHaveAttribute("src", first);

  const requests = fetch.mock.calls.map(([path]) => new URL(path, "https://owner.test/"));
  expect(requests.map((url) => url.searchParams.get("path"))).toEqual([
    "/tmp/shot.png",
    "/tmp/shot.png",
  ]);
  // Distinct URLs keep the browser's HTTP cache from answering the second one.
  expect(new Set(requests.map((url) => url.href)).size).toBe(2);
});
