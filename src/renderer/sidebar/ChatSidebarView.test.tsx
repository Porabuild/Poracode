import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";

const mocks = vi.hoisted(() => {
  const hostState = {
    view: { kind: "thread" as const, panes: ["remote:srv-1:thread:host-1"] } as
      | { kind: "thread"; panes: string[] }
      | { kind: "draft"; projectId: string },
    threads: [
      {
        id: "remote:srv-1:thread:host-1",
        remoteId: "host-1",
        title: "Headphones search",
        projectId: "remote:srv-1:project:home",
        remoteServerId: "srv-1",
        presentationMode: "gui",
        archived: false,
        updatedAt: "2026-12-15T10:00:00.000Z",
      },
    ],
    projects: [
      {
        id: "remote:srv-1:project:home",
        name: "Home",
        path: "home",
        remoteServerId: "srv-1",
        home: true,
      },
    ],
    openDraft: vi.fn<() => void>(),
    discardDraftContent: vi.fn<() => void>(),
  };
  return {
    state: hostState,
    setSidebarOpenThread: vi.fn<(...args: unknown[]) => void>(),
    clearSidebarPendingFocus: vi.fn<() => void>(),
    onNewChat: undefined as undefined | (() => void),
  };
});

vi.mock("./browserFocusContext", () => ({
  createBrowserFocusCapture: () => async () => ({ browserFocus: {} }),
  setSidebarOpenThread: mocks.setSidebarOpenThread,
  clearSidebarPendingFocus: mocks.clearSidebarPendingFocus,
}));
vi.mock("./autoConnect", () => ({
  SIDEBAR_VERSION_MISMATCH: "version_mismatch",
  takeOverSidebarConnection: vi.fn<() => void>(),
}));
vi.mock("./sidebarConnection", () => ({
  startSidebarConnection: () => () => undefined,
  useSidebarConnection: () => ({ checked: true, issue: null }),
}));
vi.mock("./agentReadiness", () => ({
  installSidebarAgentReadiness: () => () => undefined,
}));
vi.mock("@/renderer/state/appStore", () => {
  const useAppStore = (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state);
  useAppStore.getState = () => mocks.state;
  return { useAppStore };
});
vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: () => ({ desktopId: "srv-1", connectionId: "srv-1" }),
  selectBrowserBridgeServer: () => ({ desktopId: "srv-1", connectionId: "srv-1" }),
}));
vi.mock("@/renderer/dnd", () => ({
  CompactDndProvider: (props: { children: unknown }) => props.children,
}));
vi.mock("./ChatSidebarHeader", () => ({
  ChatSidebarHeader: (props: { onNewChat: () => void }) => {
    mocks.onNewChat = props.onNewChat;
    return null;
  },
}));
vi.mock("@/renderer/views/MainView/parts/BrowserRemoteConnectionGate", () => ({
  BrowserRemoteConnectionGate: (props: { children: unknown }) => props.children,
}));
vi.mock("@/renderer/views/MainView/parts/AppContent/parts/ThreadPane", () => ({
  ThreadPane: () => null,
}));
vi.mock("./ChatSidebarDraft", () => ({
  ChatSidebarDraft: () => null,
}));

import { ChatSidebarView } from "./ChatSidebarView";

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  mocks.state.view = { kind: "thread", panes: ["remote:srv-1:thread:host-1"] };
  mocks.state.threads = [
    {
      id: "remote:srv-1:thread:host-1",
      remoteId: "host-1",
      title: "Headphones search",
      projectId: "remote:srv-1:project:home",
      remoteServerId: "srv-1",
      presentationMode: "gui",
      archived: false,
      updatedAt: "2026-12-15T10:00:00.000Z",
    },
  ];
  mocks.setSidebarOpenThread.mockClear();
  mocks.clearSidebarPendingFocus.mockClear();
  mocks.onNewChat = undefined;
});

describe("ChatSidebarView", () => {
  it("publishes raw hostThreadId and live title, clears on New Chat, and cleans up on unmount", () => {
    const view = render(
      <I18nProvider i18n={i18n}>
        <ChatSidebarView />
      </I18nProvider>,
    );
    expect(mocks.setSidebarOpenThread).toHaveBeenCalledWith({
      threadId: "host-1",
      title: "Headphones search",
    });

    mocks.state.threads = [{ ...mocks.state.threads[0]!, title: "Renamed task" }];
    view.rerender(
      <I18nProvider i18n={i18n}>
        <ChatSidebarView />
      </I18nProvider>,
    );
    expect(mocks.setSidebarOpenThread).toHaveBeenLastCalledWith({
      threadId: "host-1",
      title: "Renamed task",
    });

    mocks.onNewChat?.();
    expect(mocks.clearSidebarPendingFocus).toHaveBeenCalledOnce();

    mocks.state.view = { kind: "draft", projectId: "remote:srv-1:project:home" };
    view.rerender(
      <I18nProvider i18n={i18n}>
        <ChatSidebarView />
      </I18nProvider>,
    );
    expect(mocks.setSidebarOpenThread).toHaveBeenLastCalledWith(undefined);

    mocks.setSidebarOpenThread.mockClear();
    mocks.clearSidebarPendingFocus.mockClear();
    view.unmount();
    expect(mocks.setSidebarOpenThread).toHaveBeenCalledWith(undefined);
    expect(mocks.clearSidebarPendingFocus).toHaveBeenCalledOnce();
  });
});
