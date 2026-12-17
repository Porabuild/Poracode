import "@/renderer/testUtils/clientDraftDatabase";
import { I18nProvider } from "@lingui/react";
import { i18n } from "@/renderer/i18n/i18n";
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { SideChatBootstrap } from "@/shared/ipc/sideChat";
import { setAuxiliaryThreadIds } from "@/renderer/state/auxiliaryThreadWindows";
import { useComposerInputInbox } from "@/renderer/state/composerInputInbox";
import {
  hasStoredClientDraftAsset,
  reclaimClientDraftAssets,
  resolveClientDraftAssetPreview,
  stageClientDraftAsset,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
const mocks = vi.hoisted(() => ({
  launch: vi.fn<(...args: unknown[]) => Promise<void>>(),
  create: vi.fn<() => unknown>(),
  bind: vi.fn<(...args: unknown[]) => Promise<void>>(),
  settle: vi.fn<(...args: unknown[]) => Promise<void>>(),
  materialize: vi.fn<(...args: unknown[]) => Promise<unknown>>(
    async (_target, segments) => segments,
  ),
  applyRuntimeEvent: vi.fn<(...args: unknown[]) => void>(),
  updateThreadRuntime: vi.fn<(...args: unknown[]) => void>(),
  captureContext: vi.fn<() => Promise<{ conversationSnapshot: { text: string } }>>(),
  owned: ["child"] as string[],
  threads: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/renderer/actions/clientDraftSubmission", () => ({
  settleClientSubmission: mocks.settle,
  materializeDraftSegments: mocks.materialize,
}));
vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: {
    getState: () => ({
      threads: mocks.threads,
      createThread: mocks.create,
      deleteThread: vi.fn<() => void>(),
      openThread: vi.fn<() => void>(),
      applyRuntimeEvent: mocks.applyRuntimeEvent,
      updateThreadRuntime: mocks.updateThreadRuntime,
      requestChatScrollToPrompt: vi.fn<() => void>(),
    }),
  },
}));
vi.mock("@/renderer/state/useThread", () => ({
  useProject: () => ({ id: "project", remoteServerId: "host", remoteId: "host-project" }),
  useThread: () => undefined,
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    bindSideChatThread: mocks.bind,
    getSideChatThreadIds: async () => mocks.owned,
  }),
}));
vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: { getState: () => ({}) },
}));
// Side chats launch through the same action as every thread, on any host.
vi.mock("@/renderer/actions/threadLaunchActions", () => ({
  performInitialThreadLaunch: mocks.launch,
  markThreadLaunchFailed: vi.fn<() => void>(),
}));
vi.mock("@/renderer/actions/threadActions", () => ({
  openThread: vi.fn<() => void>(),
  reopenStoredThread: vi.fn<() => void>(),
  unloadStoredThread: vi.fn<() => void>(),
}));
vi.mock("@/renderer/state/chatRuntimePersister", () => ({
  hydrateThreadRuntimeItems: vi.fn<() => void>(),
}));
vi.mock("./sideChatPanelStore", () => ({ updateSideChatPanelDraft: vi.fn<() => void>() }));
vi.mock("./sideChatTurnContext", () => ({
  captureSideChatTurnContext: () => mocks.captureContext(),
}));
import { useSideChatSession } from "./useSideChatSession";
import { useSideChatLaunchState } from "./sideChatLaunchState";
function wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}
const entry = {
  id: "entry",
  title: "Side chat",
  prompt: "",
  context: null,
  source: {
    id: "parent",
    projectId: "project",
    agentKind: "neutral-gui",
    config: {},
    title: "Parent",
    remoteServerId: "host",
    remoteId: "host-parent",
  },
} as SideChatBootstrap;
beforeEach(() => {
  vi.clearAllMocks();
  useComposerInputInbox.setState({ itemsByComposer: {} });
  setAuxiliaryThreadIds([]);
  useSideChatLaunchState.setState({ threadIds: new Set() });
  mocks.threads = [];
  mocks.owned = ["child"];
  mocks.launch.mockReset().mockResolvedValue();
  mocks.settle.mockResolvedValue();
  mocks.materialize.mockReset().mockImplementation(async (_target, segments) => segments);
  mocks.bind.mockResolvedValue();
  mocks.captureContext
    .mockReset()
    .mockResolvedValue({ conversationSnapshot: { text: "latest parent" } });
  mocks.create.mockImplementation(() => {
    const row = {
      id: "child",
      projectId: "project",
      agentKind: "neutral-gui",
      config: {},
      title: "Side chat",
      presentationMode: "gui",
      remoteServerId: "host",
      remoteId: "host-child",
    };
    mocks.threads.push(row);
    return row;
  });
});
it("starts a fresh side chat in normal mode when its parent is in Plan", async () => {
  const source: SideChatBootstrap["source"] = {
    ...entry.source,
    config: { model: "test", mode: "plan" },
  };
  const hook = renderHook(() => useSideChatSession({ ...entry, source }, "panel"), { wrapper });
  expect(hook.result.current.selection.config).toEqual({ model: "test", mode: "agent" });
  await act(async () => {
    await hook.result.current.start("question");
  });
  expect(mocks.create).toHaveBeenCalledWith(
    expect.objectContaining({ config: { model: "test", mode: "agent" } }),
  );
  expect(source.config.mode).toBe("plan");
  hook.unmount();
});

