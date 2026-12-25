import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { useChatFindStore } from "@/renderer/state/chatFindStore";
import { useThreadStickyPromptStore } from "@/renderer/state/threadStickyPromptStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { ThreadHeaderIdentitySlot } from "../ThreadHeaderPromptTitle";
import type { ChatTimelineEntry } from "./chatPaneSelectors";
import { StickyPrompt } from "./StickyPrompt";
import { useVisibleRowRange } from "./useVisibleRowRange";

const THREAD_ID = "thread-1";
const ROW_HEIGHT = 100;

const ENTRIES: ChatTimelineEntry[] = [
  { kind: "item", id: "prompt-1" },
  { kind: "item", id: "reply-1" },
  { kind: "item", id: "prompt-2" },
  { kind: "item", id: "reply-2" },
  { kind: "item", id: "reply-2b" },
];

function message(id: string, type: "user_message" | "assistant_message", text: string) {
  return {
    id,
    type,
    state: "completed",
    payload: { content: [{ kind: "text", text }] },
    streams: {},
  } satisfies RuntimeChatItem;
}

/**
 * A scroller whose rows are stacked ROW_HEIGHT apart. Moving `scrollTop` shifts
 * every row's client rect the way a real scroll would; `setEntries` rebuilds
 * rows after timeline changes.
 */
function createScroller(
  initialEntries: readonly ChatTimelineEntry[] = ENTRIES,
  options?: { viewportRows?: number; initialScrollTop?: number },
) {
  const scroller = document.createElement("div");
  let scrollTop = options?.initialScrollTop ?? 0;
  const viewportRows = options?.viewportRows ?? 2;
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, viewportRows * ROW_HEIGHT);
  const setEntries = (entries: readonly ChatTimelineEntry[]) => {
    scroller.replaceChildren(
      ...entries.map((entry, index) => {
        const row = document.createElement("div");
        row.dataset.chatVirtualRow = "true";
        row.dataset.index = String(index);
        row.dataset.itemId = entry.id;
        row.getBoundingClientRect = () =>
          new DOMRect(0, index * ROW_HEIGHT - scrollTop, 400, ROW_HEIGHT);
        if (entry.id.startsWith("prompt-")) {
          const prompt = document.createElement("div");
          prompt.dataset.userMessage = "true";
          prompt.getBoundingClientRect = row.getBoundingClientRect;
          row.append(prompt);
        }
        return row;
      }),
    );
  };
  setEntries(initialEntries);
  document.body.append(scroller);
  const scrollTo = (next: number) => {
    scrollTop = next;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      vi.runAllTimers();
    });
  };
  return { scroller, scrollTo, setEntries };
}

const HEADER_SWAP_CLASS_SELECTOR =
  ".poracode-header-swap-in-up, .poracode-header-swap-in-down, .poracode-header-swap-out-up, .poracode-header-swap-out-down";

function expectNoHeaderSwap(container: HTMLElement) {
  expect(container.querySelector(HEADER_SWAP_CLASS_SELECTOR)).toBeNull();
}

function renderStickyPrompt(
  scroller: HTMLDivElement,
  props: Partial<Omit<Parameters<typeof StickyPrompt>[0], "visibleRange">> = {},
) {
  const onScrollToEntry = vi.fn<(index: number) => void>();
  const result = render(
    <AppProvider>
      <StickyPromptWithRange
        threadId={THREAD_ID}
        entries={ENTRIES}
        scrollElement={scroller}
        isEnabled
        onScrollToEntry={onScrollToEntry}
        onJumpToPrompt={vi.fn<(itemId: string) => void>()}
        {...props}
      />
    </AppProvider>,
  );
  act(() => {
    vi.runAllTimers();
  });
  return { ...result, onScrollToEntry };
}

/** Supplies the shared range the overlays measure in production. */
function StickyPromptWithRange({
  scrollElement,
  ...rest
}: Omit<Parameters<typeof StickyPrompt>[0], "visibleRange"> & {
  scrollElement: HTMLDivElement | null;
}) {
  const visibleRange = useVisibleRowRange(scrollElement, rest.entries);
  return <StickyPrompt {...rest} visibleRange={visibleRange} />;
}

function publishedPrompt(threadId = THREAD_ID) {
  return useThreadStickyPromptStore.getState().entries[threadId]?.prompt ?? null;
}

