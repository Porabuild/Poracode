import { msg } from "@lingui/core/macro";
import { stripAnsiPreservingLayout } from "@/shared/ansi";
import type { Project, PromptSegment, Thread } from "@/shared/contracts";
import {
  encodePortableCrossHostThreadReference,
  parseBoundCrossHostThreadReference,
  parsePortableCrossHostThreadReference,
  CROSS_HOST_READ_RELAY_MAX_TTL_MS,
  type PortableCrossHostThreadReference,
} from "@/shared/contracts/appCrossHostThreadRead";
import { inlinePromptSegmentText, threadMentionLabel } from "@/shared/promptContent";
import { readThreadToolEnabled } from "@/shared/providerHandoff";
import {
  REMOTE_BOUNDED_READ_DEFAULT_MAX_DECODE_BYTES,
  REMOTE_BOUNDED_READ_DEFAULT_MAX_WIRE_BYTES,
  REMOTE_REQUEST_CANCELLED_STATUS,
  RemoteClientError,
  isRemoteTransportFailure,
  isThreadConversationReadsUnsupported,
  type RemoteDesktopClient,
} from "@/shared/remote/client";
import { readBridge } from "@/renderer/bridge";
import { getRemoteBridgeClient } from "@/renderer/browser/remoteBridge";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { entityHost } from "@/renderer/state/entityHost";
import {
  getManagedParentAuthorityState,
  managedHostSupportsCrossHostThreadReads,
} from "@/renderer/state/remoteServers/managedLoopbackOwner";
import { selectBrowserBridgeClientServer } from "@/renderer/state/remoteServers/browserBridge";
import { getRemoteServerEventSocketEntry } from "@/renderer/state/remoteServers/eventSocketRegistry";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { readProjectEnvironmentLabel } from "@/renderer/state/projectGroups/environmentLabels";
import { hostSupportsRuntimeHistoryNoticesFor } from "@/renderer/state/remote/historyNoticeCapability";
import {
  parseProjectedRemoteEntityId,
  remoteOwner,
  type RemoteOwner,
} from "@/renderer/state/remoteProjection";
import { formatTranscriptItems } from "./handoffTranscript";
import {
  rememberManagedCrossHostThreadRead,
  mayFallbackCrossHostRelayRegistration,
  type CrossHostThreadSource,
} from "./crossHostThreadRead";

const CROSS_HOST_MENTION_TRANSCRIPT_MAX_CHARS = 200_000;
const CROSS_HOST_MENTION_TIMELINE_ENTRIES = 100;
const CROSS_HOST_MENTION_TIMEOUT_MS = 30_000;
const originalMentionIds = new Map<string, string>();

export interface MaterializeCrossHostThreadMentionsInput {
  readonly target: Project | Thread;
  readonly segments: readonly PromptSegment[];
  readonly uploadBytes: (fileName: string, data: Uint8Array<ArrayBuffer>) => Promise<string>;
  readonly deferReadThreadAvailability?: boolean;
  readonly forceSnapshot?: boolean;
  readonly targetThreadId?: string;
}

/** Parse a `remote:<desktopId>:thread:<remoteId>` store thread id. */
export function parseProjectedRemoteThreadId(value: string): RemoteOwner | undefined {
  return parseProjectedRemoteEntityId(value, "thread");
}

function resolveTargetDesktopId(target: Project | Thread): string | undefined {
  if (target.remoteServerId) return target.remoteServerId;
  if ("location" in target) return target.location.remoteServerId;
  return parseProjectedRemoteThreadId(target.id)?.desktopId;
}

function slugifyThreadLabel(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "thread"
  );
}

function shortMentionKey(threadId: string): string {
  const raw = parseProjectedRemoteThreadId(threadId)?.remoteId ?? threadId;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(-8);
  return cleaned || "id";
}

function mayUseCachedCrossHostThread(error: unknown): boolean {
  if (
    error instanceof RemoteClientError &&
    error.status > 0 &&
    ![REMOTE_REQUEST_CANCELLED_STATUS, 502, 504].includes(error.status)
  )
    return false;
  return (
    isRemoteTransportFailure(error) ||
    (error instanceof RemoteClientError &&
      (error.status === REMOTE_REQUEST_CANCELLED_STATUS ||
        error.code === "cancelled" ||
        error.code === "timeout")) ||
    !(error instanceof RemoteClientError && error.status > 0)
  );
}

