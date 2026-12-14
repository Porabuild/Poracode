import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  appState,
  capabilityState,
  sharedSettingsState,
  toastMock,
  bridgeMock,
  openThreadMock,
  openThreadWindowMock,
  threadsInOtherWindows,
} = vi.hoisted(() => ({
  /** Mirrors the negotiated client capability; tests flip it per flavor. */
  capabilityState: { current: { osNotifications: true } },
  sharedSettingsState: {
    current: {
      notificationsEnabled: true,
      notificationSound: true,
      notificationFilter: "unfocused",
      notificationStatuses: { done: true, needsAttention: true, error: true },
      notifyL2Cli: true,
    },
  },
  toastMock: {
    close: vi.fn<(id: unknown) => void>(),
    danger: vi.fn<(title: string, options: unknown) => void>(),
    success: vi.fn<(title: string, options: unknown) => void>(),
    warning: vi.fn<(title: string, options: unknown) => void>(),
  },
  bridgeMock: {
    focusWindow: vi.fn<() => Promise<void>>(),
    remote: false,
    showNotification: vi.fn<(payload: unknown) => Promise<boolean>>(),
  },
  openThreadMock: vi.fn<(threadId: string, options?: unknown) => void>(),
  openThreadWindowMock: vi.fn<(thread: { id: string }) => void>(),
  threadsInOtherWindows: new Set<string>(),
  appState: {
    current: {
      view: { kind: "home" } as { kind: string; panes?: string[] },
      projects: [] as unknown[],
      threads: [] as Array<{ id: string; threadStatusSource?: string }>,
    },
  },
}));

vi.mock("@heroui/react", () => ({
  toast: toastMock,
}));

vi.mock("@/renderer/actions/threadActions", () => ({
  openThread: openThreadMock,
}));

vi.mock("@/renderer/actions/threadWindowActions", () => ({
  openThreadWindow: openThreadWindowMock,
}));

vi.mock("@/renderer/state/auxiliaryThreadWindows", () => ({
  livesInAnotherWindow: (threadId: string) => threadsInOtherWindows.has(threadId),
}));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => bridgeMock.remote,
  readBridge: () => bridgeMock,
}));

vi.mock("@/renderer/clientRuntime", () => ({
  hasClientCapability: (capability: string) =>
    capability === "osNotifications" && capabilityState.current.osNotifications,
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: {
    getState: () => appState.current,
  },
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: {
    getState: () => sharedSettingsState.current,
  },
}));

import { getToastBodyPress } from "@/renderer/components/ui/toastContent";
import { showUserNotification } from "./notifications";
import type { UserNotification } from "@/shared/threadNotification";

function notification(overrides: Partial<UserNotification> = {}): UserNotification {
  return {
    threadId: "thread-1",
    category: "done",
    projectName: "Repo",
    threadTitle: "Thread",
    status: "finished",
    ...overrides,
  };
}

type FakeNotification = {
  title: string;
  options: NotificationOptions | undefined;
  onclick: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
};

function installBrowserNotification(permission: NotificationPermission = "granted") {
  const notifications: FakeNotification[] = [];
  class BrowserNotification {
    static permission: NotificationPermission = permission;
    static requestPermission = vi
      .fn<() => Promise<NotificationPermission>>()
      .mockResolvedValue("granted");

    readonly title: string;
    readonly options: NotificationOptions | undefined;
    onclick: (() => void) | null = null;
    close = vi.fn<() => void>();

    constructor(title: string, options?: NotificationOptions) {
      this.title = title;
      this.options = options;
      notifications.push(this);
    }
  }
  vi.stubGlobal("Notification", BrowserNotification);
  return { BrowserNotification, notifications };
}

beforeEach(() => {
  bridgeMock.remote = false;
  bridgeMock.focusWindow.mockClear();
  openThreadMock.mockClear();
  openThreadWindowMock.mockClear();
  threadsInOtherWindows.clear();
  appState.current = { view: { kind: "home" }, projects: [], threads: [] };
  vi.unstubAllGlobals();
});

