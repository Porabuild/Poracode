import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, PromptSegment, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID, HOME_PROJECT_NAME } from "@/shared/homeScope";
import type { PersistedRuntimeItem } from "@/shared/ipc";
import {
  RemoteClientError,
  RemoteBoundedReadProtocolError,
  RemoteDesktopClient,
  type RemoteBoundedThreadHistoryResult,
  type RemoteFetch,
} from "@/shared/remote/client";
import {
  encodeBoundCrossHostThreadReference,
  parsePortableCrossHostThreadReference,
  type CrossHostReadRelayRegistration,
} from "@/shared/contracts/appCrossHostThreadRead";
import { useAppStore } from "@/renderer/state/appStore";
import {
  bridgeThreadInputSegments,
  remoteProjectId,
  remoteThreadId,
} from "@/renderer/state/remoteProjection";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import {
  clearManagedParentAuthority,
  publishManagedParentAuthority,
} from "@/renderer/state/remoteServers/managedLoopbackOwner";
import {
  materializeCrossHostThreadMentions,
  parseProjectedRemoteThreadId,
} from "./crossHostThreadMention";
import { readCrossHostThread } from "./crossHostThreadRead";

const mocks = vi.hoisted(() => ({
  entityHost:
    vi.fn<(entity: { id: string; remoteServerId?: string; remoteId?: string }) => unknown>(),
  remoteBridgeClient: null as {
    boundedThreadHistory: (threadId: string) => Promise<RemoteBoundedThreadHistoryResult>;
  } | null,
  windowKind: "main" as "main" | "quickComposer" | "sideChat" | "thread",
}));

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  readBridge: () => ({ windowKind: mocks.windowKind }),
}));

vi.mock("@/renderer/state/entityHost", () => ({
  entityHost: mocks.entityHost,
}));
vi.mock("@/renderer/browser/remoteBridge", () => ({
  getRemoteBridgeClient: () => mocks.remoteBridgeClient,
}));
vi.mock("@/renderer/state/remote/historyNoticeCapability", () => ({
  hostSupportsRuntimeHistoryNoticesFor: () => false,
}));

const originalAppState = useAppStore.getState();
const originalSettings = useSharedSettings.getState();

function makeManagedRelayClient() {
  return {
    registerCrossHostReadRelay: async (registration: CrossHostReadRelayRegistration) =>
      encodeBoundCrossHostThreadReference({
        sourceHostId: registration.sourceHostId,
        sourceThreadId: registration.sourceThreadId,
        grantId: registration.grantId,
        brokerEpoch: "0529e0a1-37dc-4db8-a167-980e2d2422ea",
        owner: "A".repeat(43),
        responder: registration.responder,
        proof: "B".repeat(43),
      }),
  };
}

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    projectId: HOME_PROJECT_ID,
    title: overrides.id,
    agentKind: "claude",
    config: { model: "sonnet" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-11-11T00:00:00.000Z",
    updatedAt: "2026-11-11T00:00:00.000Z",
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> & { id: string }): Project {
  return {
    name: overrides.id,
    location: { kind: "windows", path: `C:\\${overrides.id}` },
    createdAt: "2026-11-11T00:00:00.000Z",
    ...overrides,
  };
}

function makeSourceThread(id: string): Thread {
  const owner = parseProjectedRemoteThreadId(id);
  return makeThread({
    id,
    ...(owner ? { remoteServerId: owner.desktopId, remoteId: owner.remoteId } : {}),
  });
}

beforeEach(() => {
  mocks.entityHost.mockReset();
  mocks.remoteBridgeClient = null;
  mocks.windowKind = "main";
  useRemoteServersStore.setState({
    servers: [
      {
        connectionId: "env-mac",
        desktopId: "desktop-mac",
        label: "Poracode on MacBook",
        endpoint: "http://127.0.0.1:4100/api/environments/mac/proxy",
        accessToken: "token",
        scopes: ["session:read"],
        transport: {
          kind: "environment",
          environmentId: "mac",
          managedHostDesktopId: "local",
          childDesktopId: "desktop-mac",
        },
      },
    ],
  });
  useAppStore.setState({
    projects: [
      makeProject({ id: HOME_PROJECT_ID, name: HOME_PROJECT_NAME }),
      makeProject({
        id: remoteProjectId("env-mac", HOME_PROJECT_ID),
        name: HOME_PROJECT_NAME,
        remoteServerId: "env-mac",
        remoteId: HOME_PROJECT_ID,
        location: { kind: "posix", path: "/Users/me", remoteServerId: "env-mac" },
      }),
    ],
    threads: [],
    runtimeItemIdsByThread: {},
    runtimeItemsByIdByThread: {},
  });
});

afterEach(async () => {
  await dynamicActivate("en");
  clearManagedParentAuthority();
  useRemoteServersStore.setState({ servers: [], runtime: {} });
  useAppStore.setState(originalAppState, true);
  useSharedSettings.setState(originalSettings, true);
});

