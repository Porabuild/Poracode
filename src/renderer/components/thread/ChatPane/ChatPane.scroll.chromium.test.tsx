import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import type { Thread } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { browserInput } from "@/renderer/testUtils/browserInput";
import { useAppStore } from "@/renderer/state/appStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { ChatPane } from "./ChatPane";
import { distanceFromBottom, frames } from "./parts/legendListChromiumFixtures";

// The transcript's scroll behavior as a user sees it: the real pane, store and
// virtualized list in a real layout engine. Nothing here reads list internals,
// so these tests stay valid across LegendList versions.

const { loadOlder } = vi.hoisted(() => ({
  loadOlder: vi.fn<(threadId: string) => Promise<boolean>>(),
}));
vi.mock("@/renderer/state/chatRuntimePersister", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/state/chatRuntimePersister")>()),
  hydrateThreadRuntimeItems: () => Promise.resolve(),
  hasHydratedThreadRuntimeItems: () => false,
  loadOlderThreadRuntimeItems: loadOlder,
  releaseThreadRuntimeItems: () => {},
  retainThreadRuntimeItems: () => {},
}));
vi.mock("@/renderer/state/fileCheckpointActions", () => ({
  hydrateFileCheckpoints: () => Promise.resolve(),
  finalizeFileCheckpoint: () => Promise.resolve(),
}));
vi.mock("@/renderer/state/rendererEventInterests", () => ({
  retainRendererEventInterest: () => ({ ready: Promise.resolve(), release: () => {} }),
  snapshotRendererEventInterests: () => ({ terminalThreadIds: [], runtimeThreadIds: [] }),
  subscribeRendererEventInterests: () => () => {},
  noteRendererEventInterestWireCoverage: () => {},
}));

const PANE_HEIGHT = 500;
const LIVE_REPLY = "live-reply";

function makeThread(id: string): Thread {
  const now = new Date().toISOString();
  return {
    id,
    projectId: "project-1",
    title: id,
    agentKind: "copilot",
    config: { model: "gpt-5.4" },
    status: "working",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: now,
    updatedAt: now,
  };
}

/** Alternating prompts and replies of varied height, oldest first. */
function makeItems(prefix: string, turns: number): RuntimeChatItem[] {
  return Array.from({ length: turns }, (_, turn): RuntimeChatItem[] => [
    {
      id: `${prefix}-prompt-${turn}`,
      type: "user_message",
      state: "completed",
      streams: {},
      payload: { content: [{ kind: "text", text: `${prefix} question ${turn}.` }] },
    },
    {
      id: `${prefix}-reply-${turn}`,
      type: "assistant_message",
      state: "completed",
      streams: {
        assistant_text: Array.from(
          { length: 1 + ((turn * 7) % 6) },
          (__, line) => `${prefix} answer ${turn}, paragraph ${line}.`,
        ).join("\n\n"),
      },
    },
  ]).flat();
}

function seed(threadId: string, items: readonly RuntimeChatItem[]) {
  useAppStore.setState((state) => ({
    runtimeItemIdsByThread: {
      ...state.runtimeItemIdsByThread,
      [threadId]: items.map((item) => item.id),
    },
    runtimeItemsByIdByThread: {
      ...state.runtimeItemsByIdByThread,
      [threadId]: Object.fromEntries(items.map((item) => [item.id, item])),
    },
  }));
}

function prependOlder(threadId: string, items: readonly RuntimeChatItem[]) {
  const state = useAppStore.getState();
  const current = state.runtimeItemIdsByThread[threadId]!.map(
    (id) => state.runtimeItemsByIdByThread[threadId]![id]!,
  );
  seed(threadId, [...items, ...current]);
}

function startReply(threadId: string, itemId = LIVE_REPLY) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId,
    itemType: "assistant_message",
  });
}

function streamReply(threadId: string, delta: string, itemId = LIVE_REPLY) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "content.delta",
    threadId,
    itemId,
    stream: "assistant_text",
    delta,
  });
}

function sendPrompt(threadId: string, itemId: string, text: string) {
  useAppStore.getState().requestChatScrollToPrompt(threadId);
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId,
    itemType: "user_message",
    payload: { content: [{ kind: "text", text }] },
  });
}

function Pane({ thread, height = PANE_HEIGHT }: { thread: Thread; height?: number }) {
  return (
    <AppProvider>
      <div style={{ height, width: 720 }}>
        <ChatPane thread={thread} />
      </div>
    </AppProvider>
  );
}