describe("StickyPrompt", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    useChatFindStore.setState({ activeThreadId: null });
    useThreadStickyPromptStore.setState({ entries: {} });
    useAppStore.setState({
      runtimeItemsByIdByThread: {
        [THREAD_ID]: {
          "prompt-1": message("prompt-1", "user_message", "First question"),
          "reply-1": message("reply-1", "assistant_message", "First answer"),
          "prompt-2": message("prompt-2", "user_message", "Second\nquestion"),
          "reply-2": message("reply-2", "assistant_message", "Second answer"),
          "reply-2b": message("reply-2b", "assistant_message", "More"),
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useThreadStickyPromptStore.setState({ entries: {} });
    document.body.innerHTML = "";
  });

  it("renders no floating transcript overlay, keeps the prior prompt across a later prompt, and clears only back at the top", () => {
    const { scroller, scrollTo } = createScroller();
    renderStickyPrompt(scroller);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(publishedPrompt()).toBeNull();

    scrollTo(2 * ROW_HEIGHT - 12);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(publishedPrompt()).toMatchObject({
      itemId: "prompt-1",
      preview: "First question",
      promptNumber: 1,
      totalPrompts: 2,
    });

    // Crossing prompt-2 at the top of the viewport must keep prompt-1 instead
    // of flashing null/thread title between prompts.
    scrollTo(2 * ROW_HEIGHT);
    expect(publishedPrompt()).toMatchObject({
      itemId: "prompt-1",
      preview: "First question",
      promptNumber: 1,
      totalPrompts: 2,
    });

    scrollTo(3 * ROW_HEIGHT);
    expect(publishedPrompt()).toMatchObject({
      itemId: "prompt-2",
      preview: "Second question",
      promptNumber: 2,
      totalPrompts: 2,
    });

    scrollTo(0);
    expect(publishedPrompt()).toBeNull();
  });

  it("publishes the scrolled-past prompt with its index and scrolls to it when invoked", () => {
    const { scroller, scrollTo } = createScroller();
    const { onScrollToEntry } = renderStickyPrompt(scroller);

    scrollTo(ROW_HEIGHT);
    expect(publishedPrompt()).toMatchObject({
      itemId: "prompt-1",
      preview: "First question",
      copyText: "First question",
      promptNumber: 1,
      totalPrompts: 2,
    });

    scrollTo(3 * ROW_HEIGHT);
    const second = publishedPrompt();
    expect(second).toMatchObject({
      itemId: "prompt-2",
      preview: "Second question",
      copyText: "Second\nquestion",
      promptNumber: 2,
      totalPrompts: 2,
    });

    second!.onScrollToPrompt();
    expect(onScrollToEntry).toHaveBeenCalledWith(2);
  });

  it("publishes inline skill chips so the header renders the prompt chip", () => {
    useAppStore.setState({
      runtimeItemsByIdByThread: {
        [THREAD_ID]: {
          ...useAppStore.getState().runtimeItemsByIdByThread[THREAD_ID]!,
          "prompt-1": {
            ...message("prompt-1", "user_message", ""),
            payload: {
              content: [
                {
                  kind: "skill",
                  name: "finalize",
                  invocation: "$finalize",
                  provider: "fixture",
                  scope: "project",
                },
                { kind: "text", text: "  the\n release" },
              ],
            },
          },
        },
      },
    });
    const { scroller, scrollTo } = createScroller();
    renderStickyPrompt(scroller);
    scrollTo(ROW_HEIGHT);

    const published = publishedPrompt();
    expect(published?.preview).toBe("$finalize the release");
    expect(published?.copyText).toBe("$finalize  the\n release");
    expect(published?.pieces).toMatchObject([
      { kind: "chip", chip: { kind: "skill", name: "finalize" } },
      { kind: "text", text: " the release" },
    ]);
  });

  it("sets copyText to null for attachment-only prompts while keeping the filename preview", () => {
    useAppStore.setState({
      runtimeItemsByIdByThread: {
        [THREAD_ID]: {
          ...useAppStore.getState().runtimeItemsByIdByThread[THREAD_ID]!,
          "prompt-1": {
            ...message("prompt-1", "user_message", ""),
            payload: {
              content: [
                {
                  kind: "image",
                  source: "attachment",
                  path: "/tmp/shot.png",
                  name: "shot.png",
                },
              ],
            },
          },
        },
      },
    });
    const { scroller, scrollTo } = createScroller();
    renderStickyPrompt(scroller);
    scrollTo(ROW_HEIGHT);

    expect(publishedPrompt()).toMatchObject({
      itemId: "prompt-1",
      preview: "shot.png",
      copyText: null,
    });
  });

  it("omits prompt ordinals when the thread has only one prompt", () => {
    const singleTurnEntries = ENTRIES.slice(0, 2);
    const { scroller, scrollTo } = createScroller(singleTurnEntries);
    renderStickyPrompt(scroller, { entries: singleTurnEntries });

    scrollTo(ROW_HEIGHT);
    expect(publishedPrompt()).toMatchObject({
      itemId: "prompt-1",
      preview: "First question",
      promptNumber: null,
      totalPrompts: null,
    });
  });

  it("clears while Find in chat is open for the thread and restores when closed", () => {
    const { scroller, scrollTo } = createScroller();
    renderStickyPrompt(scroller);
    scrollTo(3 * ROW_HEIGHT);
    expect(publishedPrompt()?.itemId).toBe("prompt-2");

    act(() => useChatFindStore.setState({ activeThreadId: THREAD_ID }));
    expect(publishedPrompt()).toBeNull();

    act(() => useChatFindStore.setState({ activeThreadId: null }));
    expect(publishedPrompt()?.itemId).toBe("prompt-2");
  });

  it("stays unpublished until the transcript finishes its initial scroll", () => {
    const { scroller, scrollTo } = createScroller();
    renderStickyPrompt(scroller, { isEnabled: false });
    scrollTo(3 * ROW_HEIGHT);
    expect(publishedPrompt()).toBeNull();
  });

  it("clears its store entry on unmount without clobbering a newer owner", () => {
    const { scroller, scrollTo } = createScroller();
    const { unmount } = renderStickyPrompt(scroller);
    scrollTo(ROW_HEIGHT);
    expect(publishedPrompt()?.itemId).toBe("prompt-1");

    unmount();
    expect(publishedPrompt()).toBeNull();

    const newerOwner = Symbol("newer-pane");
    const newerPrompt = {
      itemId: "prompt-2",
      preview: "Newer pane prompt",
      pieces: [],
      promptNumber: 2,
      totalPrompts: 2,
      onScrollToPrompt: vi.fn<() => void>(),
    };
    const second = createScroller();
    const { unmount: unmountSecond } = renderStickyPrompt(second.scroller);
    second.scrollTo(ROW_HEIGHT);
    useThreadStickyPromptStore.getState().setPrompt(THREAD_ID, newerOwner, newerPrompt);
    unmountSecond();
    expect(publishedPrompt()).toBe(newerPrompt);
  });

  it("preserves onScrollToPrompt when rerendered cleanly from one thread to another", () => {
    const scroller1 = createScroller();
    const entries2: ChatTimelineEntry[] = [
      { kind: "item", id: "t2-prompt-1" },
      { kind: "item", id: "t2-reply-1" },
    ];
    useAppStore.setState((state) => ({
      runtimeItemsByIdByThread: {
        ...state.runtimeItemsByIdByThread,
        "thread-2": {
          "t2-prompt-1": message("t2-prompt-1", "user_message", "Thread two prompt"),
          "t2-reply-1": message("t2-reply-1", "assistant_message", "Thread two reply"),
        },
      },
    }));
    const onScrollToEntry = vi.fn<(index: number) => void>();
    const { rerender } = renderStickyPrompt(scroller1.scroller, {
      threadId: THREAD_ID,
      entries: ENTRIES,
      onScrollToEntry,
    });
    scroller1.scrollTo(ROW_HEIGHT);
    expect(publishedPrompt(THREAD_ID)?.itemId).toBe("prompt-1");

    const scroller2 = createScroller(entries2);
    rerender(
      <AppProvider>
        <StickyPromptWithRange
          threadId="thread-2"
          entries={entries2}
          scrollElement={scroller2.scroller}
          isEnabled
          onScrollToEntry={onScrollToEntry}
          onJumpToPrompt={vi.fn<(itemId: string) => void>()}
        />
      </AppProvider>,
    );
    scroller2.scrollTo(ROW_HEIGHT);

    const published2 = publishedPrompt("thread-2");
    expect(published2?.itemId).toBe("t2-prompt-1");
    expect(publishedPrompt(THREAD_ID)).toBeNull();
    published2!.onScrollToPrompt();
    expect(onScrollToEntry).toHaveBeenCalledWith(0);
  });

  it("does not publish or clear another owner's prompt when publishStickyPrompt is false", () => {
    const headerOwner = Symbol("header-pane");
    const headerPrompt = {
      itemId: "header-p1",
      preview: "Main pane prompt",
      pieces: [],
      promptNumber: 1,
      totalPrompts: 2,
      onScrollToPrompt: vi.fn<() => void>(),
    };
    useThreadStickyPromptStore.getState().setPrompt(THREAD_ID, headerOwner, headerPrompt);

    const { scroller, scrollTo } = createScroller();
    const { unmount } = renderStickyPrompt(scroller, { publishStickyPrompt: false });
    scrollTo(ROW_HEIGHT);
    expect(publishedPrompt()).toBe(headerPrompt);

    unmount();
    expect(publishedPrompt()).toBe(headerPrompt);
  });

  it("publishes initial scrolled prompt without swap animation, then animates subsequent live scroll changes and resets on thread switch", () => {
    const entries2: ChatTimelineEntry[] = [
      { kind: "item", id: "t2-prompt-1" },
      { kind: "item", id: "t2-reply-1" },
    ];
    useAppStore.setState((state) => ({
      runtimeItemsByIdByThread: {
        ...state.runtimeItemsByIdByThread,
        "thread-2": {
          "t2-prompt-1": message("t2-prompt-1", "user_message", "Thread two prompt"),
          "t2-reply-1": message("t2-reply-1", "assistant_message", "Thread two reply"),
        },
      },
    }));

    const { scroller, scrollTo } = createScroller();
    // Pre-scrolled before initial settle: must not publish while disabled, and first publish on enable skips animation.
    const { rerender } = renderStickyPrompt(scroller, { isEnabled: false });
    scrollTo(ROW_HEIGHT);
    expect(useThreadStickyPromptStore.getState().entries[THREAD_ID]).toBeUndefined();

    rerender(
      <AppProvider>
        <StickyPromptWithRange
          threadId={THREAD_ID}
          entries={ENTRIES}
          scrollElement={scroller}
          isEnabled
          onScrollToEntry={vi.fn<(index: number) => void>()}
          onJumpToPrompt={vi.fn<(itemId: string) => void>()}
        />
      </AppProvider>,
    );
    act(() => {
      vi.runAllTimers();
    });
    expect(useThreadStickyPromptStore.getState().entries[THREAD_ID]).toMatchObject({
      animate: false,
      prompt: { itemId: "prompt-1" },
    });

    // Subsequent live scroll on the same settled thread animates.
    scrollTo(3 * ROW_HEIGHT);
    expect(useThreadStickyPromptStore.getState().entries[THREAD_ID]).toMatchObject({
      animate: true,
      prompt: { itemId: "prompt-2" },
    });

    // Switching to another already-scrolled thread starts unsettled and skips animation again.
    const scroller2 = createScroller(entries2);
    scroller2.scrollTo(ROW_HEIGHT);
    rerender(
      <AppProvider>
        <StickyPromptWithRange
          threadId="thread-2"
          entries={entries2}
          scrollElement={scroller2.scroller}
          isEnabled
          onScrollToEntry={vi.fn<(index: number) => void>()}
          onJumpToPrompt={vi.fn<(itemId: string) => void>()}
        />
      </AppProvider>,
    );
    act(() => {
      vi.runAllTimers();
    });
    expect(useThreadStickyPromptStore.getState().entries["thread-2"]).toMatchObject({
      animate: false,
      prompt: { itemId: "t2-prompt-1" },
    });
  });

  it("marks settlement at scroll top so scrolling down afterwards animates", () => {
    const { scroller, scrollTo } = createScroller();
    renderStickyPrompt(scroller);
    expect(useThreadStickyPromptStore.getState().entries[THREAD_ID]).toBeUndefined();

    scrollTo(ROW_HEIGHT);
    expect(useThreadStickyPromptStore.getState().entries[THREAD_ID]).toMatchObject({
      animate: true,
      prompt: { itemId: "prompt-1" },
    });
  });

  it("does not clear or re-animate the header prompt on follow-up tool grouping or ephemeral tail removal", () => {
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"],
    });
    const thread: Thread = {
      id: THREAD_ID,
      projectId: "project-1",
      title: "Old previews missing on remote thread",
      agentKind: "claude",
      config: { model: "claude/opus" },
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-08-15T00:00:00.000Z",
      updatedAt: "2026-08-15T00:00:00.000Z",
    };
    const initialEntries: ChatTimelineEntry[] = [
      { kind: "item", id: "prompt-1" },
      { kind: "item", id: "reply-1" },
      { kind: "item", id: "prompt-2" },
      { kind: "item", id: "cmd-1" },
    ];
    useAppStore.setState({
      runtimeItemsByIdByThread: {
        [THREAD_ID]: {
          "prompt-1": message("prompt-1", "user_message", "First question"),
          "reply-1": message("reply-1", "assistant_message", "First answer"),
          "prompt-2": message("prompt-2", "user_message", "try"),
          "cmd-1": {
            id: "cmd-1",
            type: "command_execution",
            state: "completed",
            payload: {},
            streams: {},
          },
          "cmd-2": {
            id: "cmd-2",
            type: "command_execution",
            state: "completed",
            payload: {},
            streams: {},
          },
          "ephemeral-tail": message("ephemeral-tail", "assistant_message", ""),
        },
      },
    });

    const { scroller, setEntries } = createScroller(initialEntries, {
      viewportRows: 3,
      initialScrollTop: 2 * ROW_HEIGHT,
    });
    const onScrollToEntry = vi.fn<(index: number) => void>();

    const renderTree = (entries: readonly ChatTimelineEntry[]) => (
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={thread}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={undefined}
          renaming={false}
          onFinishRename={vi.fn<() => void>()}
        />
        <StickyPromptWithRange
          threadId={THREAD_ID}
          entries={entries}
          scrollElement={scroller}
          isEnabled
          onScrollToEntry={onScrollToEntry}
          onJumpToPrompt={vi.fn<(itemId: string) => void>()}
        />
      </AppProvider>
    );

    const view = render(renderTree(initialEntries));
    act(() => {
      vi.runAllTimers();
    });
    expect(publishedPrompt()?.itemId).toBe("prompt-1");
    expectNoHeaderSwap(view.container);

    // Follow-up turn starts a second command, merging cmd-1 into a tool_call_group.
    const groupedEntries: ChatTimelineEntry[] = [
      { kind: "item", id: "prompt-1" },
      { kind: "item", id: "reply-1" },
      { kind: "item", id: "prompt-2" },
      { kind: "tool_call_group", id: "tool-call-group:cmd-1", itemIds: ["cmd-1", "cmd-2"] },
    ];
    setEntries(groupedEntries);
    view.rerender(renderTree(groupedEntries));
    // Must stay published and quiet even before the next rAF measurement.
    expect(publishedPrompt()?.itemId).toBe("prompt-1");
    expectNoHeaderSwap(view.container);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(publishedPrompt()?.itemId).toBe("prompt-1");
    expectNoHeaderSwap(view.container);

    // Append an ephemeral trailing row (e.g. empty reasoning/assistant message) and then drop it
    // while prepending an older entry; the header stays quiet and clicking scrolls to the shifted index.
    const withEphemeral: ChatTimelineEntry[] = [
      ...groupedEntries,
      { kind: "item", id: "ephemeral-tail" },
    ];
    setEntries(withEphemeral);
    view.rerender(renderTree(withEphemeral));
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    const prependedAfterDrop: ChatTimelineEntry[] = [
      { kind: "item", id: "older-reply" },
      ...groupedEntries,
    ];
    setEntries(prependedAfterDrop);
    view.rerender(renderTree(prependedAfterDrop));
    expect(publishedPrompt()?.itemId).toBe("prompt-1");
    expectNoHeaderSwap(view.container);
    publishedPrompt()!.onScrollToPrompt();
    expect(onScrollToEntry).toHaveBeenCalledWith(1);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(publishedPrompt()?.itemId).toBe("prompt-1");
    expectNoHeaderSwap(view.container);

    // Clearing the entire timeline still clears the sticky prompt immediately.
    setEntries([]);
    view.rerender(renderTree([]));
    expect(publishedPrompt()).toBeNull();
  });
});
