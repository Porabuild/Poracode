import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

const mocks = vi.hoisted(() => ({
  closeThread: vi.fn<(payload: { threadId: string }) => Promise<void>>(async () => undefined),
  pairedSettings: {} as Record<string, { staleThreadUnloadMinutes?: number }>,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    closeThread: mocks.closeThread,
    closeThreadWindow: vi.fn<() => Promise<void>>(async () => undefined),
    appendUsageEvents: vi.fn<() => Promise<void>>(async () => undefined),
  }),
}));

vi.mock("@/renderer/state/pairedHostSettings", () => ({
  readPairedHostSettings: (key: string) => mocks.pairedSettings[key],
}));

vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: {
    getState: () => ({
      servers: [],
      runtime: {},
      sendThreadCommand: vi.fn<() => Promise<void>>(async () => undefined),
      refreshServer: vi.fn<() => Promise<void>>(async () => undefined),
      scheduleServerRefresh: vi.fn<() => void>(),
    }),
  },
}));

import { sweepStaleThreads } from "./threadActions";

function makeIdleResumableThread(overrides: Partial<Thread>): Thread {
  return {
    id: "thread-local",
    projectId: "project-1",
    title: "Idle thread",
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    sessionRef: { providerSessionId: "sess-1", discoveredAt: "2026-01-01T00:00:00.000Z" },
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("sweepStaleThreads per-host threshold", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pairedSettings = {};
    useSharedSettings.setState({ staleThreadUnloadMinutes: 60 });
    useAppStore.setState((state) => ({
      ...state,
      view: { kind: "home" },
      threads: [],
      lastViewedAtByThreadId: {},
    }));
  });

  it("uses each owning host's staleThreadUnloadMinutes instead of one global threshold", () => {
    const twentyMinutesAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    const localThread = makeIdleResumableThread({
      id: "local-thread",
      updatedAt: twentyMinutesAgo,
    });
    const remoteShortThread = makeIdleResumableThread({
      id: "remote:host-short:thread:r1",
      remoteServerId: "host-short",
      remoteId: "r1",
      updatedAt: twentyMinutesAgo,
    });
    const remoteDisabledThread = makeIdleResumableThread({
      id: "remote:host-off:thread:r2",
      remoteServerId: "host-off",
      remoteId: "r2",
      updatedAt: twentyMinutesAgo,
    });

    // Local threshold is 60 min (not stale), host-short is 10 min (stale), host-off is 0 (disabled).
    useSharedSettings.setState({ staleThreadUnloadMinutes: 60 });
    mocks.pairedSettings = {
      "host-short": { staleThreadUnloadMinutes: 10 },
      "host-off": { staleThreadUnloadMinutes: 0 },
    };
    useAppStore.setState((state) => ({
      ...state,
      threads: [localThread, remoteShortThread, remoteDisabledThread],
    }));

    sweepStaleThreads();

    expect(mocks.closeThread).toHaveBeenCalledExactlyOnceWith({
      threadId: "remote:host-short:thread:r1",
    });
  });

  it("unloads local stale threads using the local host threshold", () => {
    const ninetyMinutesAgo = new Date(Date.now() - 90 * 60_000).toISOString();
    useSharedSettings.setState({ staleThreadUnloadMinutes: 60 });
    useAppStore.setState((state) => ({
      ...state,
      threads: [makeIdleResumableThread({ id: "local-old", updatedAt: ninetyMinutesAgo })],
    }));

    sweepStaleThreads();

    expect(mocks.closeThread).toHaveBeenCalledExactlyOnceWith({ threadId: "local-old" });
  });
});
