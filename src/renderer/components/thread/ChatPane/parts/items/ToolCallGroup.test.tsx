import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Disclosure } from "@heroui/react";
import { Pencil, Terminal as TerminalIcon } from "lucide-react";
import { AppProvider } from "@/renderer/components/ui/provider";
import { DeferredItemMarkdownInner } from "@/renderer/deferredFeatures";
import { useAppStore } from "@/renderer/state/appStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { ToolCallGroup } from "./ToolCallGroup";
import { ToolCallGroupSummary } from "./ToolCallGroupSummary";
import { MAX_COMMAND_OUTPUT_CHARS } from "./CommandOutputViewport";
import { byTextContent } from "@/renderer/testUtils/text";
import { acquireHistoryItemDetails } from "@/renderer/state/historyItemDetails";
import { ChatPaneActionsContext } from "../../chatPaneActionsContext";
import * as toolCallEntrance from "./toolCallEntrance";
import * as groupSummary from "./GroupSummarySection";
import * as toolCallCategorization from "./toolCallCategorization";
import type { GroupSection } from "./toolCallCategorization";

vi.mock("@/renderer/state/historyItemDetails", () => ({
  acquireHistoryItemDetails: vi.fn<typeof acquireHistoryItemDetails>(),
}));

describe("ToolCallGroup", () => {
  beforeAll(async () => {
    await DeferredItemMarkdownInner.preload();
  });

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeRequestsByThread: {},
      runtimeStructuralVersionByThread: {},
    });
  });

  it("renders only the last 8 rows when collapsed and reveals the rest via Show all", () => {
    const threadId = "thread-1";
    const items = Array.from({ length: 10 }, (_, index) =>
      makeToolItem(`tool-${index + 1}`, `Read file ${index + 1}`),
    );
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    const viewport = getViewport(view.container);
    // viewport -> sliding-window wrapper -> disclosure body
    const body = viewport.parentElement?.parentElement;
    if (!body) throw new Error("missing tool group body");
    const showAll = screen.getByRole("button", { name: "Show all" });

    expect(screen.queryByText("Read file 1")).not.toBeInTheDocument();
    expect(screen.queryByText("Read file 2")).not.toBeInTheDocument();
    expect(screen.getByText("Read file 3")).toBeInTheDocument();
    expect(screen.getByText("Read file 10")).toBeInTheDocument();
    expect(viewport.className).not.toContain("overflow-y-auto");
    expect(viewport).toHaveClass("gap-0.5");
    expect(body).toHaveClass("border-l", "border-dashed");
    expect(body).toHaveClass("ml-1.5", "pl-2.5");
    expect(body).not.toHaveClass("border-t");
    expect(showAll.parentElement).toHaveClass("justify-start");
    expect(showAll).toHaveClass("-ml-1");

    fireEvent.click(showAll);

    expect(screen.getByText("Read file 1")).toBeInTheDocument();
    expect(screen.getByText("Read file 10")).toBeInTheDocument();
    expect(viewport.className).toContain("overflow-y-auto");
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "Show less" }));

    expect(screen.queryByText("Read file 1")).not.toBeInTheDocument();
    expect(screen.getByText("Read file 10")).toBeInTheDocument();
    expect(viewport.className).not.toContain("overflow-y-auto");
  });

  it("mounts only open tool bodies and preserves them through Show all", () => {
    const threadId = "thread-1";
    const items = Array.from({ length: 10 }, (_, index) => ({
      ...makeCommandItem(`tool-${index}`, `echo result-${index}`),
      streams: { command_output: `Output ${index}` },
    }));
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    const viewport = getViewport(view.container);
    const trigger = screen.getByRole("button", { name: /echo result-9/ });
    const panelId = trigger.getAttribute("aria-controls")!;
    expect(document.getElementById(panelId)).toHaveAttribute("aria-hidden", "true");
    expect(viewport.querySelectorAll('[data-slot="disclosure-body"]')).toHaveLength(0);

    fireEvent.click(trigger);
    expect(document.getElementById(panelId)).toHaveTextContent("Output 9");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(viewport.querySelectorAll('[data-slot="disclosure-body"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: /echo result-9/ })).toBe(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(panelId)).toHaveTextContent("Output 9");

    fireEvent.click(trigger);
    expect(document.getElementById(panelId)).toHaveAttribute("aria-hidden", "true");
    expect(viewport.querySelectorAll('[data-slot="disclosure-body"]')).toHaveLength(0);
    act(() =>
      useAppStore.getState().applyRuntimeEvent(threadId, {
        type: "content.delta",
        threadId,
        itemId: "tool-9",
        stream: "command_output",
        delta: " updated",
      }),
    );
    fireEvent.click(trigger);
    expect(document.getElementById(panelId)).toHaveTextContent("Output 9 updated");
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("does not mount child rows while collapsed and mounts them once expanded", () => {
    const threadId = "thread-1";
    const items = [
      makeToolItem("tool-1", "Read file one"),
      makeToolItem("tool-2", "Read file two"),
    ];
    seedThread(threadId, items);

    // isLive=false → the group starts collapsed. React Aria keeps the panel
    // mounted-but-hidden, so this asserts the `isExpanded` gate actually skips
    // rendering the heavy child rows (not just hiding them).
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );

    // Header still derives from the summary while collapsed.
    expect(screen.getByText(byTextContent("2 views"))).toHaveClass("[word-spacing:-0.25em]");
    // No child row content and no viewport container are mounted.
    expect(view.container.querySelector(".poracode-tool-call-group-viewport")).toBeNull();
    expect(screen.queryByText("Read file one")).not.toBeInTheDocument();
    expect(screen.queryByText("Read file two")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /2 views/i }));

    // Expanded: child rows mount.
    expect(view.container.querySelector(".poracode-tool-call-group-viewport")).not.toBeNull();
    expect(screen.getByText("Read file one")).toBeInTheDocument();
    expect(screen.getByText("Read file two")).toBeInTheDocument();
  });

  it("renders only the changed row when output streams into an expanded group", () => {
    const threadId = "thread-1";
    const items = Array.from({ length: 32 }, (_, index) =>
      makeCommandItem(`tool-${index}`, `echo result-${index}`),
    );
    seedThread(threadId, items);
    const enterRow = vi.spyOn(toolCallEntrance, "ToolCallEnterRow");
    const summary = vi.spyOn(groupSummary, "GroupSummarySection");
    try {
      const view = renderToolCallGroup(
        threadId,
        items.map((item) => item.id),
      );
      fireEvent.click(screen.getByRole("button", { name: "Show all" }));
      expect(getViewport(view.container).children).toHaveLength(32);
      enterRow.mockClear();
      summary.mockClear();
      act(() =>
        useAppStore.getState().applyRuntimeEvent(threadId, {
          type: "content.delta",
          threadId,
          itemId: "tool-31",
          stream: "command_output",
          delta: "new output",
        }),
      );
      expect(enterRow).toHaveBeenCalledOnce();
      expect(summary).not.toHaveBeenCalled();
      expect(enterRow.mock.calls[0]?.[0].item.id).toBe("tool-31");
      expect(
        useAppStore.getState().runtimeItemsByIdByThread[threadId]?.["tool-31"]?.streams
          .command_output,
      ).toBe("new output");
      expect(getViewport(view.container).children).toHaveLength(32);
    } finally {
      enterRow.mockRestore();
      summary.mockRestore();
    }
  });

  it("keeps grouped reasoning current when only its stream changes", () => {
    const threadId = "thread-1";
    const items = [
      makeCommandItem("command", "git status"),
      makeReasoningItem("thought", "Before"),
    ];
    seedThread(threadId, items);
    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    act(() =>
      useAppStore.getState().applyRuntimeEvent(threadId, {
        type: "content.delta",
        threadId,
        itemId: "thought",
        stream: "reasoning_text",
        delta: " after",
      }),
    );
    expect(screen.getByText("Before after")).toBeVisible();
  });

  it("keeps streamed bodies out of retained group structure while rows read them", () => {
    const threadId = "thread-1";
    const output = "large output\n".repeat(1_000);
    const item = {
      ...makeCommandItem("command", "git status"),
      streams: { command_output: output },
    };
    seedThread(threadId, [item]);
    const summarize = vi.spyOn(toolCallCategorization, "summarizeToolCalls");
    const enterRow = vi.spyOn(toolCallEntrance, "ToolCallEnterRow");
    try {
      renderToolCallGroup(threadId, [item.id]);
      expect(summarize).toHaveBeenCalled();
      for (const [items] of summarize.mock.calls) {
        expect(items.every((entry) => Object.keys(entry.streams).length === 0)).toBe(true);
      }
      expect(
        enterRow.mock.calls.some(([props]) => props.item.streams.command_output === output),
      ).toBe(true);
      expect(
        useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[item.id]?.streams
          .command_output,
      ).toBe(output);
    } finally {
      summarize.mockRestore();
      enterRow.mockRestore();
    }
  });

  it("updates the group header when a tool payload changes category", () => {
    const threadId = "thread-1";
    const items = [makeToolItem("read", "Read file"), makeToolItem("search", "Grep")];
    seedThread(threadId, items);
    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    act(() =>
      useAppStore.getState().applyRuntimeEvent(threadId, {
        type: "item.updated",
        threadId,
        itemId: "search",
        payload: { name: "Read file", status: "success" },
      }),
    );
    expect(screen.getByRole("button", { name: /2 views/i })).toBeVisible();
  });

  it("keeps streamed output current inside an expanded same-file group", async () => {
    const threadId = "thread-1";
    const items: RuntimeChatItem[] = [0, 1].map((index) => ({
      id: `edit-${index}`,
      type: "file_change",
      state: "completed",
      payload: { path: "src/foo.ts", changeKind: "edit" },
      streams: { file_change_output: index === 0 ? "Before" : "Second edit" },
    }));
    seedThread(threadId, items);
    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    expandGroup(/2 edits:/i);
    act(() =>
      useAppStore.getState().applyRuntimeEvent(threadId, {
        type: "content.delta",
        threadId,
        itemId: "edit-0",
        stream: "file_change_output",
        delta: " after",
      }),
    );
    await waitFor(() => expect(document.body).toHaveTextContent("Before after"));
  });

  it("requests row remeasurement after the collapsed layout commits", () => {
    const threadId = "thread-1";
    const items = [makeToolItem("tool-1", "Read file one")];
    seedThread(threadId, items);
    let container: HTMLElement | null = null;
    const onHeightChange = vi.fn<() => void>(() => {
      expect(container?.querySelector(".poracode-tool-call-group-viewport")).toBeNull();
    });
    const beginVirtualizerLayoutChange = vi.fn<() => void>();
    const view = renderToolCallGroup(
      threadId,
      [items[0]!.id],
      true,
      onHeightChange,
      beginVirtualizerLayoutChange,
    );
    container = view.container;

    fireEvent.click(screen.getByRole("button", { name: /1 view/i }));

    expect(beginVirtualizerLayoutChange).toHaveBeenCalledOnce();
    expect(beginVirtualizerLayoutChange.mock.invocationCallOrder[0]!).toBeLessThan(
      onHeightChange.mock.invocationCallOrder[0]!,
    );
    expect(onHeightChange).toHaveBeenCalledOnce();
  });

  it("remeasures after every explicit expand and collapse commit", () => {
    const threadId = "thread-1";
    const items = [makeToolItem("tool-1", "Read file one")];
    seedThread(threadId, items);
    let container: HTMLElement | null = null;
    const committedLayouts: boolean[] = [];
    const onHeightChange = vi.fn<() => void>(() => {
      committedLayouts.push(
        container?.querySelector(".poracode-tool-call-group-viewport") !== null,
      );
    });
    const beginVirtualizerLayoutChange = vi.fn<() => void>();
    const view = renderToolCallGroup(
      threadId,
      [items[0]!.id],
      false,
      onHeightChange,
      beginVirtualizerLayoutChange,
    );
    container = view.container;
    const trigger = screen.getByRole("button", { name: /1 view/i });

    fireEvent.click(trigger);
    fireEvent.click(trigger);
    fireEvent.click(trigger);

    expect(committedLayouts).toEqual([true, false, true]);
    expect(onHeightChange).toHaveBeenCalledTimes(3);
    expect(beginVirtualizerLayoutChange).toHaveBeenCalledTimes(3);
    for (let index = 0; index < 3; index += 1) {
      expect(beginVirtualizerLayoutChange.mock.invocationCallOrder[index]!).toBeLessThan(
        onHeightChange.mock.invocationCallOrder[index]!,
      );
    }
  });

  it("remeasures after Show all and Show less commit their row sets", () => {
    const threadId = "thread-1";
    const items = Array.from({ length: 10 }, (_, index) =>
      makeToolItem(`tool-${index + 1}`, `Read file ${index + 1}`),
    );
    seedThread(threadId, items);
    const committedFirstRows: boolean[] = [];
    const onHeightChange = vi.fn<() => void>(() => {
      committedFirstRows.push(screen.queryByText("Read file 1") !== null);
    });
    const beginVirtualizerLayoutChange = vi.fn<() => void>();
    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      true,
      onHeightChange,
      beginVirtualizerLayoutChange,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));

    expect(committedFirstRows).toEqual([true, false]);
    expect(onHeightChange).toHaveBeenCalledTimes(2);
    expect(beginVirtualizerLayoutChange).toHaveBeenCalledTimes(2);
    for (let index = 0; index < 2; index += 1) {
      expect(beginVirtualizerLayoutChange.mock.invocationCallOrder[index]!).toBeLessThan(
        onHeightChange.mock.invocationCallOrder[index]!,
      );
    }
  });

  it("auto-collapses and remeasures when it stops being the live tail", () => {
    const threadId = "thread-1";
    const items = [makeToolItem("tool-1", "Read file one")];
    seedThread(threadId, items);
    let container: HTMLElement | null = null;
    const onHeightChange = vi.fn<() => void>(() => {
      expect(container?.querySelector(".poracode-tool-call-group-viewport")).toBeNull();
    });
    const view = renderToolCallGroup(threadId, [items[0]!.id], true, onHeightChange);
    container = view.container;

    expect(screen.getByText("Read file one")).toBeInTheDocument();

    view.rerender(
      <AppProvider>
        <ToolCallGroup
          threadId={threadId}
          itemIds={[items[0]!.id]}
          isLive={false}
          onHeightChange={onHeightChange}
        />
      </AppProvider>,
    );

    expect(view.container.querySelector(".poracode-tool-call-group-viewport")).toBeNull();
    expect(screen.queryByText("Read file one")).not.toBeInTheDocument();
    expect(onHeightChange).toHaveBeenCalledOnce();
  });

  it("renders every row inline when the group fits under the cap", () => {
    const threadId = "thread-1";
    const items = Array.from({ length: 6 }, (_, index) =>
      makeToolItem(`tool-${index + 1}`, `Read file ${index + 1}`),
    );
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    const viewport = getViewport(view.container);

    for (let i = 1; i <= 6; i += 1) {
      expect(screen.getByText(`Read file ${i}`)).toBeInTheDocument();
    }
    expect(viewport.className).not.toContain("overflow-y-auto");
    expect(screen.queryByRole("button", { name: "Show all" })).not.toBeInTheDocument();
  });

  it("shows group and inline disclosure chevrons only on desktop hover", () => {
    const threadId = "thread-1";
    const item = {
      ...makeToolItem("tool-1", "Read file"),
      payload: { name: "Read file", status: "success", args: { path: "README.md" } },
    } satisfies RuntimeChatItem;
    seedThread(threadId, [item]);

    const view = renderToolCallGroup(threadId, [item.id]);
    const indicators = view.container.querySelectorAll(".disclosure__indicator");

    expect(indicators).toHaveLength(2);
    for (const indicator of indicators) {
      expect(indicator).toHaveClass(
        "[@media(hover:hover)]:opacity-0",
        "[@media(hover:hover)]:group-hover:opacity-100",
        "[@media(hover:hover)]:group-focus-visible:opacity-100",
      );
      expect(indicator.closest("button")).toHaveClass("group");
    }
  });

  it("colors file-change diff summary counts and hides zero values", () => {
    const threadId = "thread-1";
    const items = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 0 }, "src/bar.ts"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    // Edit-only groups stay collapsed while live — open to inspect per-row diffs.
    expandGroup(/2 edits/i);

    expect(screen.getByText("+4")).toHaveClass("text-success");
    expect(screen.getAllByText("-2")[0]).toHaveClass("text-danger");
    expect(screen.getByText("+5")).toHaveClass("text-success");
    expect(screen.queryByText("-0")).not.toBeInTheDocument();
  });

  it("shows combined diff counts for edits in a mixed group header", () => {
    const threadId = "thread-1";
    const items = [
      makeReasoningItem("reasoning-1", "Planning the edits."),
      makeFileChangeItem("file-1", { added: 4, removed: 2 }, "src/one.ts"),
      makeCommandItem("cmd-1", "pnpm run test"),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }, "src/two.ts"),
      makeFileChangeItem("file-3", { added: 2, removed: 1 }, "src/three.ts"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    const heading = screen.getByRole("button", { name: /3 edits/i });
    expect(within(heading).getByText("+11")).toHaveClass("text-success");
    expect(within(heading).getByText("-6")).toHaveClass("text-danger");
  });

  it("shows diff counts for a single edit in a mixed group header", () => {
    const threadId = "thread-1";
    const items = [
      makeReasoningItem("reasoning-1", "Planning the edit."),
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeCommandItem("cmd-1", "pnpm run test"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    const heading = screen.getByRole("button", { name: /1 edit/i });
    expect(within(heading).getByText("+4")).toHaveClass("text-success");
    expect(within(heading).getByText("-2")).toHaveClass("text-danger");
  });

  it("summarizes same-file edit groups with the file path and total diff", () => {
    const threadId = "thread-1";
    const items = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    const heading = screen.getByRole("button", { name: /2 edits:/i });
    expect(within(heading).getByText("foo.ts")).toBeInTheDocument();
    expect(within(heading).getByText("src")).toBeInTheDocument();
    expect(within(heading).getByText("+9")).toHaveClass("text-success");
    expect(within(heading).getByText("-5")).toHaveClass("text-danger");
  });

  it("does not auto-expand live edit-only groups", () => {
    const threadId = "thread-1";
    const items = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }, "src/a.ts"),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }, "src/b.ts"),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      true,
    );

    // Multi-file edit run: still "2 edits", but never open by itself while live.
    const heading = screen.getByRole("button", { name: /2 edits/i });
    expect(heading).toHaveAttribute("aria-expanded", "false");
    expect(view.container.querySelector(".poracode-tool-call-group-viewport")).toBeNull();
  });

  it("still auto-expands live groups that include non-edit tools", () => {
    const threadId = "thread-1";
    const items = [
      makeToolItem("tool-1", "Read file one"),
      makeFileChangeItem("file-1", { added: 1, removed: 0 }),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      true,
    );

    expect(view.container.querySelector(".poracode-tool-call-group-viewport")).not.toBeNull();
    expect(screen.getByText("Read file one")).toBeInTheDocument();
  });

  it("flattens same-file edit groups into one merged file diff without per-edit rows", async () => {
    const threadId = "thread-1";
    const items = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expandGroup(/2 edits:/i);

    // No nested per-edit disclosure rows — one merged file diff renders directly.
    expect(screen.queryByRole("button", { name: /^Edit:/i })).not.toBeInTheDocument();
    const viewport = getViewport(view.container);
    expect(viewport.querySelectorAll(":scope > div")).toHaveLength(1);
    expect(within(viewport).queryAllByRole("button")).toHaveLength(0);
    await waitFor(() => {
      expect((viewport.textContent?.match(/new/g) ?? []).length).toBeGreaterThanOrEqual(2);
    });
  });

  // One fixture per provider payload shape: Claude (metadata.changes from
  // structuredPatch), Codex (args.changes[]), OpenCode (metadata.changes), and
  // ACP providers like Gemini/Cursor/Copilot (editOldText/editNewText).
  it.each([
    ["claude", makeProviderEditItem("claude")],
    ["codex", makeProviderEditItem("codex")],
    ["opencode", makeProviderEditItem("opencode")],
    ["acp", makeProviderEditItem("acp")],
  ] as const)("flattens same-file edit groups for %s payloads", async (_provider, makeItem) => {
    const threadId = "thread-1";
    const items = [makeItem("edit-1"), makeItem("edit-2")];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expandGroup(/2 edits:/i);
    const viewport = getViewport(view.container);
    expect(viewport.querySelectorAll(":scope > div")).toHaveLength(1);
    expect(within(viewport).queryAllByRole("button")).toHaveLength(0);
    await waitFor(() => {
      expect((viewport.textContent?.match(/const answer = 42;/g) ?? []).length).toBe(2);
    });
  });

  it("renders file-change diffs directly instead of args/result sections", async () => {
    const threadId = "thread-1";
    const item = makeFileChangeItem("file-1");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    // Edit-only groups stay collapsed while live — open the group, then the row.
    expandGroup(/1 edit/i);
    fireEvent.click(screen.getByText("src/foo.ts"));

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/old/);
      expect(document.body).toHaveTextContent(/new/);
    });
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("renders changes-array edits as diffs instead of raw args/result JSON", async () => {
    const threadId = "thread-1";
    const item = makeChangesArrayFileChangeItem("file-changes-array-edit", "edit");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    expandGroup(/1 edit/i);

    const editRow = screen.getByRole("button", { name: /chatPaneSelectors\.ts/i });
    expect(within(editRow).getByText("+3")).toHaveClass("text-success");
    fireEvent.click(editRow);

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/canShareRuntimeToolGroup/);
      expect(document.body).toHaveTextContent(/groupIds\.push/);
    });
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("renders apply_patch tool-call edits with diff counts and rich diff body", async () => {
    const threadId = "thread-1";
    const item = makeApplyPatchToolItem("tool-apply-patch");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    expandGroup(/1 edit/i);

    const editRow = screen.getByRole("button", { name: /toolDisplay\.ts/i });
    expect(within(editRow).getByText("+1")).toHaveClass("text-success");
    expect(within(editRow).getByText("-1")).toHaveClass("text-danger");
    fireEvent.click(editRow);

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/before/);
      expect(document.body).toHaveTextContent(/after/);
    });
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("renders Droid ApplyPatch tool-call edits with diff counts and rich diff body", async () => {
    const threadId = "thread-1";
    const item = makeDroidApplyPatchToolItem("tool-droid-applypatch");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    expandGroup(/1 edit/i);

    const editRow = screen.getByRole("button", { name: /droidFile\.ts/i });
    expect(within(editRow).getByText("+1")).toHaveClass("text-success");
    expect(within(editRow).getByText("-1")).toHaveClass("text-danger");
    fireEvent.click(editRow);

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/old droid/);
      expect(document.body).toHaveTextContent(/new droid/);
    });
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("renders read tool-call results as highlighted file content", async () => {
    const threadId = "thread-1";
    const item = makeReadToolItem("tool-read");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    fireEvent.click(screen.getByText("source.ts"));

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/export const value = 1/);
    });
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("renders Grok structured read results as highlighted file content", async () => {
    const threadId = "thread-1";
    const item = makeGrokReadToolItem("tool-grok-read");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    fireEvent.click(screen.getByText("store.js"));

    const viewport = await waitFor(() => {
      const rich = findRichViewport();
      if (!rich.textContent?.includes("export function subscribe")) {
        throw new Error("read viewport not populated yet");
      }
      return rich;
    });

    expect(viewport.textContent).toContain("let todos = [];");
    expect(viewport.textContent).not.toContain('"type": "ReadFile"');
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("renders changes-array creates as highlighted file content", async () => {
    const threadId = "thread-1";
    const item = makeChangesArrayFileChangeItem("file-changes-array-create", "create");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    expandGroup(/1 edit/i);

    const editRow = screen.getByRole("button", { name: /runtimeToolGrouping\.ts/i });
    expect(within(editRow).getByText("+2")).toHaveClass("text-success");
    fireEvent.click(editRow);

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/const EDIT_TOOL_NAMES/);
      expect(document.body).toHaveTextContent(/export function canShareRuntimeToolGroup/);
    });
    expect(screen.queryByText('"changes"')).not.toBeInTheDocument();
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("uses command intent titles inside grouped command rows", () => {
    const threadId = "thread-1";
    const items = [
      makeCommandItem("cmd-1", "sed -n '1,24p' src/supervisor/runtime.test.ts"),
      makeCommandItem("cmd-2", "find node_modules/.pnpm -maxdepth 4 -type f -name 'vitest.mjs'"),
      makeCommandItem("cmd-3", "git diff -- src/supervisor/runtime.ts"),
      makeCommandItem("cmd-4", "pnpm run test"),
      makeCommandItem("cmd-5", "pnpm install --prod=false"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(document.body).toHaveTextContent("View 1:24 · src/supervisor/runtime.test.ts");
    expect(screen.getByText('Search · "vitest.mjs"')).toBeInTheDocument();
    expect(screen.getByText("Git · git diff -- src/supervisor/runtime.ts")).toBeInTheDocument();
    expect(screen.getByText("Check · pnpm run test")).toBeInTheDocument();
    expect(screen.getByText("Install packages · pnpm install")).toBeInTheDocument();
  });

  it("cleans and syntax-highlights batched Codex sed views", async () => {
    const threadId = "thread-1";
    const item: RuntimeChatItem = {
      ...makeCommandItem(
        "cmd-batched-view",
        `/bin/zsh -lc "sed -n '1,80p' src/shared/settings.ts; sed -n '570,630p' src/shared/settings.ts"`,
      ),
      streams: {
        command_output: 'import { z } from "zod";\nexport const setting = true;\n',
      },
    };
    seedThread(threadId, [item]);

    const view = renderToolCallGroup(threadId, [item.id]);

    expect(screen.queryByText(";src/shared/settings.ts")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("src/shared/settings.ts"));

    await waitFor(() => {
      expect(view.container.querySelector(".lc-shiki")).toBeInTheDocument();
    });
  });

  it("renders only a bounded tail of an oversized command output", () => {
    const threadId = "thread-1";
    const output = `HEAD-OF-OUTPUT\n${"filler line\n".repeat(20_000)}TAIL-OF-OUTPUT`;
    const item: RuntimeChatItem = {
      ...makeCommandItem("cmd-huge-output", `/bin/zsh -lc "sed -n '1,99999p' huge.log"`),
      streams: { command_output: output },
    };
    seedThread(threadId, [item]);

    const view = renderToolCallGroup(threadId, [item.id]);
    fireEvent.click(screen.getByText("huge.log"));

    const rendered = view.container.querySelector("pre")?.textContent ?? "";
    expect(rendered).toContain("TAIL-OF-OUTPUT");
    expect(rendered).not.toContain("HEAD-OF-OUTPUT");
    expect(rendered.length).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_CHARS);
  });

  it("categorizes persisted compacted tool summaries by their labels", () => {
    const threadId = "thread-1";
    const items = [
      makeToolItem("summary-1", "7 commands"),
      makeToolItem("summary-2", "5 commands"),
      makeToolItem("summary-3", "4 edits"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.getByText(byTextContent("2 commands"))).toBeInTheDocument();
    expect(screen.getByText(byTextContent("1 edit"))).toBeInTheDocument();
  });

  it("categorizes ApplyPatch tool calls as edits in the group heading", () => {
    const threadId = "thread-1";
    const items = [
      makeDroidApplyPatchToolItem("droid-patch-1", "src/alpha.ts"),
      makeDroidApplyPatchToolItem("droid-patch-2", "src/beta.ts"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.getByText(byTextContent("2 edits"))).toBeInTheDocument();
  });

  it("renders semantic tool-like item buckets as tool rows", () => {
    const threadId = "thread-1";
    const items = [
      makeSemanticToolItem("mcp-1", "mcp_tool_call", {
        name: "mcp__github__search",
        status: "success",
        args: { query: "deploy" },
      }),
      makeSemanticToolItem("image-1", "image_view", {
        name: "ViewImage",
        status: "success",
        args: { path: "screen.png" },
      }),
      makeSemanticToolItem("dynamic-1", "dynamic_tool_call", {
        name: "ToolSearch",
        status: "success",
        args: { query: "deploy" },
      }),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.getByText("github · search")).toBeInTheDocument();
    expect(screen.getAllByText("screen.png").length).toBeGreaterThan(0);
    expect(screen.getByText("Tool search · deploy")).toBeInTheDocument();
  });

  it("summarizes MCP calls separately from generic tools", () => {
    const threadId = "thread-1";
    const items = [
      makeSemanticToolItem("mcp-1", "mcp_tool_call", {
        name: "wait_for_agent",
        serverId: "crossagents",
        status: "success",
      }),
      makeSemanticToolItem("mcp-2", "mcp_tool_call", {
        name: "wait_for_agent",
        serverId: "crossagents",
        status: "success",
      }),
      makeSemanticToolItem("mcp-3", "mcp_tool_call", {
        name: "wait_for_agent",
        serverId: "crossagents",
        status: "success",
      }),
      makeReasoningItem("reasoning-1", "Testing website build and pnpm config"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.getByText(byTextContent("3 MCPs"))).toBeInTheDocument();
    expect(screen.getByText(byTextContent("1 thought"))).toBeInTheDocument();
    expect(screen.queryByText(byTextContent("3 tools"))).not.toBeInTheDocument();
  });

  it("keeps web searches visible when Codex omits the query", () => {
    const threadId = "thread-1";
    const item = makeWebSearchItem("web-search-1", {
      query: "",
      name: "WebSearch",
      args: { type: "other" },
      status: "success",
    });
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);

    expect(screen.getByText("Web search")).toBeInTheDocument();
  });

  it("animates running tool titles without adding status text", () => {
    const threadId = "thread-1";
    const items: RuntimeChatItem[] = [
      { ...makeToolItem("tool-1", "Read file"), state: "started" },
      { ...makeCommandItem("command-1", "pnpm run test"), state: "started" },
      { ...makeFileChangeItem("file-1"), state: "started" },
      {
        ...makeWebSearchItem("web-search-1", { query: "Poracode", status: "running" }),
        state: "started",
      },
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    // Rows with structured titles shimmer only the stable prefix (a <span>);
    // plain titles shimmer the whole <code>. The path segment must never be
    // part of the shimmer — mutating text under background-clip:text ghosts.
    const animatedTitles = Array.from(view.container.querySelectorAll(".poracode-thinking-text"));
    expect(animatedTitles).toHaveLength(4);
    expect(animatedTitles.map((title) => title.getAttribute("data-poracode-shimmer-text"))).toEqual(
      ["Read file", "Check · pnpm run test", "Edit · ", "Poracode"],
    );
    expect(screen.queryByText("Working")).not.toBeInTheDocument();
    expect(view.container.querySelector(".poracode-pixel-loader")).toBeNull();
  });

  it("shimmers the collapsed header section that still has a running item", () => {
    // A detached background command outlives its turn; once the group stops
    // being the live tail it collapses, and the header is the only surface
    // left to signal the still-running work.
    const threadId = "thread-1";
    const items: RuntimeChatItem[] = [
      makeToolItem("tool-1", "Read file"),
      { ...makeCommandItem("command-1", "node server.js"), state: "started" },
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );

    const animated = Array.from(view.container.querySelectorAll(".poracode-thinking-text"));
    expect(animated.map((el) => el.getAttribute("data-poracode-shimmer-text"))).toEqual([
      "command",
    ]);
    expect(animated[0]!.textContent).toBe("command");
    expect(animated[0]!.closest("code")!.textContent).toBe("1 command");
  });

  it("keeps the collapsed header static when every item completed", () => {
    const threadId = "thread-1";
    const items: RuntimeChatItem[] = [
      makeToolItem("tool-1", "Read file"),
      makeCommandItem("command-1", "node server.js"),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );

    expect(view.container.querySelector(".poracode-thinking-text")).toBeNull();
  });

  it("renders reasoning rows inside the group and counts them in the summary", () => {
    const threadId = "thread-1";
    const items = [
      makeReasoningItem(
        "reasoning-1",
        "Weighing the tradeoffs.\nChoosing the focused change.\nEditing the selector.",
      ),
      makeToolItem("tool-1", "Read file"),
      makeToolItem("tool-2", "Read other file"),
    ];
    seedThread(threadId, items);

    renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.getByText(byTextContent("1 thought"))).toBeInTheDocument();
    expect(screen.getByText(byTextContent("2 views"))).toBeInTheDocument();
    expect(screen.getByText("Thought")).toBeInTheDocument();
    expect(screen.getByText("Read file")).toBeInTheDocument();
    expect(screen.getByText("Read other file")).toBeInTheDocument();
  });

  it("animates only the current thought when older saved thoughts have no completion", () => {
    const threadId = "thread-1";
    const items: RuntimeChatItem[] = [
      { ...makeReasoningItem("old-empty", ""), state: "started" },
      { ...makeReasoningItem("old-text", "Checking the first result"), state: "updated" },
      makeToolItem("tool-1", "Read file"),
      { ...makeReasoningItem("current", ""), state: "started" },
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.getAllByText("Thought")).toHaveLength(2);
    expect(screen.getByText("Thinking")).toBeInTheDocument();
    expect(view.container.querySelectorAll(".poracode-brain-thinking")).toHaveLength(1);
    expect(view.container.querySelectorAll(".poracode-thinking-text")).toHaveLength(1);
    expect(useAppStore.getState().runtimeItemsByIdByThread[threadId]?.["old-empty"]?.state).toBe(
      "started",
    );
  });

  it("stops thought animations after a newer command starts but keeps the command animated", () => {
    const threadId = "thread-1";
    const items: RuntimeChatItem[] = [
      { ...makeReasoningItem("thought", "Checking the result"), state: "updated" },
      { ...makeCommandItem("command", "node server.js"), state: "started" },
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
    expect(screen.getByText("Thought")).toBeInTheDocument();
    expect(view.container.querySelector(".poracode-brain-thinking")).toBeNull();
    expect(view.container.querySelectorAll(".poracode-thinking-text")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /1 command.*1 thought/ }));
    const titles = view.container.querySelectorAll(".poracode-thinking-text");
    expect(titles).toHaveLength(1);
    expect(titles[0]).toHaveAttribute("data-poracode-shimmer-text", "command");
  });

  it.each([false, true])(
    "keeps unfinished thoughts static in an inactive tail (expanded=%s)",
    (isLive) => {
      const threadId = "thread-1";
      const items: RuntimeChatItem[] = [
        makeToolItem("tool-1", "Read file"),
        { ...makeReasoningItem("thought", "Saved unfinished thought"), state: "updated" },
      ];
      seedThread(threadId, items);

      const view = render(
        <AppProvider>
          <ToolCallGroup
            threadId={threadId}
            itemIds={items.map((item) => item.id)}
            isLive={isLive}
          />
        </AppProvider>,
      );

      expect(view.container.querySelector(".poracode-brain-thinking")).toBeNull();
      expect(view.container.querySelector(".poracode-thinking-text")).toBeNull();
    },
  );

  it("merges consecutive same-file edits inside a mixed group into one edit row", () => {
    const threadId = "thread-1";
    const items = [
      makeToolItem("tool-1", "Read file one"),
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    // Mixed group auto-expands live; the two consecutive foo.ts edits render
    // as one merged "2 edits: foo.ts" run row next to the view row.
    const viewport = getViewport(view.container);
    expect(viewport.querySelectorAll(":scope > div")).toHaveLength(2);
    const runRow = screen.getByRole("button", { name: /2 edits:/i });
    expect(within(runRow).getByText("foo.ts")).toBeInTheDocument();
    expect(runRow.querySelector("svg.lucide-pencil")).toHaveClass(
      "shrink-0",
      "text-[color:var(--muted)]",
    );
    expect(within(runRow).getByText("+9")).toHaveClass("text-success");
    expect(within(runRow).getByText("-5")).toHaveClass("text-danger");
    expect(screen.getByText("Read file one")).toBeInTheDocument();
  });

  it("renders every tool-call row icon inside a mixed group with muted tone", () => {
    const threadId = "thread-1";
    const items = [
      makeReasoningItem("thought-1", "Reviewing edits."),
      makeToolItem("read-1", "Read file one"),
      makeFileChangeItem("edit-single", { added: 1, removed: 0 }, "src/one.ts"),
      makeFileChangeItem("edit-run-1", { added: 2, removed: 1 }, "src/two.ts"),
      makeFileChangeItem("edit-run-2", { added: 3, removed: 0 }, "src/two.ts"),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    const viewport = getViewport(view.container);
    const leadingIcons = [
      viewport.querySelector("svg.lucide-brain"),
      viewport.querySelector("svg.lucide-eye"),
      viewport.querySelector("svg.lucide-file-pen"),
      viewport.querySelector("svg.lucide-pencil"),
    ];
    for (const icon of leadingIcons) {
      expect(icon).not.toBeNull();
      expect(icon).toHaveClass("size-3", "shrink-0", "text-[color:var(--muted)]");
    }
  });

  it("merges only the consecutive same-file pair in a multi-file edit run", () => {
    const threadId = "thread-1";
    // Mirrors a real Claude turn: five edits across four files where only the
    // 3rd/4th target the same file back-to-back, followed by a lint command.
    const items = [
      makeFileChangeItem("edit-1", { added: 2, removed: 10 }, "src/a/chatPaneSelectors.ts"),
      makeFileChangeItem("edit-2", { added: 3, removed: 4 }, "src/b/toolCallCategorization.ts"),
      makeFileChangeItem("edit-3", { added: 1, removed: 1 }, "src/a/chatPaneSelectors.test.ts"),
      makeFileChangeItem("edit-4", { added: 7, removed: 5 }, "src/a/chatPaneSelectors.test.ts"),
      makeFileChangeItem(
        "edit-5",
        { added: 1, removed: 2 },
        "src/b/toolCallCategorization.test.ts",
      ),
      makeCommandItem("cmd-1", "pnpm run lint"),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    // Header keeps physical counts; the run merge is a body-level treatment.
    // The command makes this a mixed group, so it auto-expands while live.
    expect(screen.getByText(byTextContent("5 edits"))).toBeInTheDocument();

    // 6 items render as 5 rows: the consecutive same-file pair collapses into
    // one "2 edits: chatPaneSelectors.test.ts" row with the summed diff.
    const viewport = getViewport(view.container);
    expect(viewport.querySelectorAll(":scope > div")).toHaveLength(5);
    const runRow = screen.getByRole("button", { name: /2 edits:/i });
    expect(within(runRow).getByText("chatPaneSelectors.test.ts")).toBeInTheDocument();
    expect(within(runRow).getByText("+8")).toHaveClass("text-success");
    expect(within(runRow).getByText("-6")).toHaveClass("text-danger");
    expect(screen.getAllByText("chatPaneSelectors.test.ts")).toHaveLength(1);
  });

  it("keeps same-file edits separate when another tool call sits between them", () => {
    const threadId = "thread-1";
    const items = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeToolItem("tool-1", "Read file one"),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    // The interposed tool call breaks the run: no merged "2 edits" row, each
    // edit stays its own row — but all three still live in the same group.
    const viewport = getViewport(view.container);
    expect(viewport.querySelectorAll(":scope > div")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /2 edits:/i })).not.toBeInTheDocument();
    expect(screen.getAllByText("foo.ts")).toHaveLength(2);
  });

  it("categorizes sub-agent tools as commands", () => {
    const threadId = "thread-1";
    const items = [makeAgentItem("agent-1")];
    seedThread(threadId, items);

    renderToolCallGroup(threadId, [items[0]!.id]);

    expect(screen.getByText(byTextContent("1 command"))).toBeInTheDocument();
  });

  it("prefers a synthesized diff over non-diff streamed status text", async () => {
    const threadId = "thread-1";
    const item = makeReplacementFileChangeItem("file-2");
    seedThread(threadId, [item]);

    renderToolCallGroup(threadId, [item.id]);
    expandGroup(/1 edit/i);
    fireEvent.click(screen.getByText("src/foo.ts"));

    await waitFor(() => {
      expect(document.body).toHaveTextContent(/old value/);
      expect(document.body).toHaveTextContent(/new value/);
    });
    expect(screen.queryByText("Edit applied successfully.")).not.toBeInTheDocument();
    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(screen.queryByText("result")).not.toBeInTheDocument();
  });

  it("groups canonical plan tools under plans with ListChecks and renders their markdown on expand", async () => {
    await DeferredItemMarkdownInner.preload();
    const threadId = "thread-1";
    const handoff: RuntimeChatItem = {
      id: "plan-handoff-1",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "plan_handoff",
        title: "Plan handoff",
        kind: "other",
        status: "success",
        args: {
          plan: "## Rollout Plan\n\n- Switch **icon** to `ListChecks`",
        },
      },
      streams: {},
    };
    const review: RuntimeChatItem = {
      id: "plan-review-1",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "plan_review",
        title: "Plan review",
        kind: "other",
        status: "success",
        args: {
          reason: "Review summary:\n- Verified **markdown** body without raw payload",
        },
      },
      streams: {},
    };
    seedThread(threadId, [handoff, review]);

    const { container } = renderToolCallGroup(threadId, [handoff.id, review.id]);

    expect(screen.getByText(byTextContent("2 plans"))).toBeInTheDocument();
    expect(screen.queryByText(byTextContent("2 tools"))).not.toBeInTheDocument();
    expect(container.querySelectorAll("svg.lucide-list-checks").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelector("svg.lucide-wrench")).toBeNull();

    fireEvent.click(screen.getByText("Plan handoff"));
    await waitFor(() => {
      const markdown = container.querySelector("[data-markdown-path-context]");
      expect(markdown?.querySelector("h2")?.textContent).toBe("Rollout Plan");
      expect(markdown?.querySelector('[data-streamdown="strong"]')?.textContent).toBe("icon");
      expect(markdown?.querySelector("code")?.textContent).toBe("ListChecks");
    });

    fireEvent.click(screen.getByText("Plan review"));
    await waitFor(() => {
      expect(container.textContent).toContain("Verified markdown body without raw payload");
    });

    expect(screen.queryByText("args")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain('"plan":');
    expect(container.textContent).not.toContain('"reason":');
  });
});

describe("ToolCallGroup narrow summary fit", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    SummaryResizeObserver.reset();
    globalThis.ResizeObserver = SummaryResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    SummaryResizeObserver.reset();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function narrowGroupItems(): RuntimeChatItem[] {
    return [
      makeReasoningItem("thought", "Planning."),
      makeFileChangeItem("edit-1", { added: 7, removed: 2 }, "src/one.ts"),
      { ...makeCommandItem("cmd", "pnpm test"), state: "started" },
    ];
  }

  /**
   * The component measures one strip at its natural width and compares that
   * plus the trigger's real chrome (padding + gap + indicator) with the row.
   */
  function setSummaryGeometry(
    container: HTMLElement,
    geometry: { available: number; needed: number; indicator?: number },
  ) {
    setBoxWidth(summaryRow(container), geometry.available);
    setBoxWidth(summaryStrip(container), geometry.needed);
    setBoxWidth(summaryIndicator(container), geometry.indicator ?? 14);
  }

  function setTriggerChrome(container: HTMLElement) {
    const trigger = summaryRow(container).querySelector<HTMLElement>("button");
    if (!trigger) throw new Error("missing tool group summary trigger");
    trigger.style.paddingLeft = "8px";
    trigger.style.paddingRight = "8px";
    trigger.style.columnGap = "8px";
  }

  it("drops nouns and diff text when the full category summary no longer fits", () => {
    const threadId = "thread-narrow-1";
    const items = narrowGroupItems();
    seedThread(threadId, items);

    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );
    setTriggerChrome(view.container);
    const strip = summaryStrip(view.container);
    expect(within(strip).getByText(byTextContent("1 edit"))).toBeInTheDocument();
    expect(within(strip).getByText("+7")).toBeInTheDocument();
    expect(within(strip).getAllByText("·")).toHaveLength(2);
    expect(summaryCompactOrNull(view.container)).toBeNull();

    // Full summary (420) + chrome (8 + 8 + 8 + 14 = 38) outgrows the row.
    setSummaryGeometry(view.container, { available: 400, needed: 420 });
    act(() => SummaryResizeObserver.notify());

    const compactStrip = summaryCompact(view.container);
    expect(within(compactStrip).queryByText(byTextContent("1 edit"))).not.toBeInTheDocument();
    expect(within(compactStrip).queryByText(byTextContent("1 command"))).not.toBeInTheDocument();
    expect(within(compactStrip).queryByText("+7")).not.toBeInTheDocument();
    // The middle dots are generated content outside each pair after the first,
    // so they stay out of the compact text and the disclosure's accessible name.
    expect(within(compactStrip).queryAllByText("·")).toHaveLength(0);
    expect(within(compactStrip).getAllByText("1")).toHaveLength(3);
    expect(compactPairs(compactStrip)).toHaveLength(3);
    const separators = compactSeparators(compactStrip);
    expect(separators).toHaveLength(2);
    expect(separators[0]?.className).toContain("before:content-['·']");
    expect(separators[0]?.className).toContain("before:opacity-45");
    expect(compactPairs(compactStrip)[0]).not.toHaveAttribute(
      "data-tool-call-group-summary-compact-separator",
    );
    expect(compactStrip.querySelectorAll("svg:not(.poracode-pixel-loader)")).toHaveLength(3);
    expect(compactStrip.className).toContain("flex-wrap");
    expect(compactStrip.className).toContain("overflow-hidden");
    // The noun shimmer is gone from the visible row with the noun; a visible
    // loader keeps liveness, and the hidden wide strip keeps its animation.
    expect(compactStrip.querySelector(".poracode-pixel-loader")).not.toBeNull();
    expect(compactStrip.querySelector(".poracode-thinking-text")).toBeNull();
    expect(summaryStrip(view.container).querySelector(".poracode-thinking-text")).toHaveAttribute(
      "data-poracode-shimmer-text",
      "command",
    );

    // The single live strip stays mounted as the measurement and the
    // disclosure's complete accessible name.
    const measure = summaryStrip(view.container);
    expect(measure).toHaveTextContent("1 edit");
    expect(measure).toHaveTextContent("+7");
    expect(measure).toHaveTextContent("1 command");
    expect(measure).toHaveTextContent("1 thought");
    expect(measure.className).toContain("w-max");
    expect(summaryWideWrapper(view.container).className).toContain("size-0");
    expect(
      screen.getByRole("button", { name: /1 edit.*1 command.*1 thought/ }),
    ).toBeInTheDocument();
  });

  it("counts trigger padding, gap, and the indicator in the fit boundary", () => {
    const threadId = "thread-narrow-boundary";
    const items = narrowGroupItems();
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );
    setTriggerChrome(view.container);

    // 300 + 38 is one pixel past the 338 row: tight, but it fits.
    setSummaryGeometry(view.container, { available: 338, needed: 300 });
    act(() => SummaryResizeObserver.notify());
    expect(summaryCompactOrNull(view.container)).toBeNull();

    // Shrinking the row to 337 (still wider than the 300 strip) does not fit
    // once the trigger's own chrome is counted.
    setSummaryGeometry(view.container, { available: 337, needed: 300 });
    act(() => SummaryResizeObserver.notify());
    expect(summaryCompactOrNull(view.container)).not.toBeNull();

    // Ignoring chrome would have left this in the wide treatment.
    setSummaryGeometry(view.container, { available: 339, needed: 300 });
    act(() => SummaryResizeObserver.notify());
    expect(summaryCompactOrNull(view.container)).toBeNull();
  });

  it("restores the wide summary when the pane grows again", () => {
    const threadId = "thread-narrow-2";
    const items = narrowGroupItems();
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );
    setTriggerChrome(view.container);
    setSummaryGeometry(view.container, { available: 400, needed: 420 });
    act(() => SummaryResizeObserver.notify());
    expect(summaryCompactOrNull(view.container)).not.toBeNull();

    // Growing the row past the full copy's width restores the wide treatment.
    setSummaryGeometry(view.container, { available: 640, needed: 420 });
    act(() => SummaryResizeObserver.notify());

    const restored = summaryStrip(view.container);
    expect(summaryCompactOrNull(view.container)).toBeNull();
    expect(within(restored).getByText(byTextContent("1 edit"))).toBeInTheDocument();
    expect(within(restored).getByText("+7")).toBeInTheDocument();
    expect(within(restored).getAllByText("·")).toHaveLength(2);
    expect(summaryWideWrapper(view.container).className).toContain("overflow-hidden");
    expect(summaryWideWrapper(view.container).className).toContain("whitespace-nowrap");
  });

  it("re-evaluates the fit when the summarized content changes", () => {
    const threadId = "thread-narrow-3";
    const items = [
      makeReasoningItem("thought", "Planning."),
      makeFileChangeItem("edit-1", { added: 7, removed: 2 }, "src/one.ts"),
      makeCommandItem("cmd", "pnpm test"),
      makeToolItem("view-1", "Read file one"),
      makeFileChangeItem("edit-2", { added: 1, removed: 0 }, "src/two.ts"),
    ];
    seedThread(threadId, items);
    const view = renderToolCallGroup(threadId, [items[3]!.id], false);
    setTriggerChrome(view.container);
    setSummaryGeometry(view.container, { available: 400, needed: 120 });
    act(() => SummaryResizeObserver.notify());
    expect(within(summaryStrip(view.container)).getByText(byTextContent("1 view"))).toBeVisible();

    // A second category arrives. The one strip grows, so the fit flips without
    // waiting for a row resize.
    view.rerender(
      <AppProvider>
        <ToolCallGroup threadId={threadId} itemIds={[items[3]!.id, items[4]!.id]} isLive={false} />
      </AppProvider>,
    );
    setBoxWidth(summaryStrip(view.container), 480);
    act(() => SummaryResizeObserver.notify());

    let compactStrip = summaryCompact(view.container);
    expect(within(compactStrip).queryByText(byTextContent("1 edit"))).not.toBeInTheDocument();
    expect(compactSeparators(compactStrip)).toHaveLength(1);
    expect(compactStrip.querySelectorAll("svg:not(.poracode-pixel-loader)")).toHaveLength(2);
    expect(summaryStrip(view.container)).toHaveTextContent("1 edit");

    // More content while already compact updates the single strip without
    // returning to the clipped wide treatment.
    view.rerender(
      <AppProvider>
        <ToolCallGroup threadId={threadId} itemIds={items.map((item) => item.id)} isLive={false} />
      </AppProvider>,
    );
    setBoxWidth(summaryStrip(view.container), 490);
    act(() => SummaryResizeObserver.notify());
    compactStrip = summaryCompact(view.container);
    expect(summaryStrip(view.container)).toHaveTextContent("2 edits");
    expect(compactStrip.className).toContain("flex-wrap");
    expect(compactSeparators(compactStrip)).toHaveLength(3);
  });

  it("keeps the original shrinkable overflow wrapper for same-file headers", () => {
    const threadId = "thread-narrow-same-file";
    const items = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
      false,
    );
    const heading = screen.getByRole("button", { name: /2 edits:/i });
    const wrapper = heading.querySelector("div");
    expect(wrapper).toHaveClass("flex", "min-w-0", "items-center", "gap-2", "overflow-hidden");
    expect(wrapper).toHaveClass("whitespace-nowrap");
    expect(within(heading).getByText("foo.ts")).toBeInTheDocument();
    expect(summaryStripOrNull(view.container)).toBeNull();
    expect(summaryCompactOrNull(view.container)).toBeNull();

    // Same-file headers never switch treatments.
    setTriggerChrome(view.container);
    setBoxWidth(summaryRow(view.container), 100);
    act(() => SummaryResizeObserver.notify());
    expect(summaryCompactOrNull(view.container)).toBeNull();
    expect(heading.querySelector("div")).toBe(wrapper);
  });

  it("formats compact counts as plain locale text instead of animated digits", () => {
    const arabic = setupI18n({ locale: "ar-EG", messages: { "ar-EG": {} } });
    const sections: GroupSection[] = [
      {
        category: "edited",
        count: 2,
        label: "edits",
        Icon: Pencil,
        diffSummary: { added: 1, removed: 1 },
      },
      {
        category: "executed",
        count: 1,
        label: "command",
        Icon: TerminalIcon,
        hasRunning: true,
      },
    ];
    const view = render(
      <I18nProvider i18n={arabic}>
        <Disclosure>
          <Disclosure.Heading>
            <ToolCallGroupSummary sections={sections} showRunning sameFileTitle={undefined} />
          </Disclosure.Heading>
        </Disclosure>
      </I18nProvider>,
    );
    setTriggerChrome(view.container);
    setSummaryGeometry(view.container, { available: 100, needed: 420 });
    act(() => SummaryResizeObserver.notify());

    const compactStrip = summaryCompact(view.container);
    // Arabic-Indic digits, rendered as real text nodes that keep their width.
    expect(compactStrip).toHaveTextContent("٢");
    expect(compactStrip).toHaveTextContent("١");
    expect(compactStrip.querySelector("number-flow")).toBeNull();
    expect(compactStrip.querySelector("code")).toBeNull();
    // The accessible name keeps the full English category labels.
    expect(screen.getByRole("button", { name: /2 edits.*1 command/ })).toBeInTheDocument();
  });
});