function scrollerOf(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>("[data-poracode-chat-scroller]");
  if (!element) throw new Error("missing transcript scroller");
  return element;
}

async function openPane(thread: Thread) {
  const view = render(<Pane thread={thread} />);
  const element = await vi.waitFor(() => {
    const found = scrollerOf(view.container);
    expect(found.scrollHeight).toBeGreaterThan(found.clientHeight);
    expect(Math.abs(distanceFromBottom(found))).toBeLessThanOrEqual(1);
    return found;
  });
  // Outlast the thread-open settle window so later assertions see steady state.
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 450)));
  expect(Math.abs(distanceFromBottom(element))).toBeLessThanOrEqual(1);
  return { ...view, element };
}

function prompts(element: HTMLElement): HTMLElement[] {
  return [...element.querySelectorAll<HTMLElement>("[data-user-message]")];
}

function promptWith(element: HTMLElement, text: string): HTMLElement {
  const found = prompts(element).find((node) => node.textContent?.includes(text));
  if (!found) throw new Error(`prompt "${text}" is not rendered`);
  return found;
}

function offsetIn(element: HTMLElement, node: HTMLElement): number {
  return node.getBoundingClientRect().top - element.getBoundingClientRect().top;
}

/** Wheel up like a reader (which releases stick-to-bottom), then land on `top`. */
async function readAt(element: HTMLElement, top: number) {
  await act(async () => {
    element.dispatchEvent(
      new WheelEvent("wheel", { deltaY: top - element.scrollTop, bubbles: true, cancelable: true }),
    );
    element.scrollTop = top;
  });
  await frames();
  // Rows are absolutely positioned, so document order is not reading order.
  const [node] = prompts(element)
    .filter((prompt) => {
      const offset = offsetIn(element, prompt);
      return offset >= 0 && offset < element.clientHeight;
    })
    .sort((left, right) => offsetIn(element, left) - offsetIn(element, right));
  if (!node) throw new Error("no prompt in view");
  const text = node.textContent!;
  return { text, offset: offsetIn(element, node) };
}

/** Space above every prompt except the first one in the transcript (`pt-3`). */
const TURN_GAP = 12;

/** How far the prompt a reader was looking at has moved in the viewport. */
function driftOf(element: HTMLElement, reader: { text: string; offset: number }): number {
  return Math.abs(offsetIn(element, promptWith(element, reader.text)) - reader.offset);
}