async function readCrossHostThreadMarkdown(
  segment: Extract<PromptSegment, { kind: "thread" }>,
  projected: RemoteOwner | undefined,
  sameHost: boolean,
  expectedSource?: Pick<PortableCrossHostThreadReference, "sourceHostId" | "sourceThreadId">,
): Promise<{ fileName: string; markdown: string }> {
  const initialState = useAppStore.getState();
  const row = initialState.threads.find((candidate) => candidate.id === segment.threadId);
  const sourceEntity = projected
    ? { id: segment.threadId, remoteServerId: projected.desktopId, remoteId: projected.remoteId }
    : { id: segment.threadId };
  const sourceOwner = entityHost(sourceEntity);
  const boundSource = sourceOwner ? null : getRemoteBridgeClient();
  if (
    expectedSource &&
    ((!sourceOwner && !boundSource) ||
      (sourceOwner?.hostId ?? segment.threadId) !== expectedSource.sourceThreadId)
  )
    throw new RemoteClientError(
      i18n._(msg`Source host identity is unavailable.`),
      409,
      "host_identity_mismatch",
    );

  let snapshotThread: Thread | undefined = row;
  let transcriptText: string | null = null;
  let fetchedFromHost = false;
  let usedCachedCopy = false;
  let runtimeGapNotice = false;

  if (sourceOwner || boundSource) {
    try {
      const options = {
        targetTimelineEntryCount: CROSS_HOST_MENTION_TIMELINE_ENTRIES,
        compactDetails: true,
        ...(sourceOwner && hostSupportsRuntimeHistoryNoticesFor(sourceOwner)
          ? { noticesCapable: true as const }
          : {}),
        maxBytes: REMOTE_BOUNDED_READ_DEFAULT_MAX_WIRE_BYTES,
        maxDecodeBytes: REMOTE_BOUNDED_READ_DEFAULT_MAX_DECODE_BYTES,
        signal: AbortSignal.timeout(CROSS_HOST_MENTION_TIMEOUT_MS),
      };
      const readHistory = async (client: RemoteDesktopClient, threadId: string) => {
        if (expectedSource) {
          const descriptor = await client.environment({ signal: options.signal });
          if (descriptor.desktopId !== expectedSource.sourceHostId)
            throw new RemoteClientError(
              i18n._(msg`Source host identity does not match the paired host.`),
              409,
              "host_identity_mismatch",
            );
        }
        return client.boundedThreadHistory(threadId, options);
      };
      const result = sourceOwner
        ? await sourceOwner.withClient((client) => readHistory(client, sourceOwner.hostId))
        : await readHistory(boundSource!, segment.threadId);
      if (
        expectedSource &&
        ((sourceOwner && !sourceOwner.isCurrent()) ||
          (boundSource && getRemoteBridgeClient() !== boundSource))
      )
        throw new RemoteClientError(
          i18n._(msg`Source host identity is unavailable.`),
          409,
          "host_identity_mismatch",
        );
      fetchedFromHost = true;
      runtimeGapNotice = Boolean(result.page.runtimeNotice);
      snapshotThread = sourceOwner
        ? sourceOwner.projectThread(result.page.thread)
        : result.page.thread;
      const items = sourceOwner
        ? sourceOwner.projectRuntimeItems(result.page.runtimeItems)
        : result.page.runtimeItems;
      transcriptText = formatTranscriptItems(items, CROSS_HOST_MENTION_TRANSCRIPT_MAX_CHARS);
      if (!transcriptText && result.page.terminalScrollback) {
        const stripped = stripAnsiPreservingLayout(result.page.terminalScrollback).trim();
        if (stripped) {
          transcriptText =
            stripped.length > CROSS_HOST_MENTION_TRANSCRIPT_MAX_CHARS
              ? `[earlier terminal output omitted]\n${stripped.slice(-CROSS_HOST_MENTION_TRANSCRIPT_MAX_CHARS)}`
              : stripped;
        }
      }
    } catch (error) {
      if (
        error instanceof RemoteClientError &&
        error.code === "bounded_read_protocol_error" &&
        error.message === "The host returned history for a different thread."
      ) {
        error.message = i18n._(msg`The host returned history for a different thread.`);
      }
      // Answered host refusals (401/403, 404 deleted thread, 409 durable gap,
      // 500) must surface directly rather than silently uploading stale
      // resident cache or claiming the host is disconnected. Transport drops,
      // proxy 502/504, and our 30s AbortSignal.timeout (499 cancelled) fall
      // back to resident cache.
      if (expectedSource || !mayUseCachedCrossHostThread(error)) {
        throw error;
      }
    }
  }

  if (!fetchedFromHost) {
    const currentState = useAppStore.getState();
    const itemIds = currentState.runtimeItemIdsByThread[segment.threadId] ?? [];
    const itemsById = currentState.runtimeItemsByIdByThread[segment.threadId];
    if (itemsById && itemIds.length > 0) {
      const residentItems = itemIds.flatMap((id) => {
        const item = itemsById[id];
        return item && !item.parentItemId ? [item] : [];
      });
      transcriptText = formatTranscriptItems(
        residentItems,
        CROSS_HOST_MENTION_TRANSCRIPT_MAX_CHARS,
      );
    }
    if (!transcriptText) {
      throw new Error(i18n._(msg`The thread's host is not connected.`));
    }
    usedCachedCopy = true;
  }

  const label = threadMentionLabel(segment);
  const project = snapshotThread
    ? useAppStore.getState().projects.find((candidate) => candidate.id === snapshotThread.projectId)
    : undefined;
  const environmentLabel = project ? readProjectEnvironmentLabel(project) : projected?.desktopId;
  const headerLines = [
    `# Referenced Poracode thread: ${label}`,
    ...(environmentLabel ? [`Environment: ${environmentLabel}`] : []),
    ...(snapshotThread?.agentKind ? [`Provider: ${snapshotThread.agentKind}`] : []),
    ...(snapshotThread?.worktreeBranch ? [`Branch: ${snapshotThread.worktreeBranch}`] : []),
    "",
    sameHost
      ? "The `read_thread` tool is unavailable for this launch, so the recorded conversation is attached in this file."
      : "This thread lives on another Poracode environment, so its recorded conversation is attached in this file rather than readable through `read_thread`.",
    ...(usedCachedCopy
      ? [
          "Note: The thread's host was unreachable when this message was sent; this file contains the transcript cached on this device.",
        ]
      : []),
    ...(runtimeGapNotice
      ? [
          "Note: The source host recorded a runtime history gap on this thread; some earlier turns may be missing.",
        ]
      : []),
    "",
  ];
  const body = transcriptText ?? "No transcript has been recorded for this thread yet.";
  return {
    fileName: `referenced-thread-${slugifyThreadLabel(label)}-${shortMentionKey(segment.threadId)}.md`,
    markdown: `${headerLines.join("\n")}${body}\n`,
  };
}