function renderToolCallGroup(
  threadId: string,
  itemIds: readonly string[],
  isLive = true,
  onHeightChange?: () => void,
  onVirtualizerLayoutChange?: () => void,
) {
  return render(
    <AppProvider>
      <ToolCallGroup
        threadId={threadId}
        itemIds={itemIds}
        isLive={isLive}
        isReasoningLive={isLive}
        {...(onHeightChange ? { onHeightChange } : {})}
        {...(onVirtualizerLayoutChange ? { onVirtualizerLayoutChange } : {})}
      />
    </AppProvider>,
  );
}

/** Open a live edit-only group that stays collapsed by default. */
function expandGroup(name: RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function seedThread(threadId: string, items: readonly RuntimeChatItem[]) {
  useAppStore.setState({
    runtimeItemIdsByThread: { [threadId]: items.map((item) => item.id) },
    runtimeItemsByIdByThread: {
      [threadId]: Object.fromEntries(items.map((item) => [item.id, item])),
    },
    runtimeStructuralVersionByThread: { [threadId]: items.length },
  });
}

function makeCommandItem(id: string, command: string): RuntimeChatItem {
  return {
    id,
    type: "command_execution",
    state: "completed",
    payload: { command, exitCode: 0 },
    streams: {},
  };
}

function makeReasoningItem(id: string, text: string): RuntimeChatItem {
  return {
    id,
    type: "reasoning",
    state: "completed",
    streams: { reasoning_text: text },
  };
}

function makeToolItem(id: string, name: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: { name, status: "success" },
    streams: {},
  };
}