describe("showUserNotification", () => {
  beforeEach(() => {
    sharedSettingsState.current = {
      notificationsEnabled: true,
      notificationSound: false,
      notificationFilter: "all",
      notificationStatuses: { done: true, needsAttention: true, error: true },
      notifyL2Cli: true,
    };
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    toastMock.danger.mockClear();
    toastMock.success.mockClear();
    toastMock.warning.mockClear();
  });

  it("shows a compact in-app toast for a host-owned notification when focused", () => {
    showUserNotification(notification());

    expect(toastMock.success).toHaveBeenCalledWith("Thread", {
      actionProps: {
        children: "Open",
        onPress: expect.any(Function),
        variant: "secondary",
      },
      description: "Finished · Repo",
      timeout: 6000,
    });
    const options = toastMock.success.mock.calls[0]?.[1] as { actionProps?: unknown };
    const bodyPress = getToastBodyPress(options.actionProps);
    expect(bodyPress).toEqual(expect.any(Function));
    bodyPress?.();
    expect(openThreadMock).toHaveBeenCalledWith("thread-1", {
      focusComposer: true,
      switchWorkspace: true,
    });
  });

  it("falls back to projectName when threadTitle is empty", () => {
    showUserNotification(
      notification({
        category: "needsAttention",
        status: "needs_approval",
        threadTitle: "   ",
      }),
    );

    expect(toastMock.warning).toHaveBeenCalledWith("Repo", {
      actionProps: {
        children: "Open",
        onPress: expect.any(Function),
        variant: "secondary",
      },
      description: "Needs approval",
      timeout: 6000,
    });
    const options = toastMock.warning.mock.calls[0]?.[1] as { actionProps?: unknown };
    expect(getToastBodyPress(options.actionProps)).toEqual(expect.any(Function));
  });

  it("falls back to statusLabel as title when both threadTitle and projectName are blank", () => {
    showUserNotification(
      notification({
        category: "done",
        status: "finished",
        projectName: " ",
        threadTitle: "",
      }),
    );

    expect(toastMock.success).toHaveBeenCalledWith("Finished", {
      actionProps: {
        children: "Open",
        onPress: expect.any(Function),
        variant: "secondary",
      },
      description: undefined,
      timeout: 6000,
    });
  });

  it("does not count the placeholder of a thread in its own window as showing it", () => {
    appState.current = {
      view: { kind: "thread", panes: ["thread-1"] },
      projects: [],
      threads: [{ id: "thread-1" }],
    };
    showUserNotification(notification());
    expect(toastMock.success).not.toHaveBeenCalled();

    threadsInOtherWindows.add("thread-1");
    showUserNotification(notification());
    expect(toastMock.success).toHaveBeenCalledOnce();
  });

  it("opens a thread in its own window by focusing that window", () => {
    const thread = { id: "thread-1" };
    appState.current = {
      view: { kind: "thread", panes: ["other"] },
      projects: [],
      threads: [thread],
    };
    threadsInOtherWindows.add("thread-1");
    showUserNotification(notification());

    const [, options] = toastMock.success.mock.calls[0]! as [
      string,
      { actionProps: { onPress(): void } },
    ];
    options.actionProps.onPress();
    getToastBodyPress(options.actionProps)?.();

    expect(openThreadWindowMock).toHaveBeenCalledTimes(2);
    expect(openThreadWindowMock).toHaveBeenCalledWith(thread);
    expect(openThreadMock).not.toHaveBeenCalled();
  });

  it("respects client notificationsEnabled and notificationStatuses preferences", () => {
    sharedSettingsState.current.notificationsEnabled = false;
    showUserNotification(notification({ category: "done" }));
    expect(toastMock.success).not.toHaveBeenCalled();

    sharedSettingsState.current.notificationsEnabled = true;
    sharedSettingsState.current.notificationStatuses = {
      done: false,
      needsAttention: true,
      error: true,
    };
    showUserNotification(notification({ category: "done" }));
    expect(toastMock.success).not.toHaveBeenCalled();

    showUserNotification(notification({ category: "error", status: "error" }));
    expect(toastMock.danger).toHaveBeenCalledOnce();
  });

  it("suppresses L2 CLI terminal_parse notifications on this client when notifyL2Cli is off", () => {
    appState.current = {
      view: { kind: "home" },
      projects: [],
      threads: [
        { id: "cli-thread", threadStatusSource: "terminal_parse" },
        { id: "structured-thread", threadStatusSource: "structured" },
      ],
    };
    sharedSettingsState.current.notifyL2Cli = false;

    showUserNotification(notification({ threadId: "cli-thread" }));
    expect(toastMock.success).not.toHaveBeenCalled();

    showUserNotification(notification({ threadId: "structured-thread" }));
    expect(toastMock.success).toHaveBeenCalledOnce();

    sharedSettingsState.current.notifyL2Cli = true;
    showUserNotification(notification({ threadId: "cli-thread" }));
    expect(toastMock.success).toHaveBeenCalledTimes(2);
  });
});