/**
 * Materialize thread mentions that live on a different host than `target`.
 *
 * Same-host mentions stay untouched unless a launch has confirmed that
 * `read_thread` is unavailable. A capable managed desktop also keeps a
 * connected foreign mention for its renderer-mediated `read_thread` path.
 * Other cross-host mentions retain the bounded Markdown attachment fallback.
 */
export async function materializeCrossHostThreadMentions(
  input: MaterializeCrossHostThreadMentionsInput,
): Promise<PromptSegment[]> {
  const { target, uploadBytes } = input;
  const expectedSources = new Map<
    string,
    Pick<PortableCrossHostThreadReference, "sourceHostId" | "sourceThreadId">
  >();
  const segments = input.forceSnapshot
    ? input.segments.map((segment) => {
        if (segment.kind !== "thread") return segment;
        const reference = parsePortableCrossHostThreadReference(segment.threadId);
        if (!reference) return segment;
        const originalId = originalMentionIds.get(segment.threadId);
        if (
          !originalId &&
          useAppStore.getState().threads.some((row) => row.id === segment.threadId)
        )
          return segment;
        const previous = originalId ? expectedSources.get(originalId) : undefined;
        if (
          !originalId ||
          (previous &&
            (previous.sourceHostId !== reference.sourceHostId ||
              previous.sourceThreadId !== reference.sourceThreadId))
        )
          throw new RemoteClientError(
            i18n._(msg`Source host identity is unavailable.`),
            409,
            "host_identity_mismatch",
          );
        expectedSources.set(originalId, reference);
        return { ...segment, threadId: originalId };
      })
    : input.segments;
  if (!segments.some((segment) => segment.kind === "thread")) {
    return [...segments];
  }
  const targetOwner = entityHost(target);
  const boundClient = getRemoteBridgeClient();
  const boundServer = boundClient
    ? selectBrowserBridgeClientServer(useRemoteServersStore.getState())
    : undefined;
  const boundConnectionKey = boundServer ? remoteConnectionKey(boundServer) : undefined;
  const targetDesktopId =
    resolveTargetDesktopId(target) ??
    (targetOwner?.kind === "managed" ? undefined : boundConnectionKey);
  const managedTarget = targetOwner?.kind === "managed";
  const receivingThreadId =
    "config" in target ? (targetOwner?.hostId ?? target.id) : input.targetThreadId;
  const app = useAppStore.getState();
  const threads = app.threads;
  // Only callers with a confirmed-refusal retry may defer this decision.
  const targetCanRead = () => {
    if (input.forceSnapshot || !readThreadToolEnabled(useSharedSettings.getState())) return false;
    if (!("config" in target)) return input.deferReadThreadAvailability === true;
    const available = useAppStore.getState().crossHostThreadReadsAvailableByThreadId[target.id];
    return (
      available === true ||
      (available === undefined &&
        input.deferReadThreadAvailability === true &&
        (target.sessionRef !== undefined || target.canResumeWithConfig))
    );
  };
  const uploadedAttachments: Extract<PromptSegment, { kind: "attachment" }>[] = [];
  const seenThreadIds = new Set<string>();
  const materializedIds = new Set<string>();
  const portableReferences = new Map<string, string>();

  for (const segment of segments) {
    if (segment.kind !== "thread" || seenThreadIds.has(segment.threadId)) continue;
    const row = threads.find((candidate) => candidate.id === segment.threadId);
    const projected = row ? remoteOwner(row) : parseProjectedRemoteThreadId(segment.threadId);
    const owner = projected
      ? entityHost({
          id: segment.threadId,
          remoteServerId: projected.desktopId,
          remoteId: projected.remoteId,
        })
      : entityHost({ id: segment.threadId });
    const sourceDesktopId =
      projected?.desktopId ?? (owner?.kind === "managed" ? undefined : boundConnectionKey);
    const sameHost = sourceDesktopId === targetDesktopId;
    if (sameHost && !input.forceSnapshot) continue;
    seenThreadIds.add(segment.threadId);

    const sources = useRemoteServersStore.getState();
    const sourceRecord = projected
      ? sources.servers.find((server) => remoteConnectionKey(server) === projected.desktopId)
      : boundServer;
    const managedAuthority = getManagedParentAuthorityState();
    const sourceHostId =
      owner?.kind === "managed" && managedAuthority.status === "ready"
        ? managedAuthority.authority.ref.hostDesktopId
        : sourceRecord?.desktopId;
    const source: CrossHostThreadSource | undefined =
      owner ??
      (boundClient && boundServer
        ? {
            hostId: segment.threadId,
            isConnected: () =>
              useRemoteServersStore.getState().runtime[boundConnectionKey!]?.status === "online",
            isCurrent: () => {
              const current = selectBrowserBridgeClientServer(useRemoteServersStore.getState());
              return (
                getRemoteBridgeClient() === boundClient &&
                current !== undefined &&
                remoteConnectionKey(current) === boundConnectionKey &&
                current.desktopId === boundServer.desktopId
              );
            },
            withClient: (run) => run(boundClient),
          }
        : undefined);
    const relay = targetDesktopId
      ? getRemoteServerEventSocketEntry(targetDesktopId)?.crossHostReadRelay
      : undefined;
    if (
      !sameHost &&
      targetCanRead() &&
      sourceHostId &&
      source &&
      receivingThreadId &&
      (managedTarget
        ? readBridge()?.windowKind === "main" && managedHostSupportsCrossHostThreadReads()
        : relay)
    ) {
      if (source.isConnected() && source.isCurrent()) {
        const supported = await source
          .withClient(async (client) => {
            const descriptor = await client.environment({
              signal: AbortSignal.timeout(CROSS_HOST_MENTION_TIMEOUT_MS),
            });
            if (descriptor.desktopId !== sourceHostId)
              throw new RemoteClientError(
                i18n._(msg`Source host identity does not match the paired host.`),
                409,
                "host_identity_mismatch",
              );
            expectedSources.set(segment.threadId, { sourceHostId, sourceThreadId: source.hostId });
            await client.boundedThreadConversationItems({
              threadId: source.hostId,
              limit: 1,
              signal: AbortSignal.timeout(CROSS_HOST_MENTION_TIMEOUT_MS),
            });
            return true;
          })
          .then(
            (value) => value,
            (error: unknown) => {
              if (isThreadConversationReadsUnsupported(error)) return false;
              if (!mayUseCachedCrossHostThread(error)) throw error;
              return false;
            },
          );
        if (supported && source.isConnected() && source.isCurrent() && targetCanRead()) {
          const grantId = crypto.randomUUID();
          const reference = encodePortableCrossHostThreadReference({
            sourceHostId,
            sourceThreadId: source.hostId,
            grantId,
          });
          if (managedTarget && managedAuthority.status === "ready") {
            const issued = await managedAuthority.authority.client
              .registerCrossHostReadRelay({
                targetThreadId: receivingThreadId,
                sourceHostId,
                sourceThreadId: source.hostId,
                grantId,
                responder: "managed",
                ttlMs: CROSS_HOST_READ_RELAY_MAX_TTL_MS,
              })
              .catch((error: unknown) => {
                if (!mayFallbackCrossHostRelayRegistration(error)) throw error;
                return undefined;
              });
            const bound = issued ? parseBoundCrossHostThreadReference(issued) : undefined;
            if (
              issued &&
              (!bound ||
                bound.responder !== "managed" ||
                bound.sourceHostId !== sourceHostId ||
                bound.sourceThreadId !== source.hostId ||
                bound.grantId !== grantId)
            )
              throw new RemoteClientError(
                i18n._(msg`Relay registration returned a different source.`),
                409,
                "host_identity_mismatch",
              );
            if (
              issued &&
              getManagedParentAuthorityState() === managedAuthority &&
              targetCanRead() &&
              source.isConnected() &&
              source.isCurrent()
            ) {
              rememberManagedCrossHostThreadRead(issued, receivingThreadId, source);
              if (originalMentionIds.size >= 4_096)
                originalMentionIds.delete(originalMentionIds.keys().next().value!);
              originalMentionIds.set(issued, segment.threadId);
              portableReferences.set(segment.threadId, issued);
              continue;
            }
          }
          const issued =
            relay && !managedTarget
              ? await relay
                  .register(receivingThreadId, reference, source)
                  .catch((error: unknown) => {
                    if (
                      error instanceof RemoteClientError &&
                      error.code === "host_identity_mismatch"
                    )
                      error.message = i18n._(msg`Relay registration returned a different source.`);
                    throw error;
                  })
              : undefined;
          if (issued) {
            if (originalMentionIds.size >= 4_096)
              originalMentionIds.delete(originalMentionIds.keys().next().value!);
            originalMentionIds.set(issued, segment.threadId);
            portableReferences.set(segment.threadId, issued);
            continue;
          }
        }
      }
    }

    materializedIds.add(segment.threadId);
    const { fileName, markdown } = await readCrossHostThreadMarkdown(
      segment,
      projected,
      sameHost,
      expectedSources.get(segment.threadId),
    );
    const path = await uploadBytes(fileName, new TextEncoder().encode(markdown));
    uploadedAttachments.push({ kind: "attachment", path, mimeType: "text/markdown" });
  }

  const outgoing = segments.map((segment) => {
    if (segment.kind !== "thread") return segment;
    const reference = portableReferences.get(segment.threadId);
    if (reference) return { ...segment, threadId: reference };
    return (managedTarget || input.forceSnapshot) && materializedIds.has(segment.threadId)
      ? { kind: "text" as const, content: inlinePromptSegmentText(segment) }
      : segment;
  });
  return uploadedAttachments.length > 0 ? [...uploadedAttachments, ...outgoing] : [...outgoing];
}