function makeSemanticToolItem(
  id: string,
  type: "mcp_tool_call" | "image_view" | "dynamic_tool_call",
  payload: RuntimeChatItem["payload"],
): RuntimeChatItem {
  return {
    id,
    type,
    state: "completed",
    payload,
    streams: {},
  };
}

function makeWebSearchItem(id: string, payload: RuntimeChatItem["payload"]): RuntimeChatItem {
  return {
    id,
    type: "web_search",
    state: "completed",
    payload,
    streams: {},
  };
}

function makeAgentItem(id: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: {
      name: "Agent",
      status: "success",
      args: { description: "Review code", subagent_type: "general-purpose" },
    },
    streams: {},
  };
}

function makeApplyPatchToolItem(id: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: {
      name: "apply_patch",
      title: "apply_patch",
      kind: "edit",
      status: "success",
      args: {
        patchText: [
          "*** Begin Patch",
          "*** Update File: src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
          "@@",
          "-before",
          "+after",
          "*** End Patch",
        ].join("\n"),
      },
      result:
        "Success. Updated the following files:\nM src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
    },
    streams: {},
  };
}

function makeDroidApplyPatchToolItem(id: string, filePath?: string): RuntimeChatItem {
  const path = filePath ?? "src/renderer/components/thread/ChatPane/parts/items/droidFile.ts";
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: {
      name: "ApplyPatch",
      title: "ApplyPatch",
      kind: "other",
      status: "success",
      args: {
        patch: [
          "*** Begin Patch",
          `*** Update File: ${path}`,
          "@@",
          "-old droid",
          "+new droid",
          "*** End Patch",
        ].join("\n"),
      },
      result: `Success. Updated the following files:\nM ${path}`,
    },
    streams: {},
  };
}

