import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ThreadHeaderStatusButton } from "./ThreadHeaderStatus";

const { useThreadHasBackgroundActivityMock, useThreadIsWaitingForBackgroundMock } = vi.hoisted(
  () => ({
    useThreadHasBackgroundActivityMock: vi.fn<(threadId: string) => boolean>(),
    useThreadIsWaitingForBackgroundMock: vi.fn<(threadId: string) => boolean>(),
  }),
);

vi.mock("@heroui/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@heroui/react")>()),
  Tooltip: Object.assign((props: { children: ReactNode }) => <>{props.children}</>, {
    Trigger: (props: { children: ReactNode }) => <>{props.children}</>,
    Content: (props: { children: ReactNode }) => <>{props.children}</>,
  }),
}));

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: (props: { tone: string }) => (
    <span data-testid="provider-status" data-tone={props.tone} />
  ),
}));

vi.mock("@/renderer/hooks/uiSelectors", () => ({
  useThreadHasBackgroundActivity: (threadId: string) =>
    useThreadHasBackgroundActivityMock(threadId),
  useThreadIsWaitingForBackground: (threadId: string) =>
    useThreadIsWaitingForBackgroundMock(threadId),
}));

vi.mock("@/renderer/state/useThread", () => ({
  useThread: () => undefined,
}));

function makeThread(status: "idle" | "finished"): Thread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Thread 1",
    agentKind: "claude",
    config: { model: "claude-sonnet-4-5" },
    status,
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-03-21T10:00:00.000Z",
    updatedAt: "2026-03-21T10:00:00.000Z",
  };
}

describe("ThreadHeaderStatusButton", () => {
  beforeEach(() => {
    useAppStore.setState({ connectingThreadIds: {} });
    useThreadHasBackgroundActivityMock.mockReset();
    useThreadHasBackgroundActivityMock.mockReturnValue(true);
    useThreadIsWaitingForBackgroundMock.mockReturnValue(false);
  });

  it("shows waiting without a thinking animation after the foreground response ends", () => {
    useThreadIsWaitingForBackgroundMock.mockReturnValue(true);
    const thread = makeThread("idle");
    const { getByRole, getByTestId } = render(
      <ThreadHeaderStatusButton
        threadId={thread.id}
        fallbackThread={thread}
        fallbackAgentKind="claude"
        agentLabel="Claude"
      />,
    );
    expect(
      getByRole("button", {
        name: "Claude: Waiting for background tasks. Hover for status details.",
      }),
    ).toBeInTheDocument();
    expect(getByTestId("provider-status")).toHaveAttribute("data-tone", "active");
  });

  it.each(["idle", "finished"] as const)(
    "shows a %s thread as working while background activity remains",
    (status) => {
      const thread = makeThread(status);

      const { getByRole, getByTestId } = render(
        <ThreadHeaderStatusButton
          threadId={thread.id}
          fallbackThread={thread}
          fallbackAgentKind="claude"
          agentLabel="Claude"
        />,
      );

      expect(
        getByRole("button", { name: "Claude: Working. Hover for status details." }),
      ).toBeInTheDocument();
      expect(getByTestId("provider-status")).toHaveAttribute("data-tone", "working");
      expect(useThreadHasBackgroundActivityMock).toHaveBeenCalledOnce();
    },
  );

  it("shows connecting while a stored GUI session reconnects", () => {
    const thread = makeThread("idle");
    useAppStore.setState({ connectingThreadIds: { [thread.id]: "connection-1" } });

    const { getByRole, getByText } = render(
      <ThreadHeaderStatusButton
        threadId={thread.id}
        fallbackThread={thread}
        fallbackAgentKind="claude"
        agentLabel="Claude"
      />,
    );

    expect(
      getByRole("button", { name: "Claude: Resuming session…. Hover for status details." }),
    ).toBeInTheDocument();
    expect(getByText("Resuming session…")).toBeInTheDocument();
  });

  it("exposes the live agent status as a scoped label in passive drag mode", () => {
    useThreadHasBackgroundActivityMock.mockReturnValue(false);
    const thread = makeThread("idle");

    const { queryByRole, getByTestId } = render(
      <ThreadHeaderStatusButton
        threadId={thread.id}
        fallbackThread={thread}
        fallbackAgentKind="claude"
        agentLabel="Claude"
        passive
        statusLabelId="pane-status-label"
      />,
    );

    // Passive identity is not a nested control inside the drag activator.
    expect(queryByRole("button")).toBeNull();
    expect(getByTestId("provider-status")).toBeInTheDocument();

    const label = document.getElementById("pane-status-label");
    expect(label).not.toBeNull();
    expect(label).toHaveAttribute("data-poracode-thread-status-label");
    expect(label).toHaveClass("sr-only");
    expect(label).toHaveTextContent("Claude: Idle");
  });

  it("keeps one live scoped label as the passive status changes", () => {
    useThreadHasBackgroundActivityMock.mockReturnValue(false);
    const thread = makeThread("idle");
    const ui = (statusThread: Thread) => (
      <ThreadHeaderStatusButton
        threadId={statusThread.id}
        fallbackThread={statusThread}
        fallbackAgentKind="claude"
        agentLabel="Claude"
        passive
        statusLabelId="pane-status-label"
      />
    );

    const { rerender } = render(ui(thread));
    const label = () => document.getElementById("pane-status-label");
    expect(label()).toHaveTextContent("Claude: Idle");

    rerender(ui({ ...thread, status: "finished" }));
    expect(document.querySelectorAll("[data-poracode-thread-status-label]")).toHaveLength(1);
    expect(label()).toHaveTextContent("Claude: Finished");
  });

  it("keeps the status button labelled without rendering a passive label", () => {
    const thread = makeThread("idle");

    const { getByRole } = render(
      <ThreadHeaderStatusButton
        threadId={thread.id}
        fallbackThread={thread}
        fallbackAgentKind="claude"
        agentLabel="Claude"
        statusLabelId="unused-status-label"
      />,
    );

    expect(
      getByRole("button", { name: "Claude: Working. Hover for status details." }),
    ).toBeInTheDocument();
    expect(document.getElementById("unused-status-label")).toBeNull();
  });
});