it("keeps an explicitly selected Plan mode on the same side-chat draft", () => {
  const selection: SideChatBootstrap["selection"] = {
    agentKind: "neutral-gui",
    config: { model: "test", mode: "plan" },
  };
  const hook = renderHook(() => useSideChatSession({ ...entry, selection }, "panel"), { wrapper });
  expect(hook.result.current.selection).toEqual(selection);
  hook.unmount();
});

it("keeps a hidden panel's pending launch in flight and prevents remount from duplicating it", async () => {
  let finish!: () => void;
  mocks.launch.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const first = renderHook(() => useSideChatSession(entry, "panel"), { wrapper });
  let pending!: Promise<void>;
  await act(async () => {
    pending = first.result.current.start("question");
    await Promise.resolve();
  });
  expect(mocks.launch).toHaveBeenCalledTimes(1);
  // The launch carries the paired host's thread identity.
  expect(mocks.launch).toHaveBeenCalledWith(
    expect.objectContaining({ thread: expect.objectContaining({ id: "child" }) }),
  );
  setAuxiliaryThreadIds(["child"]);
  first.unmount();
  const restored = renderHook(
    () => useSideChatSession({ ...entry, existingThreadId: "child", prompt: "question" }, "panel"),
    { wrapper },
  );
  expect(restored.result.current.busy).toBe(true);
  await act(async () => {
    await restored.result.current.start("question");
  });
  expect(mocks.launch).toHaveBeenCalledTimes(1);
  expect(mocks.create).toHaveBeenCalledTimes(1);
  setAuxiliaryThreadIds([]);
  await act(async () => {
    finish();
    await pending;
  });
  expect(restored.result.current.busy).toBe(false);
  restored.unmount();
});

it("never submits typed draft updates or restored unsent text automatically", () => {
  const hook = renderHook(({ entry: inputEntry }) => useSideChatSession(inputEntry, "panel"), {
    wrapper,
    initialProps: { entry },
  });
  act(() => {
    hook.result.current.setPrompt("typed question");
  });
  hook.rerender({ entry: { ...entry, prompt: "typed question" } });
  expect(mocks.launch).not.toHaveBeenCalled();
  hook.unmount();
  const restored = renderHook(
    () => useSideChatSession({ ...entry, prompt: "typed question", autoStart: false }, "panel"),
    { wrapper },
  );
  expect(mocks.launch).not.toHaveBeenCalled();
  restored.unmount();
});

it.each(["panel", "window"] as const)(
  "adds selection chips to a live %s draft without replacing or submitting text",
  (surface) => {
    const hook = renderHook(() => useSideChatSession({ ...entry, autoStart: false }, surface), {
      wrapper,
    });
    act(() => hook.result.current.setPrompt("unsent draft"));
    act(() =>
      useComposerInputInbox
        .getState()
        .enqueue("side-chat:entry", [{ kind: "text", content: "quote", selection: true }]),
    );
    expect(hook.result.current.prompt).toBe("unsent draft");
    expect(hook.result.current.draftSegments).toEqual([
      { kind: "text", content: "quote", selection: true },
    ]);
    expect(useComposerInputInbox.getState().itemsByComposer["side-chat:entry"]).toBeUndefined();
    expect(mocks.launch).not.toHaveBeenCalled();
    hook.unmount();
    expect(mocks.bind).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "quote\n\nunsent draft",
        segments: [{ kind: "text", content: "quote", selection: true }],
      }),
    );
  },
);

it("restores a side draft with its selected text separate from the typed question", () => {
  const hook = renderHook(
    () =>
      useSideChatSession(
        {
          ...entry,
          autoStart: false,
          prompt: "first\n\nsecond\n\nquestion",
          segments: [
            { kind: "text", content: "first", selection: true },
            { kind: "text", content: "second", selection: true },
          ],
        },
        "panel",
      ),
    { wrapper },
  );
  expect(hook.result.current.prompt).toBe("question");
  expect(hook.result.current.draftSegments).toHaveLength(2);
  expect(mocks.launch).not.toHaveBeenCalled();
  hook.unmount();
});