function makeReadToolItem(id: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: {
      name: "src/source.ts",
      title: "src/source.ts",
      kind: "read",
      locations: [{ path: "src/source.ts" }],
      args: { filePath: "src/source.ts" },
      result: "export const value = 1;\n",
      status: "success",
    },
    streams: {},
  };
}

function makeGrokReadToolItem(id: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: {
      name: "View 1:80: store.js",
      title: "View 1:80: store.js",
      kind: "read",
      args: { file_path: "/home/sdsleon/work/todo-app/js/store.js", offset: 1, limit: 80 },
      result: {
        type: "ReadFile",
        content: [
          "1: import { STORAGE_KEY } from './constants.js';",
          "2: let todos = [];",
          "3: export function subscribe(fn) {",
          "4:   return () => {};",
          "5: }",
        ].join("\n"),
        content_concise: "1: import { STORAGE_KEY } from './constants.js';",
        absolute_path: "/home/sdsleon/work/todo-app/js/store.js",
      },
      status: "success",
    },
    streams: {},
  };
}

function makeFileChangeItem(
  id: string,
  diffSummary: { added: number; removed: number } = { added: 1, removed: 1 },
  path = "src/foo.ts",
): RuntimeChatItem {
  return {
    id,
    type: "file_change",
    state: "completed",
    payload: {
      path,
      changeKind: "edit",
      diffSummary,
      args: [
        "*** Begin Patch",
        `*** Update File: ${path}`,
        "@@",
        "-old",
        "+new",
        "*** End Patch",
      ].join("\n"),
      result: {
        detailedContent: [
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          "@@ -1 +1 @@",
          "-old",
          "+new",
          "",
        ].join("\n"),
      },
    },
    streams: {},
  };
}