describe("crossHostThreadMention", () => {
  it.each([
    { available: undefined, defer: true, resumable: true, hasSessionRef: false, live: true },
    { available: undefined, defer: true, resumable: false, hasSessionRef: true, live: true },
    { available: false, defer: true, resumable: true, hasSessionRef: true, live: false },
    { available: undefined, defer: false, resumable: true, hasSessionRef: false, live: false },
    { available: undefined, defer: true, resumable: false, hasSessionRef: false, live: false },
  ])(
    "defers a resumable thread's unknown availability only with explicit retry support: %j",
    async ({ available, defer, resumable, hasSessionRef, live }) => {
      publishManagedParentAuthority({
        hostDesktopId: "local",
        endpoint: "http://localhost",
        sshEnvironments: false,
        crossHostThreadReads: true,
        scopes: [],
        client: makeManagedRelayClient() as never,
        accessToken: () => undefined,
      });
      useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
      const sourceId = remoteThreadId("env-mac", "source");
      useAppStore.setState({
        threads: [makeSourceThread(sourceId)],
        crossHostThreadReadsAvailableByThreadId:
          available === undefined ? {} : { local: available },
      });
      mocks.entityHost.mockImplementation((entity) =>
        entity.id === "local"
          ? { kind: "managed", hostId: "local" }
          : {
              hostId: "source",
              isConnected: () => true,
              isCurrent: () => true,
              withClient: (run: (client: unknown) => Promise<unknown>) =>
                run({
                  environment: async () => ({ desktopId: "desktop-mac" }),
                  boundedThreadConversationItems: async () => ({ items: [], nextCursor: null }),
                  boundedThreadHistory: async () => ({
                    page: { thread: makeThread({ id: "source" }), runtimeItems: [] },
                  }),
                }),
              projectThread: (thread: Thread) => thread,
              projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
            },
      );
      const uploadBytes = vi.fn<() => Promise<string>>(async () => "/attachment.md");
      const outgoing = await materializeCrossHostThreadMentions({
        target: makeThread({
          id: "local",
          status: "inactive",
          canResumeWithConfig: resumable,
          ...(hasSessionRef
            ? { sessionRef: { providerSessionId: "saved", discoveredAt: "2026-11-11T00:00:00Z" } }
            : {}),
        }),
        segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
        uploadBytes,
        deferReadThreadAvailability: defer,
      });
      expect(outgoing[0]?.kind).toBe(live ? "thread" : "attachment");
      expect(uploadBytes).toHaveBeenCalledTimes(live ? 0 : 1);
    },
  );

  it("defers a project draft's tool decision only for the retry-safe launch lane", async () => {
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
    const sourceId = remoteThreadId("env-mac", "source");
    useAppStore.setState({ threads: [makeSourceThread(sourceId)] });
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "project"
        ? { kind: "managed" }
        : {
            hostId: "source",
            isConnected: () => true,
            isCurrent: () => true,
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({
                environment: async () => ({ desktopId: "desktop-mac" }),
                boundedThreadConversationItems: async () => ({ items: [], nextCursor: null }),
                boundedThreadHistory: async () => ({
                  page: { thread: makeThread({ id: "source" }), runtimeItems: [] },
                }),
              }),
            projectThread: (thread: Thread) => thread,
            projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
          },
    );
    const target = makeProject({ id: "project" });
    const segments: PromptSegment[] = [{ kind: "thread", threadId: sourceId, title: "Source" }];
    const uploadBytes = vi.fn<() => Promise<string>>(async () => "/attachment.md");
    const live = await materializeCrossHostThreadMentions({
      target,
      segments,
      uploadBytes,
      deferReadThreadAvailability: true,
      targetThreadId: "draft-target",
    });
    expect(live[0]).toMatchObject({ kind: "thread", title: "Source" });
    expect(
      parsePortableCrossHostThreadReference(
        (live[0] as Extract<PromptSegment, { kind: "thread" }>).threadId,
      ),
    ).toMatchObject({
      sourceHostId: "desktop-mac",
      sourceThreadId: "source",
    });
    expect(uploadBytes).not.toHaveBeenCalled();
    expect(
      await materializeCrossHostThreadMentions({
        target,
        segments,
        uploadBytes,
        forceSnapshot: true,
      }),
    ).toEqual([
      { kind: "attachment", path: "/attachment.md", mimeType: "text/markdown" },
      { kind: "text", content: "@Source" },
    ]);
    expect(uploadBytes).toHaveBeenCalledOnce();
  });
  it("keeps a connected cross-host mention for a capable managed desktop", async () => {
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
    useAppStore.setState({
      threads: [makeSourceThread(remoteThreadId("env-mac", "source"))],
      threadMentionToolsAvailableByThreadId: { local: true },
      crossHostThreadReadsAvailableByThreadId: { local: true },
    });
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local"
        ? { kind: "managed" }
        : {
            hostId: "source",
            isConnected: () => true,
            isCurrent: () => true,
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({
                environment: async () => ({ desktopId: "desktop-mac" }),
                boundedThreadConversationItems: async () => ({ items: [], nextCursor: null }),
              }),
          },
    );
    const target = makeThread({ id: "local" });
    const segments: PromptSegment[] = [
      { kind: "thread", threadId: remoteThreadId("env-mac", "source"), title: "Source" },
    ];
    const uploadBytes = vi.fn<(name: string, data: Uint8Array) => Promise<string>>();
    const outgoing = await materializeCrossHostThreadMentions({ target, segments, uploadBytes });
    expect(
      parsePortableCrossHostThreadReference(
        (outgoing[0] as Extract<PromptSegment, { kind: "thread" }>).threadId,
      ),
    ).toMatchObject({
      sourceHostId: "desktop-mac",
      sourceThreadId: "source",
    });
    expect(uploadBytes).not.toHaveBeenCalled();
    expect(bridgeThreadInputSegments(target, segments)).toEqual(segments);
  });

  it("keeps browser source reads valid when only the paired server label changes", async () => {
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
    useAppStore.setState({
      threads: [makeThread({ id: "source" })],
      crossHostThreadReadsAvailableByThreadId: { local: true },
    });
    let renamed = false;
    const client = {
      environment: async () => ({ desktopId: "desktop-mac" }),
      boundedThreadConversationItems: async () => {
        if (!renamed) {
          renamed = true;
          useRemoteServersStore.getState().renameServer("env-mac", "Renamed Mac");
        }
        return { items: [], nextCursor: null };
      },
    };
    mocks.remoteBridgeClient = client as never;
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local" ? { kind: "managed" } : undefined,
    );
    const uploadBytes = vi.fn<() => Promise<string>>();
    const outgoing = await materializeCrossHostThreadMentions({
      target: makeThread({ id: "local" }),
      segments: [{ kind: "thread", threadId: "source", title: "Source" }],
      uploadBytes,
    });
    const reference = (outgoing[0] as Extract<PromptSegment, { kind: "thread" }>).threadId;
    expect(parsePortableCrossHostThreadReference(reference)?.sourceHostId).toBe("desktop-mac");
    expect(
      await readCrossHostThread({ version: 1, threadId: reference, receivingThreadId: "local" }),
    ).toMatchObject({ messageCount: 0 });
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it("refuses a mismatched source identity without exporting its history", async () => {
    await dynamicActivate("de");
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
    const sourceId = remoteThreadId("env-mac", "source");
    useAppStore.setState({
      threads: [makeSourceThread(sourceId)],
      crossHostThreadReadsAvailableByThreadId: { local: true },
    });
    const history = vi.fn<() => Promise<unknown>>(async () => ({}));
    const uploadBytes = vi.fn<(name: string, data: Uint8Array) => Promise<string>>();
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local"
        ? { kind: "managed" }
        : {
            hostId: "source",
            isConnected: () => true,
            isCurrent: () => true,
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({
                environment: async () => ({ desktopId: "wrong-host" }),
                boundedThreadHistory: history,
              }),
          },
    );
    await expect(
      materializeCrossHostThreadMentions({
        target: makeThread({ id: "local" }),
        segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
        uploadBytes,
      }),
    ).rejects.toMatchObject({
      code: "host_identity_mismatch",
      message: "Die Identität des Quellhosts stimmt nicht mit dem gekoppelten Host überein.",
    });
    expect(history).not.toHaveBeenCalled();
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it("localizes a mismatched history thread without changing its protocol error", async () => {
    await dynamicActivate("de");
    const sourceId = remoteThreadId("env-mac", "source");
    useAppStore.setState({
      threads: [makeSourceThread(sourceId)],
      crossHostThreadReadsAvailableByThreadId: { local: false },
    });
    const error = new RemoteBoundedReadProtocolError(
      "bounded_response_invalid",
      "The host returned history for a different thread.",
    );
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local"
        ? { kind: "managed" }
        : {
            hostId: "source",
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({ boundedThreadHistory: async () => Promise.reject(error) }),
          },
    );
    const uploadBytes = vi.fn<() => Promise<string>>();
    await expect(
      materializeCrossHostThreadMentions({
        target: makeThread({ id: "local" }),
        segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
        uploadBytes,
      }),
    ).rejects.toMatchObject({
      code: "bounded_read_protocol_error",
      violation: "bounded_response_invalid",
      message: "Der Host hat den Verlauf eines anderen Threads zurückgegeben.",
    });
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it("localizes a missing source identity during snapshot recovery", async () => {
    await dynamicActivate("de");
    const reference = encodeBoundCrossHostThreadReference({
      sourceHostId: "desktop-mac",
      sourceThreadId: "source",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
      brokerEpoch: "0529e0a1-37dc-4db8-a167-980e2d2422ea",
      owner: "A".repeat(43),
      responder: "managed",
      proof: "B".repeat(43),
    });
    await expect(
      materializeCrossHostThreadMentions({
        target: makeThread({ id: "local" }),
        segments: [{ kind: "thread", threadId: reference, title: "Source" }],
        uploadBytes: vi.fn<() => Promise<string>>(),
        forceSnapshot: true,
      }),
    ).rejects.toMatchObject({
      code: "host_identity_mismatch",
      message: "Die Identität des Quellhosts ist nicht verfügbar.",
    });
  });

  it.each([401, 403, 404, 409, 500, "malformed"] as const)(
    "surfaces managed registration %s without exporting a snapshot",
    async (status) => {
      publishManagedParentAuthority({
        hostDesktopId: "local",
        endpoint: "http://localhost",
        sshEnvironments: false,
        crossHostThreadReads: true,
        scopes: [],
        client:
          status === "malformed"
            ? new RemoteDesktopClient(
                "http://localhost",
                "test",
                async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
              )
            : ({
                registerCrossHostReadRelay: async () => {
                  throw new RemoteClientError("refused", status, "refused");
                },
              } as never),
        accessToken: () => undefined,
      });
      useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
      const sourceId = remoteThreadId("env-mac", "source");
      useAppStore.setState({
        threads: [makeSourceThread(sourceId)],
        crossHostThreadReadsAvailableByThreadId: { local: true },
      });
      const history = vi.fn<() => Promise<unknown>>(async () => ({}));
      const uploadBytes = vi.fn<() => Promise<string>>(async () => "/attachment.md");
      mocks.entityHost.mockImplementation((entity) =>
        entity.id === "local"
          ? { kind: "managed" }
          : {
              hostId: "source",
              isConnected: () => true,
              isCurrent: () => true,
              withClient: (run: (client: unknown) => Promise<unknown>) =>
                run({
                  environment: async () => ({ desktopId: "desktop-mac" }),
                  boundedThreadConversationItems: async () => ({ items: [], nextCursor: null }),
                  boundedThreadHistory: history,
                }),
            },
      );
      await expect(
        materializeCrossHostThreadMentions({
          target: makeThread({ id: "local" }),
          segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
          uploadBytes,
        }),
      ).rejects.toMatchObject({ status: status === "malformed" ? 500 : status });
      expect(history).not.toHaveBeenCalled();
      expect(uploadBytes).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "projected", change: "host" },
    { kind: "browser", change: "host" },
    { kind: "projected", change: "thread" },
  ] as const)(
    "pins the verified $kind source when $change changes during registration",
    async ({ kind, change }) => {
      let desktopId = "desktop-mac";
      let sourceThreadId = "source";
      publishManagedParentAuthority({
        hostDesktopId: "local",
        endpoint: "http://localhost",
        sshEnvironments: false,
        crossHostThreadReads: true,
        scopes: [],
        client: {
          registerCrossHostReadRelay: async () => {
            if (change === "host") desktopId = "wrong-host";
            else sourceThreadId = "wrong-thread";
            throw new Error("offline");
          },
        } as never,
        accessToken: () => undefined,
      });
      useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
      const sourceId = kind === "projected" ? remoteThreadId("env-mac", "source") : "source";
      useAppStore.setState({
        threads: [makeSourceThread(sourceId)],
        crossHostThreadReadsAvailableByThreadId: { local: true },
      });
      const history = vi.fn<() => Promise<unknown>>(async () => ({}));
      const client = {
        environment: async () => ({ desktopId }),
        boundedThreadConversationItems: async () => ({ items: [], nextCursor: null }),
        boundedThreadHistory: history,
      };
      if (kind === "browser") mocks.remoteBridgeClient = client as never;
      mocks.entityHost.mockImplementation((entity) =>
        entity.id === "local"
          ? { kind: "managed" }
          : kind === "projected"
            ? {
                hostId: sourceThreadId,
                isConnected: () => true,
                isCurrent: () => true,
                withClient: (run: (value: unknown) => Promise<unknown>) => run(client),
              }
            : undefined,
      );
      const uploadBytes = vi.fn<() => Promise<string>>(async () => "/attachment.md");
      await expect(
        materializeCrossHostThreadMentions({
          target: makeThread({ id: "local" }),
          segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
          uploadBytes,
        }),
      ).rejects.toMatchObject({ code: "host_identity_mismatch" });
      expect(history).not.toHaveBeenCalled();
      expect(uploadBytes).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "projected", change: "host" },
    { kind: "browser", change: "host" },
    { kind: "projected", change: "thread" },
  ] as const)(
    "keeps source identity during forced $kind snapshot recovery when $change changes",
    async ({ kind, change }) => {
      publishManagedParentAuthority({
        hostDesktopId: "local",
        endpoint: "http://localhost",
        sshEnvironments: false,
        crossHostThreadReads: true,
        scopes: [],
        client: makeManagedRelayClient() as never,
        accessToken: () => undefined,
      });
      useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
      const sourceId = kind === "projected" ? remoteThreadId("env-mac", "source") : "source";
      useAppStore.setState({
        threads: [makeSourceThread(sourceId)],
        crossHostThreadReadsAvailableByThreadId: { local: true },
      });
      let desktopId = "desktop-mac";
      let sourceThreadId = "source";
      const history = vi.fn<() => Promise<unknown>>(async () => ({}));
      const client = {
        environment: async () => ({ desktopId }),
        boundedThreadConversationItems: async () => ({ items: [], nextCursor: null }),
        boundedThreadHistory: history,
      };
      if (kind === "browser") mocks.remoteBridgeClient = client as never;
      mocks.entityHost.mockImplementation((entity) =>
        entity.id === "local"
          ? { kind: "managed" }
          : kind === "projected"
            ? {
                hostId: sourceThreadId,
                isConnected: () => true,
                isCurrent: () => true,
                withClient: (run: (value: unknown) => Promise<unknown>) => run(client),
              }
            : undefined,
      );
      const uploadBytes = vi.fn<() => Promise<string>>(async () => "/attachment.md");
      const target = makeThread({ id: "local" });
      const live = await materializeCrossHostThreadMentions({
        target,
        segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
        uploadBytes,
      });
      expect(
        parsePortableCrossHostThreadReference(
          (live[0] as Extract<PromptSegment, { kind: "thread" }>).threadId,
        )?.sourceHostId,
      ).toBe("desktop-mac");
      desktopId = change === "host" ? "wrong-host" : desktopId;
      sourceThreadId = change === "thread" ? "wrong-thread" : sourceThreadId;
      await expect(
        materializeCrossHostThreadMentions({
          target,
          segments: live,
          uploadBytes,
          forceSnapshot: true,
        }),
      ).rejects.toMatchObject({ code: "host_identity_mismatch" });
      expect(history).not.toHaveBeenCalled();
      expect(uploadBytes).not.toHaveBeenCalled();
    },
  );

  it.each([
    "legacy",
    "error",
    "disabled",
    "unknown",
    "disabled-during-probe",
    "settings-during-probe",
    "proof-unavailable",
    "project",
    "quickComposer",
    "sideChat",
    "thread",
  ])("keeps the snapshot for a %s source or target", async (reason) => {
    if (reason === "quickComposer" || reason === "sideChat" || reason === "thread")
      mocks.windowKind = reason;
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
    const sourceId = remoteThreadId("env-mac", "source");
    useAppStore.setState({
      threads: [makeSourceThread(sourceId)],
      threadMentionToolsAvailableByThreadId:
        reason === "unknown" ? {} : { local: reason !== "disabled" },
      crossHostThreadReadsAvailableByThreadId:
        reason === "unknown"
          ? {}
          : { local: reason !== "disabled" && reason !== "proof-unavailable" },
    });
    const probe = vi.fn<() => Promise<unknown>>(async () => {
      if (reason === "error") throw new Error("offline");
      if (reason === "legacy")
        throw new RemoteClientError("unsupported", 501, "thread_conversation_reads_unsupported");
      if (reason === "disabled-during-probe")
        useAppStore.setState({ crossHostThreadReadsAvailableByThreadId: { local: false } });
      if (reason === "settings-during-probe")
        useSharedSettings.setState({
          disabledBuiltInMcpTools: { "app-controls": ["read_thread"] },
        });
      return { items: [], nextCursor: null };
    });
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local" || entity.id === "project"
        ? { kind: "managed" }
        : {
            hostId: "source",
            isConnected: () => true,
            isCurrent: () => true,
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({
                environment: async () => ({ desktopId: "desktop-mac" }),
                boundedThreadConversationItems: probe,
                boundedThreadHistory: async () => ({
                  page: { thread: makeThread({ id: "source" }), runtimeItems: [] },
                }),
              }),
            projectThread: (thread: Thread) => thread,
            projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
          },
    );
    const result = await materializeCrossHostThreadMentions({
      target: reason === "project" ? makeProject({ id: "project" }) : makeThread({ id: "local" }),
      segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
      uploadBytes: async () => "/attachment.md",
    });
    expect(result).toEqual([
      { kind: "attachment", path: "/attachment.md", mimeType: "text/markdown" },
      { kind: "text", content: "@Source" },
    ]);
    expect(probe).toHaveBeenCalledTimes(
      ["legacy", "error", "disabled-during-probe", "settings-during-probe"].includes(reason)
        ? 1
        : 0,
    );
  });

  it.each([401, 403, 404, 409, 500])(
    "propagates an answered %s probe refusal even if the source then disconnects",
    async (status) => {
      publishManagedParentAuthority({
        hostDesktopId: "local",
        endpoint: "http://localhost",
        sshEnvironments: false,
        crossHostThreadReads: true,
        scopes: [],
        client: makeManagedRelayClient() as never,
        accessToken: () => undefined,
      });
      useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
      const sourceId = remoteThreadId("env-mac", "source");
      useAppStore.setState({
        threads: [makeSourceThread(sourceId)],
        threadMentionToolsAvailableByThreadId: { local: true },
        crossHostThreadReadsAvailableByThreadId: { local: true },
        runtimeItemIdsByThread: { [sourceId]: ["cached"] },
        runtimeItemsByIdByThread: {
          [sourceId]: {
            cached: {
              id: "cached",
              type: "user_message",
              state: "completed",
              streams: {},
              payload: { content: [{ kind: "text", text: "stale" }] },
            },
          },
        },
      });
      let disconnected = false;
      const refusal = new RemoteClientError("host refused", status, "refused", {
        cause: new TypeError("fetch failed"),
      });
      const withClient = vi.fn<(run: (client: unknown) => Promise<unknown>) => Promise<unknown>>(
        async (run) => {
          if (disconnected) throw new Error("offline");
          return run({
            environment: async () => ({ desktopId: "desktop-mac" }),
            boundedThreadConversationItems: async () => {
              disconnected = true;
              throw refusal;
            },
          });
        },
      );
      mocks.entityHost.mockImplementation((entity) =>
        entity.id === "local"
          ? { kind: "managed" }
          : {
              hostId: "source",
              isConnected: () => !disconnected,
              isCurrent: () => true,
              withClient,
            },
      );
      const uploadBytes = vi.fn<(fileName: string, data: Uint8Array) => Promise<string>>();
      await expect(
        materializeCrossHostThreadMentions({
          target: makeThread({ id: "local" }),
          segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
          uploadBytes,
        }),
      ).rejects.toBe(refusal);
      expect(withClient).toHaveBeenCalledOnce();
      expect(uploadBytes).not.toHaveBeenCalled();
    },
  );

  it("keeps the Markdown fallback for a managed desktop without the capability", async () => {
    mocks.entityHost.mockImplementation((entity) =>
      entity.id.startsWith("remote:")
        ? {
            hostId: "source",
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({
                boundedThreadHistory: async () => ({
                  page: { thread: makeThread({ id: "source" }), runtimeItems: [] },
                }),
              }),
            projectThread: (thread: Thread) => thread,
            projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
          }
        : { kind: "managed" },
    );
    const segments: PromptSegment[] = [
      { kind: "thread", threadId: remoteThreadId("env-mac", "source"), title: "Source" },
    ];
    const result = await materializeCrossHostThreadMentions({
      target: makeThread({ id: "local" }),
      segments,
      uploadBytes: async () => "/attachments/source.md",
    });
    expect(result).toEqual([
      { kind: "attachment", path: "/attachments/source.md", mimeType: "text/markdown" },
      { kind: "text", content: "@Source" },
    ]);
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    const paired = makeThread({
      id: remoteThreadId("other", "target"),
      remoteServerId: "other",
      remoteId: "target",
    });
    const pairedResult = await materializeCrossHostThreadMentions({
      target: paired,
      segments,
      uploadBytes: async () => "/attachments/paired.md",
    });
    expect(pairedResult).toEqual([
      { kind: "attachment", path: "/attachments/paired.md", mimeType: "text/markdown" },
      ...segments,
    ]);
  });

  it("retains the cached Markdown fallback when the source connection is missing", async () => {
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ servers: [] });
    const sourceId = remoteThreadId("env-mac", "source");
    useAppStore.setState({
      runtimeItemIdsByThread: { [sourceId]: ["u1"] },
      runtimeItemsByIdByThread: {
        [sourceId]: {
          u1: {
            id: "u1",
            type: "user_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "cached" }] },
            streams: {},
          },
        },
      },
    });
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local"
        ? { kind: "managed" }
        : {
            hostId: "source",
            withClient: async () => {
              throw new Error("offline");
            },
          },
    );
    let markdown = "";
    const result = await materializeCrossHostThreadMentions({
      target: makeThread({ id: "local" }),
      segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
      uploadBytes: async (_name, data) => {
        markdown = new TextDecoder().decode(data);
        return "/attachments/cached.md";
      },
    });
    expect(markdown).toContain("cached on this device");
    expect(result).toEqual([
      { kind: "attachment", path: "/attachments/cached.md", mimeType: "text/markdown" },
      { kind: "text", content: "@Source" },
    ]);
  });
  it("parses projected remote thread ids and ignores non-projected ids", () => {
    expect(parseProjectedRemoteThreadId("remote:env-mac:thread:t-5001")).toEqual({
      desktopId: "env-mac",
      remoteId: "t-5001",
    });
    expect(parseProjectedRemoteThreadId("local-thread")).toBeUndefined();
    expect(parseProjectedRemoteThreadId("remote::thread:t1")).toBeUndefined();
    expect(parseProjectedRemoteThreadId("remote:env-mac:thread:")).toBeUndefined();
  });

  it("leaves same-host mentions untouched for both local and remote environments", async () => {
    const uploadBytes = vi.fn<(fileName: string, data: Uint8Array) => Promise<string>>();
    const localTarget = makeThread({ id: "local-1" });
    const localSegments: PromptSegment[] = [
      { kind: "thread", threadId: "local-2", title: "Local sibling" },
    ];
    expect(
      await materializeCrossHostThreadMentions({
        target: localTarget,
        segments: localSegments,
        uploadBytes,
      }),
    ).toEqual(localSegments);

    const remoteTarget = makeThread({
      id: remoteThreadId("env-mac", "t1"),
      remoteServerId: "env-mac",
      remoteId: "t1",
    });
    const remoteSegments: PromptSegment[] = [
      { kind: "thread", threadId: remoteThreadId("env-mac", "t2"), title: "Mac sibling" },
    ];
    expect(
      await materializeCrossHostThreadMentions({
        target: remoteTarget,
        segments: remoteSegments,
        uploadBytes,
      }),
    ).toEqual(remoteSegments);
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it("treats a local row with a projected-looking ID as local when snapshotting", async () => {
    const id = remoteThreadId("env-mac", "source");
    useAppStore.setState({ threads: [makeThread({ id })] });
    const history = vi.fn<(threadId: string) => Promise<unknown>>(async (threadId) => ({
      page: {
        thread: makeThread({ id: threadId }),
        runtimeItems: [
          {
            id: "message",
            type: "user_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: threadId === id ? "local" : "remote" }] },
            streams: {},
          },
        ],
      },
    }));
    mocks.entityHost.mockImplementation((entity) => ({
      kind: entity.remoteServerId ? "paired" : "managed",
      hostId: entity.remoteId ?? entity.id,
      withClient: (run: (client: unknown) => Promise<unknown>) =>
        run({ boundedThreadHistory: history }),
      projectThread: (thread: Thread) => thread,
      projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
    }));
    const segments: PromptSegment[] = [{ kind: "thread", threadId: id, title: "Local" }];
    const uploadBytes = vi.fn<(name: string, data: Uint8Array) => Promise<string>>(
      async (_name, data) => new TextDecoder().decode(data),
    );
    expect(
      await materializeCrossHostThreadMentions({
        target: makeThread({ id: "target" }),
        segments,
        uploadBytes,
      }),
    ).toEqual(segments);
    expect(history).not.toHaveBeenCalled();
    await materializeCrossHostThreadMentions({
      target: makeThread({ id: "target" }),
      segments,
      uploadBytes,
      forceSnapshot: true,
    });
    expect(history).toHaveBeenCalledExactlyOnceWith(id, expect.anything());
    const markdown = await uploadBytes.mock.results[0]!.value;
    expect(markdown).toContain("local");
    expect(markdown).not.toContain("remote");
  });

  it("refuses a forced snapshot when the source returns a different thread", async () => {
    const sourceId = remoteThreadId("env-mac", "source");
    useAppStore.setState({ threads: [makeSourceThread(sourceId)] });
    const fetchHistory = vi.fn<RemoteFetch>(
      async () =>
        new Response(
          JSON.stringify({
            reads: "bounded-v1",
            snapshotSeq: 1,
            thread: makeThread({ id: "different" }),
            runtimeItems: [],
            runtimeNextCursor: null,
            completedTurns: [],
            completedTurnsNextCursor: null,
            contextUsage: null,
            updatedAt: "2026-11-11T00:00:00.000Z",
          }),
          { status: 200 },
        ),
    );
    const client = new RemoteDesktopClient("http://localhost", "token", fetchHistory);
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "target"
        ? { kind: "managed" }
        : {
            kind: "paired",
            hostId: "source",
            withClient: (run: (value: unknown) => unknown) => run(client),
          },
    );
    const uploadBytes = vi.fn<() => Promise<string>>();
    await expect(
      materializeCrossHostThreadMentions({
        target: makeThread({ id: "target" }),
        segments: [{ kind: "thread", threadId: sourceId, title: "Source" }],
        uploadBytes,
        forceSnapshot: true,
      }),
    ).rejects.toMatchObject({ code: "bounded_read_protocol_error" });
    expect(fetchHistory).toHaveBeenCalledOnce();
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it("snapshots local and foreign mentions after a confirmed unavailable-tool refusal", async () => {
    const foreignId = remoteThreadId("env-mac", "source");
    useAppStore.setState({
      threads: [makeThread({ id: "local-source" }), makeSourceThread(foreignId)],
    });
    const boundedThreadHistory = vi.fn<(threadId: string) => Promise<unknown>>(
      async (threadId) => ({
        page: {
          thread: makeThread({ id: threadId }),
          runtimeItems: [
            {
              id: `item-${threadId}`,
              type: "user_message",
              state: "completed",
              payload: { content: [{ kind: "text", text: `history of ${threadId}` }] },
              streams: {},
            },
          ],
        },
      }),
    );
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "project"
        ? { kind: "managed" }
        : {
            hostId: entity.remoteId ?? entity.id,
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({ boundedThreadHistory }),
            projectThread: (thread: Thread) => thread,
            projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
          },
    );
    const uploads: { name: string; markdown: string }[] = [];
    const result = await materializeCrossHostThreadMentions({
      target: makeProject({ id: "project" }),
      forceSnapshot: true,
      segments: [
        { kind: "thread", threadId: "local-source", title: "Local" },
        { kind: "thread", threadId: foreignId, title: "Remote" },
        { kind: "thread", threadId: "local-source", title: "Local" },
      ],
      uploadBytes: async (name, data) => {
        uploads.push({ name, markdown: new TextDecoder().decode(data) });
        return `/attachments/${name}`;
      },
    });
    expect(boundedThreadHistory.mock.calls.map(([id]) => id)).toEqual(["local-source", "source"]);
    expect(uploads).toHaveLength(2);
    expect(uploads[0]!.markdown).toContain("history of local-source");
    expect(uploads[0]!.markdown).toContain("`read_thread` tool is unavailable");
    expect(uploads[0]!.markdown).not.toContain("another Poracode environment");
    expect(uploads[1]!.markdown).toContain("history of source");
    expect(uploads[1]!.markdown).toContain("another Poracode environment");
    expect(result).toEqual([
      { kind: "attachment", path: `/attachments/${uploads[0]!.name}`, mimeType: "text/markdown" },
      { kind: "attachment", path: `/attachments/${uploads[1]!.name}`, mimeType: "text/markdown" },
      { kind: "text", content: "@Local" },
      { kind: "text", content: "@Remote" },
      { kind: "text", content: "@Local" },
    ]);
  });

  it("fetches a remote environment thread's transcript once and attaches it on the target host", async () => {
    const remoteId = "lume-5001";
    const viewThreadId = remoteThreadId("env-mac", remoteId);
    const remoteRow = makeThread({
      id: viewThreadId,
      remoteServerId: "env-mac",
      remoteId,
      projectId: remoteProjectId("env-mac", HOME_PROJECT_ID),
      title: "PR #5001: Prepare macOS Lume certification",
      worktreeBranch: "cert/lume",
    });
    useAppStore.setState({ threads: [remoteRow] });

    const runtimeItems: PersistedRuntimeItem[] = [
      {
        id: "u1",
        type: "user_message",
        state: "completed",
        payload: {
          content: [{ kind: "text", text: "Prepare the macOS Lume certification steps" }],
        },
        streams: {},
      },
      {
        id: "a1",
        type: "assistant_message",
        state: "completed",
        payload: {
          content: [{ kind: "text", text: "Signed notarization check passed on MacBook." }],
        },
        streams: {},
      },
    ];
    const boundedThreadHistory = vi
      .fn<
        (
          threadId: string,
          options: Record<string, unknown>,
        ) => Promise<{
          negotiation: "bounded";
          page: { snapshotSeq: number; thread: Thread; runtimeItems: PersistedRuntimeItem[] };
        }>
      >()
      .mockResolvedValue({
        negotiation: "bounded",
        page: {
          snapshotSeq: 4,
          thread: { ...remoteRow, id: remoteId, projectId: HOME_PROJECT_ID },
          runtimeItems,
        },
      });
    mocks.entityHost.mockReturnValue({
      hostId: remoteId,
      withClient: (run: (client: unknown) => Promise<unknown>) => run({ boundedThreadHistory }),
      projectThread: () => remoteRow,
      projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
    });

    const uploaded: { fileName: string; content: string }[] = [];
    const uploadBytes = vi.fn<(fileName: string, data: Uint8Array) => Promise<string>>(
      async (fileName: string, data: Uint8Array) => {
        uploaded.push({ fileName, content: new TextDecoder().decode(data) });
        return `/local/attachments/${fileName}`;
      },
    );

    const localTarget = makeThread({ id: "local-cua" });
    const mention: PromptSegment = {
      kind: "thread",
      threadId: viewThreadId,
      title: "PR #5001: Prepare macOS Lume certification",
    };
    const result = await materializeCrossHostThreadMentions({
      target: localTarget,
      segments: [
        { kind: "text", content: "inspect " },
        mention,
        { kind: "text", content: " " },
        mention,
      ],
      uploadBytes,
    });

    expect(boundedThreadHistory).toHaveBeenCalledExactlyOnceWith(
      remoteId,
      expect.objectContaining({ targetTimelineEntryCount: 100, compactDetails: true }),
    );
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.fileName).toBe(
      "referenced-thread-pr-5001-prepare-macos-lume-certification-lume5001.md",
    );
    expect(uploaded[0]?.content).toContain(
      "# Referenced Poracode thread: PR #5001: Prepare macOS Lume certification",
    );
    expect(uploaded[0]?.content).toContain("Environment: MacBook");
    expect(uploaded[0]?.content).toContain("Branch: cert/lume");
    expect(uploaded[0]?.content).toContain("Prepare the macOS Lume certification steps");
    expect(uploaded[0]?.content).toContain("Signed notarization check passed on MacBook.");
    expect(result).toEqual([
      {
        kind: "attachment",
        path: "/local/attachments/referenced-thread-pr-5001-prepare-macos-lume-certification-lume5001.md",
        mimeType: "text/markdown",
      },
      { kind: "text", content: "inspect " },
      mention,
      { kind: "text", content: " " },
      mention,
    ]);
  });

  it("extracts ANSI-stripped terminal scrollback for terminal-mode remote threads", async () => {
    const remoteId = "pty-thread";
    const viewThreadId = remoteThreadId("env-mac", remoteId);
    const remoteRow = makeThread({
      id: viewThreadId,
      remoteServerId: "env-mac",
      remoteId,
      projectId: remoteProjectId("env-mac", HOME_PROJECT_ID),
      presentationMode: "terminal",
      title: "SSH build log",
    });
    publishManagedParentAuthority({
      hostDesktopId: "local",
      endpoint: "http://localhost",
      sshEnvironments: false,
      crossHostThreadReads: true,
      scopes: [],
      client: makeManagedRelayClient() as never,
      accessToken: () => undefined,
    });
    useRemoteServersStore.setState({ runtime: { "env-mac": { status: "online" } } as never });
    useAppStore.setState({ threads: [remoteRow] });
    mocks.entityHost.mockImplementation((entity) =>
      entity.id === "local-1"
        ? { kind: "managed" }
        : {
            hostId: remoteId,
            withClient: (run: (client: unknown) => Promise<unknown>) =>
              run({
                boundedThreadHistory: async () => ({
                  negotiation: "bounded",
                  page: {
                    snapshotSeq: 1,
                    thread: { ...remoteRow, id: remoteId, projectId: HOME_PROJECT_ID },
                    runtimeItems: [],
                    terminalScrollback: "\u001b[32mBUILD SUCCEEDED\u001b[0m\r\n",
                  },
                }),
              }),
            projectThread: () => remoteRow,
            projectRuntimeItems: () => [],
          },
    );

    let markdown = "";
    const result = await materializeCrossHostThreadMentions({
      target: makeThread({ id: "local-1" }),
      segments: [{ kind: "thread", threadId: viewThreadId, title: "SSH build log" }],
      uploadBytes: async (_name, data) => {
        markdown = new TextDecoder().decode(data);
        return "/local/attachments/ssh.md";
      },
    });
    expect(markdown).toContain("BUILD SUCCEEDED");
    expect(markdown).not.toContain("\u001b[32m");
    expect(result[0]).toMatchObject({ kind: "attachment", mimeType: "text/markdown" });
  });

  it("falls back to resident cached items when offline and throws when unreachable without cache", async () => {
    const viewThreadId = remoteThreadId("env-mac", "cached-1");
    mocks.entityHost.mockReturnValue({
      hostId: "cached-1",
      withClient: async () => {
        throw new Error("offline");
      },
      projectThread: (thread: Thread) => thread,
      projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
    });

    await expect(
      materializeCrossHostThreadMentions({
        target: makeThread({ id: "local-1" }),
        segments: [{ kind: "thread", threadId: viewThreadId, title: "Uncached remote" }],
        uploadBytes: async () => "/unused.md",
      }),
    ).rejects.toThrow("The thread's host is not connected.");

    useAppStore.setState({
      runtimeItemIdsByThread: { [viewThreadId]: ["u1"] },
      runtimeItemsByIdByThread: {
        [viewThreadId]: {
          u1: {
            id: "u1",
            type: "user_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "Cached remote message" }] },
            streams: {},
          },
        },
      },
    });

    let uploadedText = "";
    const result = await materializeCrossHostThreadMentions({
      target: makeThread({ id: "local-1" }),
      segments: [{ kind: "thread", threadId: viewThreadId, title: "Cached remote" }],
      uploadBytes: async (_name, data) => {
        uploadedText = new TextDecoder().decode(data);
        return "/local/attachments/cached.md";
      },
    });
    expect(result[0]).toEqual({
      kind: "attachment",
      path: "/local/attachments/cached.md",
      mimeType: "text/markdown",
    });
    expect(uploadedText).toContain("Cached remote message");
    expect(uploadedText).toContain("transcript cached on this device");

    // A 30s AbortSignal.timeout normalizes to RemoteClientError 499 cancelled
    // and must also fall back to the resident cache with the cached-copy note.
    mocks.entityHost.mockReturnValue({
      hostId: "cached-1",
      withClient: async () => {
        throw new RemoteClientError("Remote request was cancelled.", 499, "cancelled");
      },
      projectThread: (thread: Thread) => thread,
      projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
    });
    let timeoutText = "";
    await materializeCrossHostThreadMentions({
      target: makeThread({ id: "local-1" }),
      segments: [{ kind: "thread", threadId: viewThreadId, title: "Cached remote" }],
      uploadBytes: async (_name, data) => {
        timeoutText = new TextDecoder().decode(data);
        return "/local/attachments/cached-timeout.md";
      },
    });
    expect(timeoutText).toContain("Cached remote message");
    expect(timeoutText).toContain("transcript cached on this device");

    // An answered 404/409 refusal must not silently upload stale resident cache.
    mocks.entityHost.mockReturnValue({
      hostId: "cached-1",
      withClient: async () => {
        throw new RemoteClientError("Thread was deleted on host.", 404, "not_found");
      },
      projectThread: (thread: Thread) => thread,
      projectRuntimeItems: (items: PersistedRuntimeItem[]) => items,
    });
    await expect(
      materializeCrossHostThreadMentions({
        target: makeThread({ id: "local-1" }),
        segments: [{ kind: "thread", threadId: viewThreadId, title: "Cached remote" }],
        uploadBytes: async () => "/unused.md",
      }),
    ).rejects.toThrow("Thread was deleted on host.");
  });

  it("degrades projected mention segments for local/browser targets while keeping projected targets intact", () => {
    const segments: PromptSegment[] = [
      { kind: "attachment", path: "/local/attachments/ref.md", mimeType: "text/markdown" },
      { kind: "thread", threadId: "local-sibling", title: "Local sibling" },
      { kind: "thread", threadId: remoteThreadId("env-mac", "5001"), title: "PR #5001" },
    ];
    expect(bridgeThreadInputSegments({ id: "local-1" }, segments)).toEqual([
      { kind: "attachment", path: "/local/attachments/ref.md", mimeType: "text/markdown" },
      { kind: "thread", threadId: "local-sibling", title: "Local sibling" },
      { kind: "text", content: "@PR #5001" },
    ]);
    expect(
      bridgeThreadInputSegments(
        { id: remoteThreadId("env-mac", "t1"), remoteServerId: "env-mac" },
        segments,
      ),
    ).toBe(segments);
  });
});