describe("notification sound", () => {
  beforeEach(() => {
    sharedSettingsState.current = {
      notificationsEnabled: true,
      notificationSound: true,
      notificationFilter: "all",
      notificationStatuses: { done: true, needsAttention: true, error: true },
      notifyL2Cli: true,
    };
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    toastMock.success.mockClear();
  });

  it("swallows a blocked Audio.play() rejection instead of leaving it unhandled", async () => {
    const play = vi.fn<() => Promise<void>>(() =>
      Promise.reject(new DOMException("denied", "NotAllowedError")),
    );
    vi.stubGlobal(
      "Audio",
      class {
        volume = 1;
        play = play;
      },
    );

    showUserNotification(notification());

    expect(play).toHaveBeenCalledOnce();
    await Promise.resolve();
  });
});

describe("showUserNotification native path", () => {
  beforeEach(() => {
    sharedSettingsState.current = {
      notificationsEnabled: true,
      notificationSound: false,
      notificationFilter: "unfocused",
      notificationStatuses: { done: true, needsAttention: true, error: true },
      notifyL2Cli: true,
    };
    capabilityState.current.osNotifications = true;
    bridgeMock.remote = false;
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    bridgeMock.showNotification.mockClear();
    bridgeMock.showNotification.mockResolvedValue(true);
  });

  it("shows a native OS notification through the bridge when the window is unfocused", () => {
    showUserNotification(notification());

    expect(bridgeMock.showNotification).toHaveBeenCalledWith({
      title: "Repo",
      body: "Thread\nFinished · Waiting for your input",
      threadId: "thread-1",
    });
  });

  it("hides the native OS notification when the host does not declare osNotifications", () => {
    capabilityState.current.osNotifications = false;
    showUserNotification(notification());

    expect(bridgeMock.showNotification).not.toHaveBeenCalled();
  });

  it("swallows native notification IPC failures", async () => {
    bridgeMock.showNotification.mockRejectedValueOnce(new Error("boom"));
    showUserNotification(notification());
    await Promise.resolve();

    expect(bridgeMock.showNotification).toHaveBeenCalledOnce();
  });
});

describe("showUserNotification PWA path", () => {
  beforeEach(() => {
    sharedSettingsState.current = {
      notificationsEnabled: true,
      notificationSound: false,
      notificationFilter: "unfocused",
      notificationStatuses: { done: true, needsAttention: true, error: true },
      notifyL2Cli: true,
    };
    bridgeMock.remote = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    bridgeMock.showNotification.mockClear();
  });

  it("shows a browser notification instead of calling desktop notification IPC", () => {
    const { notifications } = installBrowserNotification();
    showUserNotification(notification());

    expect(bridgeMock.showNotification).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      title: "Repo",
      options: {
        body: "Thread\nFinished · Waiting for your input",
        silent: true,
      },
    });

    notifications[0]!.onclick?.();

    expect(bridgeMock.focusWindow).toHaveBeenCalledOnce();
    expect(openThreadMock).toHaveBeenCalledWith("thread-1", {
      focusComposer: true,
      switchWorkspace: true,
    });
    expect(notifications[0]!.close).toHaveBeenCalledOnce();
  });

  it("suppresses L2 CLI browser notifications in PWA when notifyL2Cli is off", () => {
    const { notifications } = installBrowserNotification();
    appState.current = {
      view: { kind: "home" },
      projects: [],
      threads: [{ id: "thread-1", threadStatusSource: "terminal_parse" }],
    };
    sharedSettingsState.current.notifyL2Cli = false;

    showUserNotification(notification());

    expect(notifications).toHaveLength(0);
  });

  it("requests browser notification permission before showing the notification", async () => {
    const { BrowserNotification, notifications } = installBrowserNotification("default");
    showUserNotification(notification());

    expect(BrowserNotification.requestPermission).toHaveBeenCalledOnce();
    expect(notifications).toHaveLength(0);

    await vi.waitFor(() => expect(notifications).toHaveLength(1));
  });
});