/**
 * Edit `file_change` payloads as each provider mapper actually emits them:
 * - claude: `metadata.changes[].diff` from tool_use_result.structuredPatch
 * - codex: `args.changes[].diff` from the app-server turn diff
 * - opencode: `metadata.changes[].diff` from the SDK metadata
 * - acp (Gemini/Cursor/Copilot/Grok): `editOldText`/`editNewText` snapshots
 */
function makeProviderEditItem(
  provider: "claude" | "codex" | "opencode" | "acp",
): (id: string) => RuntimeChatItem {
  const path = "src/app.ts";
  const diff = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -11,3 +11,3 @@",
    " context line 11",
    "-const answer = 41;",
    "+const answer = 42;",
    " context line 13",
  ].join("\n");
  const change = { path, kind: { type: "update", move_path: null }, diff };
  return (id: string) => ({
    id,
    type: "file_change",
    state: "completed",
    payload: {
      path,
      changeKind: "edit",
      status: "success",
      diffSummary: { added: 1, removed: 1 },
      ...(provider === "claude"
        ? {
            args: {
              file_path: path,
              old_string: "const answer = 41;",
              new_string: "const answer = 42;",
            },
            result: "Edit applied.",
            metadata: { changes: [change] },
          }
        : provider === "codex"
          ? { args: { changes: [change] } }
          : provider === "opencode"
            ? { metadata: { changes: [change] } }
            : { editOldText: "const answer = 41;\n", editNewText: "const answer = 42;\n" }),
    },
    streams: {},
  });
}