it("never creates a new thread over a retained child that is outside the resident catalog", async () => {
  const hook = renderHook(
    () =>
      useSideChatSession({ ...entry, existingThreadId: "saved-child", autoStart: false }, "panel"),
    { wrapper },
  );
  expect(hook.result.current.threadId).toBe("saved-child");
  await act(async () => {
    await hook.result.current.start("follow-up");
  });
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.launch).not.toHaveBeenCalled();
  hook.unmount();
});

it("settles a child closed during binding as a definite pre-launch cancellation", async () => {
  let finish!: () => void;
  mocks.bind.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const hook = renderHook(() => useSideChatSession({ ...entry, autoStart: false }, "panel"), {
    wrapper,
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = hook.result.current.start("retained question");
    await Promise.resolve();
  });
  expect(mocks.bind).toHaveBeenCalledOnce();
  mocks.owned = [];
  hook.unmount();
  await act(async () => {
    finish();
    await pending;
  });
  expect(mocks.launch).not.toHaveBeenCalled();
  expect(mocks.settle).toHaveBeenCalledWith(entry.id, "failed");
});

it("transitions to the thread view and paints the optimistic message before context or launch settles", async () => {
  let resolveContext!: (value: { conversationSnapshot: { text: string } }) => void;
  let resolveLaunch!: () => void;
  mocks.captureContext.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveContext = resolve;
    }),
  );
  mocks.launch.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      resolveLaunch = resolve;
    }),
  );
  const hook = renderHook(() => useSideChatSession({ ...entry, autoStart: false }, "panel"), {
    wrapper,
  });
  let pending!: Promise<void>;
  act(() => {
    pending = hook.result.current.start("instant question");
  });
  // Before context capture or provider launch resolves, threadId is set and the
  // optimistic user_message + working status are already painted!
  expect(hook.result.current.threadId).toBe("child");
  expect(mocks.applyRuntimeEvent).toHaveBeenCalledWith(
    "child",
    expect.objectContaining({ type: "item.started", itemType: "user_message" }),
  );
  expect(mocks.updateThreadRuntime).toHaveBeenCalledWith(
    "child",
    expect.objectContaining({ status: "working", attention: "working" }),
  );
  expect(mocks.launch).not.toHaveBeenCalled();

  await act(async () => {
    resolveContext({ conversationSnapshot: { text: "parent context" } });
    await Promise.resolve();
  });
  expect(mocks.launch).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: "instant question",
      userMessageItemId: expect.stringMatching(/^user-/),
      clientContext: { conversationSnapshot: { text: "parent context" } },
    }),
  );
  await act(async () => {
    resolveLaunch();
    await pending;
  });
  hook.unmount();
});

it("warms previews, retains draft assets across async bind/context, and updates optimistic content on materialization", async () => {
  const createObjectURL = vi.fn<(source: Blob) => string>(() => "blob:sidechat-draft-1");
  const revokeObjectURL = vi.fn<(url: string) => void>();
  const prevCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const prevRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  try {
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      "Side Shot.png",
    );
    await staged.saved;

    let notifyCaptureStarted!: () => void;
    const captureStarted = new Promise<void>((resolve) => {
      notifyCaptureStarted = resolve;
    });
    let releaseContext!: (value: { conversationSnapshot: { text: string } }) => void;
    mocks.captureContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          notifyCaptureStarted();
          releaseContext = resolve;
        }),
    );
    mocks.materialize.mockResolvedValueOnce([
      { kind: "attachment", path: "/remote/sidechat/Side Shot.png", mimeType: "image/png" },
      { kind: "text", content: "Inspect this" },
    ]);

    const hook = renderHook(() => useSideChatSession({ ...entry, autoStart: false }, "panel"), {
      wrapper,
    });
    const segments = [
      { kind: "attachment" as const, path: staged.path, mimeType: "image/png" },
      { kind: "text" as const, content: "Inspect this" },
    ];
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.start("Inspect this", segments);
      await captureStarted;
    });

    expect(hook.result.current.threadId).toBe("child");
    expect(resolveClientDraftAssetPreview(staged.path)).toBe("blob:sidechat-draft-1");
    // Simulating composer unmount releasing its lease while bind/context are pending.
    await expect(reclaimClientDraftAssets([staged.path], new Set())).resolves.toEqual([]);
    expect(await hasStoredClientDraftAsset(staged.path)).toBe(true);

    await act(async () => {
      releaseContext({ conversationSnapshot: { text: "parent" } });
      await pending;
    });

    expect(mocks.applyRuntimeEvent).toHaveBeenCalledWith(
      "child",
      expect.objectContaining({
        type: "item.updated",
        payload: expect.objectContaining({
          content: expect.arrayContaining([
            expect.objectContaining({ path: "/remote/sidechat/Side Shot.png" }),
          ]),
        }),
      }),
    );
    hook.unmount();
  } finally {
    if (prevCreate) Object.defineProperty(URL, "createObjectURL", prevCreate);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (prevRevoke) Object.defineProperty(URL, "revokeObjectURL", prevRevoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  }
});