beforeEach(async () => {
  await (await browserInput()).page.viewport(1024, 700);
  loadOlder.mockReset().mockResolvedValue(false);
  Object.defineProperty(window, "poracode", {
    configurable: true,
    writable: true,
    value: {
      dbSetState: () => Promise.resolve(),
      dbSyncAll: () => Promise.resolve(),
      setWindowChrome: () => Promise.resolve(),
    },
  });
  useAppStore.setState({
    projects: [
      {
        id: "project-1",
        name: "Repo",
        location: { kind: "posix", path: "/repo" },
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    threads: [makeThread("alpha"), makeThread("beta")],
    runtimeItemIdsByThread: {},
    runtimeItemsByIdByThread: {},
    runtimeHydrationStatus: {},
    chatScrollToPromptRequests: {},
    chatPromptAnchorIds: {},
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "poracode");
});

describe("following a reply", () => {
  it("stays at the bottom through every step of a streamed reply", async () => {
    const thread = makeThread("alpha");
    seed("alpha", makeItems("alpha", 60));
    const { element } = await openPane(thread);
    const start = element.scrollHeight;

    act(() => startReply("alpha"));
    for (let step = 0; step < 25; step += 1) {
      act(() => streamReply("alpha", `Streamed line ${step}.\n\n`));
      await frames(3);
      expect(Math.abs(distanceFromBottom(element))).toBeLessThanOrEqual(1);
    }
    expect(element.scrollHeight).toBeGreaterThan(start + PANE_HEIGHT / 2);
  });

  it("does not move a reader while a reply streams below", async () => {
    const thread = makeThread("alpha");
    seed("alpha", makeItems("alpha", 60));
    const { element } = await openPane(thread);
    const reader = await readAt(element, Math.floor(element.scrollHeight / 2));

    act(() => startReply("alpha"));
    for (let step = 0; step < 20; step += 1) {
      act(() => streamReply("alpha", `Streamed line ${step}.\n\n`));
      await frames(2);
      expect(driftOf(element, reader)).toBeLessThanOrEqual(1);
    }
    expect(distanceFromBottom(element)).toBeGreaterThan(PANE_HEIGHT);
  });

  it("lets a reader wheel away from the bottom in the same frame that rows arrive", async () => {
    seed("alpha", makeItems("alpha", 30));
    const { element } = await openPane(makeThread("alpha"));
    act(() => {
      element.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
      );
      element.scrollTop -= 120;
      startReply("alpha");
      streamReply("alpha", "One paragraph.\n\nAnother paragraph.\n\nA third paragraph.");
    });
    await frames(20);
    expect(distanceFromBottom(element)).toBeGreaterThan(120);
  });

  it("returns to the bottom after rows change while the pane has no height", async () => {
    const thread = makeThread("alpha");
    seed("alpha", makeItems("alpha", 60));
    const { element, rerender } = await openPane(thread);
    rerender(<Pane thread={thread} height={0} />);
    await frames(4);
    act(() => {
      startReply("alpha");
      streamReply("alpha", "Arrived while collapsed.\n\n".repeat(12));
    });
    await frames(4);
    rerender(<Pane thread={thread} />);
    await vi.waitFor(() => expect(Math.abs(distanceFromBottom(element))).toBeLessThanOrEqual(1));
    await frames(10);
    expect(Math.abs(distanceFromBottom(element))).toBeLessThanOrEqual(1);
    expect(element.textContent).toContain("Arrived while collapsed.");
  });

  it("stays at the bottom while the pane is resized", async () => {
    const thread = makeThread("alpha");
    seed("alpha", makeItems("alpha", 60));
    const { element, rerender } = await openPane(thread);
    for (const height of [420, 340, 560, PANE_HEIGHT]) {
      rerender(<Pane thread={thread} height={height} />);
      await frames(6);
      expect(Math.abs(distanceFromBottom(element))).toBeLessThanOrEqual(1);
    }
  });
});

describe("loading older history", () => {
  it("loads one page per visit to the start and keeps the reader's place", async () => {
    const thread = makeThread("alpha");
    seed("alpha", makeItems("alpha", 30));
    let deliverPage = () => {};
    loadOlder.mockImplementation(
      (threadId) =>
        new Promise((resolve) => {
          const items = makeItems(`older${loadOlder.mock.calls.length}`, 20);
          deliverPage = () => {
            act(() => prependOlder(threadId, items));
            resolve(true);
          };
        }),
    );
    const { element } = await openPane(thread);
    expect(loadOlder).not.toHaveBeenCalled();
    // iOS WebKit can apply a relative offset twice during a momentum scroll.
    const relativeScroll = vi.spyOn(Element.prototype, "scrollBy");
    const absoluteScroll = vi.spyOn(element, "scrollTo");

    for (let visit = 1; visit <= 3; visit += 1) {
      const reader = await readAt(element, 0);
      expect(loadOlder).toHaveBeenCalledTimes(visit);
      absoluteScroll.mockClear();
      // Deliver only now, so the reader's place is known before the page lands.
      deliverPage();
      await vi.waitFor(() => expect(element.textContent).toContain(`older${visit} question 19.`));
      await frames(10);
      // The oldest prompt gains its turn gap now that a turn sits above it.
      const moved = offsetIn(element, promptWith(element, reader.text)) - reader.offset;
      expect(Math.abs(moved - TURN_GAP)).toBeLessThanOrEqual(1);
      expect(loadOlder).toHaveBeenCalledTimes(visit);
      expect(absoluteScroll).toHaveBeenCalledWith({ behavior: "auto", top: expect.any(Number) });
      expect(relativeScroll).not.toHaveBeenCalled();
    }
  });

  it("retries a failed page once the reader comes back, not as new rows arrive", async () => {
    seed("alpha", makeItems("alpha", 30));
    const { element } = await openPane(makeThread("alpha"));
    // Near the start, but not at it, where an upward gesture retries by itself.
    await readAt(element, 100);
    expect(loadOlder).toHaveBeenCalledOnce();

    for (let index = 0; index < 5; index += 1) {
      act(() => {
        startReply("alpha", `reply-${index}`);
        streamReply("alpha", `Reply ${index}.`, `reply-${index}`);
      });
      await frames();
    }
    expect(loadOlder).toHaveBeenCalledOnce();

    await readAt(element, element.clientHeight * 2);
    await readAt(element, 100);
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it.each([30, 3])(
    "retries a failed page as the reader keeps scrolling up, %i turns",
    async (turns) => {
      seed("alpha", makeItems("alpha", turns));
      const { element } = await openPane(makeThread("alpha"));
      const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)));
      const dragTo = async (top: number) => {
        // A scrollbar drag fires no wheel, key or touch event.
        await act(async () => void (element.scrollTop = top));
        await settled();
      };
      await dragTo(Math.min(300, element.scrollTop - 20));
      loadOlder.mockClear();
      await dragTo(Math.round(element.scrollTop / 2));
      expect(loadOlder).toHaveBeenCalledOnce();
      await dragTo(0);
      expect(loadOlder).toHaveBeenCalledTimes(2);
    },
  );

  it("loads the older page of a thread barely taller than the pane", async () => {
    const thread = makeThread("alpha");
    // The reader is near both ends of the transcript the whole time.
    seed("alpha", makeItems("alpha", 4));
    const { element } = await openPane(thread);
    expect(element.scrollHeight).toBeLessThan(PANE_HEIGHT * 2);
    await readAt(element, 0);
    await vi.waitFor(() => expect(loadOlder).toHaveBeenCalled());
  });
});

describe("sending a prompt", () => {
  async function openAndSend() {
    const thread = makeThread("alpha");
    seed("alpha", makeItems("alpha", 60));
    const view = await openPane(thread);
    act(() => sendPrompt("alpha", "sent", "The prompt just sent"));
    const prompt = () => promptWith(view.element, "The prompt just sent");
    await vi.waitFor(() => expect(offsetIn(view.element, prompt())).toBeLessThan(20));
    await frames(15);
    const parked = { text: "The prompt just sent", offset: offsetIn(view.element, prompt()) };
    expect(parked.offset).toBeGreaterThanOrEqual(-1);
    return { ...view, thread, promptDrift: () => driftOf(view.element, parked) };
  }

  it("parks the prompt at the top and holds it there while the reply fills in", async () => {
    const { element, promptDrift } = await openAndSend();
    const range = element.scrollHeight;
    act(() => startReply("alpha"));
    for (let step = 0; step < 6; step += 1) {
      act(() => streamReply("alpha", `Reply line ${step}.\n\n`));
      await frames(4);
      expect(promptDrift()).toBeLessThanOrEqual(1);
      // The reply consumes reserved space instead of extending the transcript.
      expect(Math.abs(element.scrollHeight - range)).toBeLessThanOrEqual(1);
    }
  });

  it("leaves no extra scroll range below a short reply", async () => {
    const { element, promptDrift } = await openAndSend();
    act(() => startReply("alpha"));
    act(() => streamReply("alpha", "Done."));
    await frames(10);
    await act(async () => {
      element.scrollTop = element.scrollHeight;
    });
    await frames(6);
    expect(promptDrift()).toBeLessThanOrEqual(1);
  });

  it("holds the prompt at the top while the pane is resized", async () => {
    const { rerender, thread, promptDrift } = await openAndSend();
    for (const height of [420, 560, 380, PANE_HEIGHT]) {
      rerender(<Pane thread={thread} height={height} />);
      await frames(6);
      expect(promptDrift()).toBeLessThanOrEqual(1);
    }
  });

  it("holds the prompt at the top when the status footer comes and goes", async () => {
    const { rerender, thread, promptDrift } = await openAndSend();
    for (const status of ["idle", "working", "idle"] as const) {
      rerender(<Pane thread={{ ...thread, status }} />);
      await frames(6);
      expect(promptDrift()).toBeLessThanOrEqual(1);
    }
  });
});

describe("switching threads", () => {
  it("opens each thread at its own bottom", async () => {
    seed("alpha", makeItems("alpha", 60));
    seed("beta", makeItems("beta", 40));
    const { container, element, rerender } = await openPane(makeThread("alpha"));
    await readAt(element, Math.floor(element.scrollHeight / 2));

    for (const id of ["beta", "alpha", "beta"]) {
      rerender(<Pane thread={makeThread(id)} />);
      await vi.waitFor(() => {
        const current = scrollerOf(container);
        expect(current.textContent).toContain(`${id} answer`);
        expect(Math.abs(distanceFromBottom(current))).toBeLessThanOrEqual(1);
      });
      await frames(10);
      const current = scrollerOf(container);
      expect(Math.abs(distanceFromBottom(current))).toBeLessThanOrEqual(1);
      expect(current.textContent).not.toContain(id === "alpha" ? "beta answer" : "alpha answer");
    }
  });
});