function makeReplacementFileChangeItem(id: string): RuntimeChatItem {
  return {
    id,
    type: "file_change",
    state: "completed",
    payload: {
      path: "src/foo.ts",
      changeKind: "edit",
      diffSummary: { added: 1, removed: 1 },
      args: {
        filePath: "src/foo.ts",
        oldString: "old value",
        newString: "new value",
      },
      result: { content: "Edit applied successfully." },
    },
    streams: { file_change_output: "Edit applied successfully." },
  };
}

function makeChangesArrayFileChangeItem(
  id: string,
  changeKind: "create" | "edit",
): RuntimeChatItem {
  const path =
    changeKind === "create"
      ? "/Users/serhiivecherenko/work/poracode/src/renderer/state/runtimeToolGrouping.ts"
      : "/Users/serhiivecherenko/work/poracode/src/renderer/components/thread/ChatPane/chatPaneSelectors.ts";
  const diff =
    changeKind === "create"
      ? [
          "@@ -0,0 +1,2 @@",
          '+const EDIT_TOOL_NAMES = new Set(["Edit", "Write"]);',
          "+export function canShareRuntimeToolGroup() { return true; }",
          "",
        ].join("\n")
      : [
          "@@ -6,2 +6,3 @@",
          ' import type { ToolCallPayload } from "@/shared/contracts";',
          '+import { canShareRuntimeToolGroup } from "@/renderer/state/runtimeToolGrouping";',
          "+if (!canShareRuntimeToolGroup(item, next)) {",
          "+  break;",
          " groupIds.push(nextId);",
          "",
        ].join("\n");

  return {
    id,
    type: "file_change",
    state: "completed",
    payload: {
      path,
      changeKind,
      args: {
        changes: [
          {
            path,
            kind: {
              type: changeKind === "create" ? "add" : "update",
              move_path: null,
            },
            diff,
          },
        ],
      },
      result: {
        changes: [
          {
            path,
            kind: {
              type: changeKind === "create" ? "add" : "update",
              move_path: null,
            },
            diff,
          },
        ],
      },
    },
    streams: {},
  };
}

function getViewport(container: HTMLElement): HTMLDivElement {
  const element = container.querySelector(".poracode-tool-call-group-viewport");
  if (!(element instanceof HTMLDivElement)) {
    throw new Error("missing tool call group viewport");
  }
  return element;
}

function findRichViewport(): HTMLElement {
  const viewport = document.querySelector(".lc-shiki, pre");
  if (!(viewport instanceof HTMLElement)) throw new Error("rich viewport not found");
  return viewport;
}

/**
 * The sliding-window animation itself is unit-tested in toolCallWindowShift.test
 * against a fake Animation API. These cases only pin the wiring: that the group
 * hands the rig the right DOM and the right gating flags.
 */
describe("ToolCallGroup sliding window", () => {
  // jsdom ships no Web Animations API. The rig only needs an object it can
  // rewind, and the assertions here are about the DOM it builds. Restored after
  // every case: leaving the stub on the prototype leaks into other suites that
  // share this worker (React Aria transitions call `animate`).
  const originalAnimate = Element.prototype.animate as Element["animate"] | undefined;

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeRequestsByThread: {},
      runtimeStructuralVersionByThread: {},
    });
    Element.prototype.animate = vi.fn<() => unknown>(() => ({
      currentTime: 0,
      play: vi.fn<() => void>(),
      cancel: vi.fn<() => void>(),
      onfinish: null,
    })) as unknown as Element["animate"];
  });

  afterEach(() => {
    if (originalAnimate) {
      Element.prototype.animate = originalAnimate;
    } else {
      delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  function seedAndRender(count: number) {
    const threadId = "thread-slide";
    const items = Array.from({ length: count }, (_, index) =>
      makeToolItem(`tool-${index + 1}`, `Read file ${index + 1}`),
    );
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );
    return { threadId, items, view };
  }

  function appendItem(
    threadId: string,
    items: RuntimeChatItem[],
    view: ReturnType<typeof renderToolCallGroup>,
    next: RuntimeChatItem,
  ) {
    const all = [...items, next];
    seedThread(threadId, all);
    view.rerender(
      <AppProvider>
        <ToolCallGroup threadId={threadId} itemIds={all.map((item) => item.id)} isLive />
      </AppProvider>,
    );
    return all;
  }

  function getGhost(container: HTMLElement): HTMLElement | null {
    return container.querySelector(".poracode-tool-call-group-ghost");
  }

  it("lifts the dropped row into an out-of-flow ghost and keeps the row count constant", () => {
    const { threadId, items, view } = seedAndRender(10);
    const viewport = getViewport(view.container);
    expect(getGhost(view.container)).toBeNull();

    appendItem(threadId, items, view, makeToolItem("tool-11", "Read file 11"));

    const ghost = getGhost(view.container);
    expect(ghost).not.toBeNull();
    expect(ghost?.getAttribute("aria-hidden")).toBe("true");
    // The row that scrolled off the top is the one fading, and it is no longer
    // in flow — so the group's measured height is unchanged.
    expect(ghost?.textContent).toContain("Read file 3");
    expect(viewport.querySelectorAll(":scope > div")).toHaveLength(8);
    expect(ghost?.parentElement).toBe(viewport.parentElement);
    expect(viewport.parentElement).toHaveClass("relative");
    expect(viewport.parentElement).toHaveClass("poracode-tool-call-group-windowed");
  });

  it("stops animating while the user has a row open", () => {
    const threadId = "thread-slide";
    const items: RuntimeChatItem[] = [
      ...Array.from({ length: 9 }, (_, index) =>
        makeToolItem(`tool-${index + 1}`, `Read file ${index + 1}`),
      ),
      makeReasoningItem("reason-1", "Considering the next step"),
    ];
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    // One shift with everything collapsed: the rig engages.
    let all = appendItem(threadId, items, view, makeToolItem("tool-10", "Read file 10"));
    expect(getGhost(view.container)).not.toBeNull();

    // The group header also reports "1 thought"; the row trigger is the one
    // that does not summarize the reads alongside it.
    const rowTrigger = screen
      .getAllByRole("button", { name: /Thought/i })
      .find((button) => !/reads/i.test(button.textContent ?? ""));
    if (!rowTrigger) throw new Error("missing reasoning row trigger");
    fireEvent.click(rowTrigger);

    // An expanded row breaks the uniform pitch the slide is baked against, so
    // opening it tears the active rig down before another append arrives.
    expect(getGhost(view.container)).toBeNull();

    all = appendItem(threadId, all, view, makeToolItem("tool-11", "Read file 11"));
    expect(getGhost(view.container)).toBeNull();
  });

  it("does not animate when an append drops the expanded oldest row", () => {
    const threadId = "thread-slide";
    const items: RuntimeChatItem[] = [
      makeToolItem("tool-1", "Read file 1"),
      makeToolItem("tool-2", "Read file 2"),
      makeReasoningItem("reason-1", "Considering the next step"),
      ...Array.from({ length: 7 }, (_, index) =>
        makeToolItem(`tool-${index + 3}`, `Read file ${index + 3}`),
      ),
    ];
    seedThread(threadId, items);
    const view = renderToolCallGroup(
      threadId,
      items.map((item) => item.id),
    );

    const rowTrigger = screen
      .getAllByRole("button", { name: /Thought/i })
      .find((button) => !/reads/i.test(button.textContent ?? ""));
    if (!rowTrigger) throw new Error("missing reasoning row trigger");
    fireEvent.click(rowTrigger);

    appendItem(threadId, items, view, makeToolItem("tool-10", "Read file 10"));

    expect(getGhost(view.container)).toBeNull();
  });

  it("does not animate in Show all mode", () => {
    const { threadId, items, view } = seedAndRender(10);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));

    appendItem(threadId, items, view, makeToolItem("tool-11", "Read file 11"));

    expect(getGhost(view.container)).toBeNull();
  });

  it("does not animate a history group", () => {
    const threadId = "thread-slide";
    const items = Array.from({ length: 10 }, (_, index) =>
      makeToolItem(`tool-${index + 1}`, `Read file ${index + 1}`),
    );
    seedThread(threadId, items);
    const view = render(
      <AppProvider>
        <ToolCallGroup threadId={threadId} itemIds={items.map((item) => item.id)} isLive={false} />
      </AppProvider>,
    );

    const all = [...items, makeToolItem("tool-11", "Read file 11")];
    seedThread(threadId, all);
    view.rerender(
      <AppProvider>
        <ToolCallGroup threadId={threadId} itemIds={all.map((item) => item.id)} isLive={false} />
      </AppProvider>,
    );

    expect(getGhost(view.container)).toBeNull();
  });

  it("stops animating once the group scrolls out of view", () => {
    const observers: Array<{
      callback: IntersectionObserverCallback;
      instance: IntersectionObserver;
    }> = [];
    const original = globalThis.IntersectionObserver;
    class FakeIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        observers.push({ callback, instance: this as unknown as IntersectionObserver });
      }
      observe = vi.fn<() => void>();
      unobserve = vi.fn<() => void>();
      disconnect = vi.fn<() => void>();
      takeRecords = vi.fn<() => IntersectionObserverEntry[]>(() => []);
    }
    globalThis.IntersectionObserver =
      FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    try {
      const { threadId, items, view } = seedAndRender(10);
      // On screen by default, so the first shift animates.
      let all = appendItem(threadId, items, view, makeToolItem("tool-11", "Read file 11"));
      expect(getGhost(view.container)).not.toBeNull();
      expect(observers.length).toBeGreaterThan(0);

      const observed = observers.at(-1)!;
      observed.callback(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        observed.instance,
      );
      all = appendItem(threadId, all, view, makeToolItem("tool-12", "Read file 12"));

      expect(getGhost(view.container)).toBeNull();

      observed.callback([{ isIntersecting: true } as IntersectionObserverEntry], observed.instance);
      appendItem(threadId, all, view, makeToolItem("tool-13", "Read file 13"));

      expect(getGhost(view.container)).not.toBeNull();
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });

  it("snaps under prefers-reduced-motion", () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          addEventListener: vi.fn<() => void>(),
          removeEventListener: vi.fn<() => void>(),
          addListener: vi.fn<() => void>(),
          removeListener: vi.fn<() => void>(),
          onchange: null,
          dispatchEvent: vi.fn<() => boolean>(),
        }) as unknown as MediaQueryList,
    );
    try {
      const { threadId, items, view } = seedAndRender(10);
      appendItem(threadId, items, view, makeToolItem("tool-11", "Read file 11"));
      expect(getGhost(view.container)).toBeNull();
    } finally {
      matchMedia.mockRestore();
    }
  });
});

describe("ToolCallGroup deferred file changes", () => {
  const threadId = "thread-deferred";

  beforeEach(() => {
    localStorage.clear();
    vi.mocked(acquireHistoryItemDetails).mockReset();
  });

  function deferred(item: RuntimeChatItem): RuntimeChatItem {
    const { args: _args, result: _result, ...header } = item.payload as Record<string, unknown>;
    return { ...item, payload: header, detailsDeferred: true };
  }

  function mockDetails(full: readonly RuntimeChatItem[]) {
    vi.mocked(acquireHistoryItemDetails).mockImplementation((_thread, source) => ({
      promise: Promise.resolve(full.find((item) => item.id === source.id) as never),
      release() {},
    }));
  }

  /** The collapsed per-file rows ("Edit · path"), excluding the group header. */
  function editRowButtons() {
    return screen
      .queryAllByRole("button")
      .filter((button) => button.textContent?.startsWith("Edit") === true);
  }

  function renderDeferredGroup(items: readonly RuntimeChatItem[]) {
    seedThread(threadId, items);
    return render(
      <AppProvider>
        <ChatPaneActionsContext.Provider value={{ threadId }}>
          <ToolCallGroup
            threadId={threadId}
            itemIds={items.map((item) => item.id)}
            isLive
            isReasoningLive
          />
        </ChatPaneActionsContext.Provider>
      </AppProvider>,
    );
  }

  it("merges a same-file run into one diff once its deferred rows load", async () => {
    const full = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    mockDetails(full);
    const view = renderDeferredGroup(full.map(deferred));

    // The header totals come from the deferred rows; nothing loads while collapsed.
    expect(screen.getByRole("button", { name: /2 edits:/i })).toBeInTheDocument();
    expect(acquireHistoryItemDetails).not.toHaveBeenCalled();

    expandGroup(/2 edits:/i);

    const viewport = getViewport(view.container);
    await waitFor(() => {
      expect((viewport.textContent?.match(/new/g) ?? []).length).toBeGreaterThanOrEqual(2);
    });
    expect(within(viewport).queryAllByRole("button")).toHaveLength(0);
    expect(acquireHistoryItemDetails).toHaveBeenCalledTimes(2);
  });

  it("renders the same merged diff for resolved deferred rows as for complete rows", async () => {
    // Overlapping patches over one range: whatever the viewer shows for complete
    // rows, resolving deferred rows must show exactly the same.
    const full = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
      makeFileChangeItem("file-3", { added: 6, removed: 4 }),
    ];
    const bodyText = async (items: readonly RuntimeChatItem[]) => {
      const view = renderDeferredGroup(items);
      expandGroup(/3 edits:/i);
      const viewport = getViewport(view.container);
      await waitFor(() => expect(viewport.textContent).toContain("new"));
      const text = viewport.textContent;
      view.unmount();
      return text;
    };

    const complete = await bodyText(full);
    mockDetails(full);
    const resolved = await bodyText(full.map(deferred));

    expect(resolved).toBe(complete);
  });

  it("falls back to ordinary rows, in order, when a deferred row fails to load", async () => {
    const full = [
      makeFileChangeItem("file-1", { added: 4, removed: 2 }),
      makeFileChangeItem("file-2", { added: 5, removed: 3 }),
    ];
    // One failing read must not discard the row that did load or block the body.
    vi.mocked(acquireHistoryItemDetails).mockImplementation((_thread, source) => ({
      promise:
        source.id === "file-2"
          ? Promise.reject(new Error("offline"))
          : Promise.resolve(full[0] as never),
      release() {},
    }));
    renderDeferredGroup(full.map(deferred));

    expandGroup(/2 edits:/i);

    await waitFor(() => expect(editRowButtons()).toHaveLength(2));
    const rows = editRowButtons();
    // Collapsed rows keep their own totals, in the original order.
    expect(rows[0]).toHaveTextContent("+4");
    expect(rows[1]).toHaveTextContent("+5");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("renders a long deferred run as ordinary rows without loading it up front", () => {
    const full = Array.from({ length: 13 }, (_, index) => makeFileChangeItem(`file-${index}`));
    mockDetails(full);
    renderDeferredGroup(full.map(deferred));

    expandGroup(/13 edits:/i);

    expect(acquireHistoryItemDetails).not.toHaveBeenCalled();
    expect(editRowButtons()).toHaveLength(13);
  });
});

class SummaryResizeObserver {
  static instances = new Set<SummaryResizeObserver>();
  readonly targets = new Set<Element>();

  constructor(readonly callback: ResizeObserverCallback) {
    SummaryResizeObserver.instances.add(this);
  }

  observe(target: Element) {
    this.targets.add(target);
  }

  unobserve(target: Element) {
    this.targets.delete(target);
  }

  disconnect() {
    this.targets.clear();
    SummaryResizeObserver.instances.delete(this);
  }

  static notify() {
    for (const instance of [...SummaryResizeObserver.instances]) {
      const entries = [...instance.targets].map((target) => {
        const rect = target.getBoundingClientRect();
        return {
          target,
          contentRect: rect,
          borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
          contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
          devicePixelContentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
        } as ResizeObserverEntry;
      });
      instance.callback(entries, instance as unknown as ResizeObserver);
    }
  }

  static reset() {
    SummaryResizeObserver.instances.clear();
  }
}

function summaryRow(container: HTMLElement): HTMLElement {
  const row = container.querySelector<HTMLElement>("[data-tool-call-group-summary-row]");
  if (!row) throw new Error("missing tool group summary row");
  return row;
}

function summaryStrip(container: HTMLElement): HTMLElement {
  const strip = summaryStripOrNull(container);
  if (!strip) throw new Error("missing tool group summary strip");
  return strip;
}

function summaryStripOrNull(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>("[data-tool-call-group-summary-strip]");
}

function summaryWideWrapper(container: HTMLElement): HTMLElement {
  const wrapper = container.querySelector<HTMLElement>("[data-tool-call-group-summary-wide]");
  if (!wrapper) throw new Error("missing tool group summary wide wrapper");
  return wrapper;
}

function summaryIndicator(container: HTMLElement): HTMLElement {
  const indicator = container.querySelector<HTMLElement>(
    "[data-tool-call-group-summary-indicator]",
  );
  if (!indicator) throw new Error("missing tool group summary indicator");
  return indicator;
}

function summaryCompact(container: HTMLElement): HTMLElement {
  const compact = summaryCompactOrNull(container);
  if (!compact) throw new Error("missing tool group summary compact strip");
  return compact;
}

function summaryCompactOrNull(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>("[data-tool-call-group-summary-compact]");
}

function compactPairs(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>("[data-tool-call-group-summary-compact-pair]"),
  ];
}

function compactSeparators(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>("[data-tool-call-group-summary-compact-separator]"),
  ];
}

function setBoxWidth(element: HTMLElement, width: number) {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, width, 20),
  });
}
