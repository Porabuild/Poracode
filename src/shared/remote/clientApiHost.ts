import { z } from "zod";
import type { AgentInstanceConfig } from "../contracts/agentInstance";
import type { McpServer } from "../contracts/mcpServer";
import {
  remoteAgentProfilesCommandResultSchema,
  remoteAgentProfilesReadResultSchema,
  remoteMcpSettingsOperationResultSchema,
  remoteMcpSettingsReadResultSchema,
  type RemoteAgentProfilesCommand,
  type RemoteAgentProfilesCommandResult,
  type RemoteMcpSettingsCommand,
  type RemoteMcpSettingsOperation,
} from "./contract/routeSchemas";
import {
  memorySyncResponseSchema,
  remoteMemoryCatalogResultSchema,
  type MemorySyncResponse,
  type MemorySyncState,
  type RemoteMemoryCatalogCommand,
  type RemoteMemoryCatalogResult,
} from "../memory";
import { agentVisionResponseSchema, type AgentVision } from "../agentVision";
import {
  remoteHostDescribeSchema,
  UNKNOWN_HOST_SERVICE_CAPABILITIES,
  type HostServiceCapabilities,
} from "@/shared/hostControlProtocol";
import {
  catalogMembershipRequestSchema,
  catalogMembershipRequestUniquenessIssue,
  type CatalogMembershipRequest,
  type CatalogMembershipResponse,
} from "./catalogReadContract";
import {
  REMOTE_BOUNDED_MAX_LIMIT,
  REMOTE_BOUNDED_PROJECT_DEFAULT_LIMIT,
  REMOTE_BOUNDED_READS_CAPABILITY,
  REMOTE_BOUNDED_THREAD_DEFAULT_LIMIT,
  appendRemoteBoundedReadBudget,
  assertRemoteBoundedProjectCursor,
  boundedReadLimit,
  invalidReadsRequest,
  parseBoundedMembershipResponse,
  parseBoundedProjectListPage,
  parseBoundedShellSnapshot,
  performRemoteBoundedRead,
  type RemoteBoundedProjectListPage,
  type RemoteBoundedProjectPageOptions,
  type RemoteBoundedShellSnapshotOptions,
  type RemoteBoundedShellSnapshotResult,
} from "./clientBoundedReads";
import {
  remoteAgentSlashCommandsSchema,
  remoteAgentStatusesSchema,
  remoteBrowserStateSchema,
  remoteHostUpdateStateSchema,
  remoteSettingsSchema,
  remoteSchedulesResponseSchema,
  remoteAutomationsSnapshotSchema,
  remoteScheduleRunCommandResponseSchema,
  remoteScheduleRunsResponseSchema,
  remoteShellSnapshotSchema,
  remoteThreadListPageSchema,
  type RemoteAgentSlashCommands,
  type RemoteAgentStatuses,
  type RemoteBrowserCommand,
  type RemoteBrowserState,
  type RemoteHostUpdateState,
  type RemoteSettings,
  type RemoteSettingsPatch,
  type RemoteScheduleCommand,
  type RemoteShellSnapshot,
  type RemoteThreadListPage,
} from "@/shared/remote";
import {
  profileCoreStatsSchema,
  profileDevicesResponseSchema,
  profileIdentityResponseSchema,
  profileTokenStatsSchema,
  providerUsageResponseSchema,
  prWatchSchema,
  type ProfileCoreStats,
  type ProfileDevicesResponse,
  type ProfileIdentity,
  type ProfileIdentityResponse,
  type ProfileStatsRequest,
  type ProfileTokenStats,
  type PrWatch,
  type PrWatchAgentSync,
  type PrWatchInput,
  type ForgePrWatchInput,
  type PrWatchKey,
  PROJECT_NOTES_CONFLICT,
  type ProjectNotes,
  type ProjectNotesSaveResult,
  type ProjectNotesWrite,
  type ProviderUsageResponse,
  type ScheduledTask,
  type ScheduledTaskInput,
  type ScheduledTaskRun,
  type ScheduleRunInboxQuery,
  type AutomationsSnapshot,
  type UpdateScheduleRunStatePayload,
} from "@/shared/contracts";
import { RemoteClientDevicePreviewApi } from "./clientDevicePreview";
import {
  deviceAdoptedSessionSchema,
  deviceInventorySchema,
  deviceSessionSchema,
  deviceFrameSchema,
  deviceInspectionSchema,
  deviceActionResultSchema,
  type DeviceAttach,
  type DeviceHumanAction,
} from "../deviceWorkspace";
import {
  CHUNKED_ATTACHMENT_UPLOAD_VERSION,
  MAX_PARALLEL_ATTACHMENT_CHUNKS,
  PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION,
  RemoteAttachmentTooLargeError,
  SINGLE_REQUEST_ATTACHMENT_BYTES,
} from "@/shared/attachmentUpload";
import { RemoteClientError } from "./clientErrors";
import { memorySyncBatches } from "./memorySyncBatches";
import { uploadBlobChunksInParallel } from "./clientParallelAttachmentUpload";
import { LONG_REMOTE_REQUEST_TIMEOUT_MS } from "./clientTypes";
import { parseExactOptionalResponse, parseResponse } from "./clientParse";
import {
  projectNotesReadResultSchema,
  projectNotesWriteResultSchema,
} from "./contract/routeBodies";

const settingsResponseSchema = z.object({ settings: remoteSettingsSchema });
const browserStateResponseSchema = z.object({ state: remoteBrowserStateSchema });
const attachmentUploadResponseSchema = z.object({ path: z.string().min(1) });
const attachmentUploadCreateResponseSchema = z.object({
  uploadId: z.string().min(1),
  chunkBytes: z.number().int().positive(),
});
const attachmentUploadChunkResponseSchema = z.object({
  received: z.number().int().nonnegative(),
  path: z.string().min(1).optional(),
});
const prWatchResponseSchema = z.object({ watch: prWatchSchema.nullable() });

interface ChunkedUploadCapability {
  readonly versions: readonly number[];
  readonly maxBytes: number;
  readonly chunkBytes: number;
  readonly maxParallelChunks?: number | undefined;
}

/** How long a cached chunked-upload capability is trusted before the host is asked again. */
const CHUNKED_UPLOAD_CAPABILITY_TTL_MS = 5 * 60 * 1000;

export abstract class RemoteClientHostApi extends RemoteClientDevicePreviewApi {
  private chunkedUploadCapabilityCache:
    | {
        readonly capability: ChunkedUploadCapability;
        readonly expiresAt: number;
      }
    | undefined;

  private readonly legacyNotesProjects = new Set<string>();

  async deviceInventory(signal?: AbortSignal) {
    return parseResponse(
      deviceInventorySchema,
      await this.requestJson("/api/devices", { ...(signal ? { signal } : {}) }),
      "device inventory",
    );
  }
  async attachDevice(threadId: string, input: DeviceAttach) {
    return parseResponse(
      deviceSessionSchema,
      await this.requestJson(`/api/threads/${encodeURIComponent(threadId)}/devices`, {
        method: "POST",
        body: input,
      }),
      "device session",
    );
  }
  async createDuoDevice() {
    return parseResponse(
      deviceInventorySchema,
      await this.requestJson("/api/devices/duo", { method: "POST", mutation: true }),
      "device inventory",
    );
  }
  async adoptDeviceSession(threadId: string) {
    const result = parseResponse(
      deviceAdoptedSessionSchema,
      await this.requestJson(`/api/threads/${encodeURIComponent(threadId)}/devices/adopt`, {
        method: "POST",
        mutation: true,
      }),
      "device session",
    );
    return result.session;
  }
  async deviceFrame(threadId: string, sessionId: string, signal?: AbortSignal) {
    return parseResponse(
      deviceFrameSchema,
      await this.requestJson(
        `/api/threads/${encodeURIComponent(threadId)}/devices/${encodeURIComponent(sessionId)}/frame`,
        { ...(signal ? { signal } : {}) },
      ),
      "device frame",
    );
  }
  async inspectDevice(threadId: string, sessionId: string, signal?: AbortSignal) {
    return parseResponse(
      deviceInspectionSchema,
      await this.requestJson(
        `/api/threads/${encodeURIComponent(threadId)}/devices/${encodeURIComponent(sessionId)}/accessibility`,
        { ...(signal ? { signal } : {}) },
      ),
      "device inspection",
    );
  }
  async deviceAction(threadId: string, sessionId: string, action: DeviceHumanAction) {
    return parseResponse(
      deviceActionResultSchema,
      await this.requestJson(
        `/api/threads/${encodeURIComponent(threadId)}/devices/${encodeURIComponent(sessionId)}/actions`,
        { method: "POST", mutation: true, body: action },
      ),
      "device action",
    );
  }
  async detachDevice(threadId: string, sessionId: string): Promise<void> {
    await this.requestJson(
      `/api/threads/${encodeURIComponent(threadId)}/devices/${encodeURIComponent(sessionId)}/detach`,
      { method: "POST" },
    );
  }
  /**
   * Shell snapshot. Without options the historical full thread list is
   * fetched. With `threadListPageLimit` (Gate 4 hazard #3) the request bounds
   * the thread list and this method transparently pages the remainder from
   * the thread-list route until the host reports the end, resolving with the
   * complete assembled snapshot so callers keep a single unchanged contract.
   * A host that predates the pagination ignores the query parameter and
   * returns no `threadsNextCursor`, which ends the loop after one response.
   *
   * This is the explicit genuine-older-host fallback. Declared B4 callers use
   * {@link boundedShellSnapshot} (one page, no assembly); this method is not
   * called by any bounded path.
   */
  async snapshot(options: { threadListPageLimit?: number } = {}): Promise<RemoteShellSnapshot> {
    const limit = options.threadListPageLimit;
    let snapshot = parseResponse(
      remoteShellSnapshotSchema,
      await this.requestJson(
        limit === undefined ? "/api/snapshot" : `/api/snapshot?threadLimit=${limit}`,
      ),
      "snapshot",
    );
    let cursor: string | null = snapshot.threadsNextCursor ?? null;
    if (cursor === null) return snapshot;
    const threads = [...snapshot.threads];
    const runtimeSummariesByThread = { ...snapshot.runtimeSummariesByThread };
    let gitSummariesByThread = snapshot.gitSummariesByThread;
    // The host advances the cursor strictly past returned rows, so a repeated
    // cursor can only mean a misbehaving peer; refuse it instead of looping.
    const seenCursors = new Set<string>();
    while (cursor !== null) {
      if (seenCursors.has(cursor)) {
        throw new RemoteClientError(
          "The server repeated a thread-list cursor; the thread list may be incomplete.",
          502,
          "thread_list_cursor_loop",
        );
      }
      seenCursors.add(cursor);
      const nextCursor: string = cursor;
      const page: RemoteThreadListPage = parseResponse(
        remoteThreadListPageSchema,
        await this.requestJson(
          `/api/threads?limit=${limit}&cursor=${encodeURIComponent(nextCursor)}`,
        ),
        "thread list page",
      );
      threads.push(...page.threads);
      Object.assign(runtimeSummariesByThread, page.runtimeSummariesByThread);
      if (page.gitSummariesByThread) {
        gitSummariesByThread = { ...(gitSummariesByThread ?? {}), ...page.gitSummariesByThread };
      }
      cursor = page.nextCursor ?? null;
    }
    return {
      ...snapshot,
      threads,
      runtimeSummariesByThread,
      ...(gitSummariesByThread !== undefined ? { gitSummariesByThread } : {}),
      threadsNextCursor: null,
    };
  }

  /**
   * B4 declared read: exactly ONE bounded `shell-snapshot` page. It never
   * assembles the thread-list continuation, so the caller paints immediately
   * and walks page by page. The result carries the negotiation verdict: an
   * absent `reads` echo is the ONLY older-host signal, and a genuine older
   * host should then use the explicit {@link snapshot} assembled fallback.
   * A malformed echo or a missing bounded field rejects with
   * {@link RemoteBoundedReadProtocolError}, never a silent downgrade.
   */
  async boundedShellSnapshot(
    options: RemoteBoundedShellSnapshotOptions = {},
  ): Promise<RemoteBoundedShellSnapshotResult> {
    const search = new URLSearchParams();
    search.set("reads", REMOTE_BOUNDED_READS_CAPABILITY);
    search.set("order", options.order ?? "manual");
    search.set(
      "threadLimit",
      String(
        boundedReadLimit(
          options.threadLimit,
          REMOTE_BOUNDED_THREAD_DEFAULT_LIMIT,
          REMOTE_BOUNDED_MAX_LIMIT,
          "threadLimit",
        ),
      ),
    );
    search.set(
      "projectLimit",
      String(
        boundedReadLimit(
          options.projectLimit,
          REMOTE_BOUNDED_PROJECT_DEFAULT_LIMIT,
          REMOTE_BOUNDED_MAX_LIMIT,
          "projectLimit",
        ),
      ),
    );
    search.set("summaries", options.summaries === true ? "1" : "0");
    appendRemoteBoundedReadBudget(search, options);
    return performRemoteBoundedRead({
      what: "shell snapshot",
      declaredOnly: false,
      send: () =>
        this.requestJson(
          `/api/snapshot?${search.toString()}`,
          options.signal !== undefined ? { signal: options.signal } : {},
        ),
      parse: parseBoundedShellSnapshot,
    });
  }

  /**
   * B4 declared read: one bounded project paint (`pj1.`) or exact-membership
   * inventory (`pi1.`) page. The route exists only on declared hosts, so a
   * missing route is a protocol error the caller resolves by falling back to
   * the projects carried by the shell snapshot — never by silently swapping
   * routes. Continuation uses the response's `projectsNextCursor`.
   */
  async boundedProjectListPage(
    options: RemoteBoundedProjectPageOptions = {},
  ): Promise<RemoteBoundedProjectListPage> {
    const mode = options.mode ?? "page";
    if (options.cursor !== undefined) assertRemoteBoundedProjectCursor(options.cursor, mode);
    const search = new URLSearchParams();
    search.set("reads", REMOTE_BOUNDED_READS_CAPABILITY);
    search.set("mode", mode);
    if (mode === "page") search.set("order", "manual");
    search.set(
      "projectLimit",
      String(
        boundedReadLimit(
          options.projectLimit,
          REMOTE_BOUNDED_PROJECT_DEFAULT_LIMIT,
          REMOTE_BOUNDED_MAX_LIMIT,
          "projectLimit",
        ),
      ),
    );
    if (options.cursor !== undefined) search.set("cursor", options.cursor);
    appendRemoteBoundedReadBudget(search, options);
    return performRemoteBoundedRead({
      what: "project list page",
      declaredOnly: true,
      send: () =>
        this.requestJson(
          `/api/projects?${search.toString()}`,
          options.signal !== undefined ? { signal: options.signal } : {},
        ),
      parse: (body) =>
        parseBoundedProjectListPage(body, {
          mode,
          cursorProvided: options.cursor !== undefined,
        }),
    });
  }

  /**
   * B4 authoritative membership confirmation behind the client deletion gate.
   * This `POST` is a READ (`session:read`, no audit kind, no writes): it is
   * never marked `mutation`, never carries a command id, and a lost response
   * is simply retried as a fresh read — there is no uncertain-mutation
   * classification to replay. Both id lists are bounded to 200 unique ids.
   */
  async boundedCatalogMembership(
    request: CatalogMembershipRequest,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<CatalogMembershipResponse> {
    const parsed = catalogMembershipRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw invalidReadsRequest(
        "A catalog membership request accepts at most 200 threadIds and 200 projectIds.",
        "invalid_request",
      );
    }
    const duplicateField = catalogMembershipRequestUniquenessIssue(parsed.data);
    if (duplicateField !== null) {
      throw invalidReadsRequest(`${duplicateField} must be unique.`, "invalid_request");
    }
    return performRemoteBoundedRead({
      what: "catalog membership",
      declaredOnly: true,
      send: () =>
        this.requestJson("/api/catalog/membership", {
          method: "POST",
          retryableRead: true,
          body: parsed.data,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }),
      parse: (body) => parseBoundedMembershipResponse(body, parsed.data),
    });
  }

  async agentStatuses(options: { omitSlashCommands?: boolean } = {}): Promise<RemoteAgentStatuses> {
    // WS3-A payload split: slash-command catalogs dominate this response, so
    // clients that fetch them lazily pass omitSlashCommands to skip them.
    const path = options.omitSlashCommands
      ? "/api/agent-statuses?slashCommands=0"
      : "/api/agent-statuses";
    return parseResponse(remoteAgentStatusesSchema, await this.requestJson(path), "agent statuses");
  }

  /** One agent's slash-command catalog (WS3-A lazy fetch partner). */
  async agentSlashCommands(kind: string): Promise<RemoteAgentSlashCommands> {
    return parseResponse(
      remoteAgentSlashCommandsSchema,
      await this.requestJson(`/api/agents/${encodeURIComponent(kind)}/slash-commands`),
      "agent slash commands",
    );
  }

  async hostUpdateState(): Promise<RemoteHostUpdateState> {
    return parseResponse(
      remoteHostUpdateStateSchema,
      await this.requestJson("/api/host-update"),
      "host update",
    );
  }

  async checkHostUpdate(): Promise<RemoteHostUpdateState> {
    return parseResponse(
      remoteHostUpdateStateSchema,
      await this.requestJson("/api/host-update/check", { method: "POST", body: {} }),
      "host update",
    );
  }

  async installHostUpdate(): Promise<void> {
    await this.requestJson("/api/host-update/install", { method: "POST", body: {} });
  }

  /**
   * V6 C.2: host-declared service capabilities. A host without the route
   * (protocol 12 old-reader) fails closed to the unknown set.
   */
  async describeHost(): Promise<HostServiceCapabilities> {
    try {
      return parseResponse(
        remoteHostDescribeSchema,
        await this.requestJson("/api/host/describe"),
        "host describe",
      ).capabilities;
    } catch (error) {
      if (error instanceof RemoteClientError && error.status === 404) {
        return UNKNOWN_HOST_SERVICE_CAPABILITIES;
      }
      throw error;
    }
  }

  /** Provider usage snapshots validated against the collector-owned wire schema. */
  async providerUsage(): Promise<ProviderUsageResponse> {
    return parseResponse(
      providerUsageResponseSchema,
      await this.requestJson("/api/provider-usage"),
      "provider usage",
    );
  }

  async projectNotes(projectId: string): Promise<ProjectNotes | null> {
    const result = parseResponse(
      projectNotesReadResultSchema,
      await this.requestJson(`/api/projects/${encodeURIComponent(projectId)}/notes`),
      "project notes",
    );
    if (result.guardedWrites === 1) this.legacyNotesProjects.delete(projectId);
    else this.legacyNotesProjects.add(projectId);
    return result.notes;
  }

  async setProjectNotes(notes: ProjectNotesWrite): Promise<ProjectNotesSaveResult | void> {
    const { projectId, ...body } = notes;
    const path = `/api/projects/${encodeURIComponent(projectId)}/notes`;
    if ("replacement" in notes && this.legacyNotesProjects.has(projectId)) {
      const legacy = { ...notes.replacement, updatedAt: new Date().toISOString() };
      try {
        await this.requestJson(path, { method: "POST", body: legacy });
      } catch (error) {
        if (error instanceof RemoteClientError && error.code === PROJECT_NOTES_CONFLICT) {
          return { status: "conflict", notes: await this.projectNotes(projectId) };
        }
        throw error;
      }
      return { status: "saved", notes: { projectId, ...legacy } };
    }
    const raw = await this.requestJson(path, {
      method: "POST",
      body,
    });
    if (!("replacement" in notes)) return;
    const result = parseResponse(projectNotesWriteResultSchema, raw, "project notes save").result;
    if (!result || (result.notes && result.notes.projectId !== projectId)) {
      throw new Error("The host did not confirm the guarded Notes save.");
    }
    return result;
  }

  /** Remote-editable desktop settings (the AI helpers). */
  async settings(): Promise<RemoteSettings> {
    const result = parseResponse(
      settingsResponseSchema,
      await this.requestJson("/api/settings"),
      "settings",
    );
    return result.settings;
  }

  async updateSettings(patch: RemoteSettingsPatch): Promise<RemoteSettings> {
    const result = parseResponse(
      settingsResponseSchema,
      await this.requestJson("/api/settings", { method: "POST", body: patch }),
      "settings",
    );
    return result.settings;
  }

  async mcpServers(): Promise<McpServer[]> {
    const result = parseResponse(
      remoteMcpSettingsReadResultSchema,
      await this.requestJson("/api/settings/mcp-servers"),
      "MCP settings",
    );
    return result.servers;
  }

  async commandMcpServers(command: RemoteMcpSettingsCommand): Promise<McpServer[]> {
    const result = parseResponse(
      remoteMcpSettingsReadResultSchema,
      await this.requestJson("/api/settings/mcp-servers/command", {
        method: "POST",
        body: command,
      }),
      "MCP settings command",
    );
    return result.servers;
  }

  async agentProfiles(): Promise<Record<string, AgentInstanceConfig>> {
    const result = parseResponse(
      remoteAgentProfilesReadResultSchema,
      await this.requestJson("/api/settings/agent-profiles"),
      "agent profiles",
    );
    return result.profiles;
  }

  async commandAgentProfiles(
    command: RemoteAgentProfilesCommand,
  ): Promise<RemoteAgentProfilesCommandResult> {
    return parseResponse(
      remoteAgentProfilesCommandResultSchema,
      await this.requestJson("/api/settings/agent-profiles/command", {
        method: "POST",
        body: command,
      }),
      "agent profiles command",
    );
  }

  async operateMcpServer(operation: RemoteMcpSettingsOperation) {
    const result = parseResponse(
      remoteMcpSettingsOperationResultSchema,
      await this.requestJson("/api/settings/mcp-servers/operation", {
        method: "POST",
        body: operation,
      }),
      "MCP settings operation",
    );
    if (result.kind !== operation.kind) throw new Error("MCP operation response mismatch.");
    return result;
  }

  async memoryCatalog(command: RemoteMemoryCatalogCommand): Promise<RemoteMemoryCatalogResult> {
    const result = parseResponse(
      remoteMemoryCatalogResultSchema,
      await this.requestJson("/api/memory/catalog", {
        method: "POST",
        body: command,
        retryableRead: command.action === "status" || command.action === "list",
      }),
      "memory catalog",
    );
    if (result.action !== command.action)
      throw new Error("Memory catalog response mismatched its request.");
    return result;
  }

  async memorySync(state: MemorySyncState): Promise<MemorySyncResponse> {
    const batches = memorySyncBatches(state);
    const last = batches.pop()!;
    const send = async (body: MemorySyncState, minimal: boolean) =>
      parseResponse(
        memorySyncResponseSchema,
        await this.requestJson("/api/memory/sync", {
          method: "POST",
          body,
          mutation: true,
          ...(minimal ? { headers: { prefer: "return=minimal" } } : {}),
        }),
        "memory sync",
      );
    // Each POST merges idempotently. Older peers may return full snapshots
    // throughout, but only the final one includes every successful batch.
    for (const batch of batches) {
      const response = await send(batch, true);
      if (!response.synced) return response;
    }
    return send(last, false);
  }

  async uploadAttachment(input: {
    readonly threadId: string;
    readonly fileName: string;
    readonly data: Uint8Array;
    readonly timeoutMs?: number;
  }): Promise<string> {
    const url = new URL("/api/files/attachment", "http://poracode.invalid");
    url.searchParams.set("threadId", input.threadId);
    url.searchParams.set("name", input.fileName);
    const result = parseResponse(
      attachmentUploadResponseSchema,
      await this.requestJson(`${url.pathname}${url.search}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        rawBody: input.data,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      }),
      "attachment upload",
    );
    return result.path;
  }

  async createAttachmentUpload(input: {
    readonly threadId: string;
    readonly name: string;
    readonly size: number;
  }): Promise<{ uploadId: string; chunkBytes: number }> {
    return parseResponse(
      attachmentUploadCreateResponseSchema,
      await this.requestJson("/api/files/attachment-uploads", { method: "POST", body: input }),
      "attachment upload",
    );
  }

  async uploadAttachmentChunk(input: {
    readonly uploadId: string;
    readonly offset: number;
    readonly data: Uint8Array;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ received: number; path?: string }> {
    const url = new URL(
      `/api/files/attachment-uploads/${encodeURIComponent(input.uploadId)}/chunk`,
      "http://poracode.invalid",
    );
    url.searchParams.set("offset", String(input.offset));
    const result = parseResponse(
      attachmentUploadChunkResponseSchema,
      await this.requestJson(`${url.pathname}${url.search}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        rawBody: input.data,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }),
      "attachment upload",
    );
    return {
      received: result.received,
      ...(result.path !== undefined ? { path: result.path } : {}),
    };
  }

  async cancelAttachmentUpload(uploadId: string): Promise<void> {
    await this.requestJson(`/api/files/attachment-uploads/${encodeURIComponent(uploadId)}/cancel`, {
      method: "POST",
    });
  }

  async uploadAttachmentBlob(input: {
    readonly threadId: string;
    readonly fileName: string;
    readonly blob: Blob;
  }): Promise<string> {
    if (input.blob.size <= SINGLE_REQUEST_ATTACHMENT_BYTES) {
      return this.uploadAttachment({
        threadId: input.threadId,
        fileName: input.fileName,
        data: new Uint8Array(await input.blob.arrayBuffer()),
        timeoutMs: LONG_REMOTE_REQUEST_TIMEOUT_MS,
      });
    }
    const capability = await this.chunkedUploadCapability(input.fileName);
    if (input.blob.size > capability.maxBytes) {
      throw new RemoteAttachmentTooLargeError(input.fileName, capability.maxBytes, "limit");
    }
    // Version 2 keeps several chunks in flight; any other host stays sequential.
    const parallel = capability.versions.includes(PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION)
      ? Math.min(capability.maxParallelChunks ?? 1, MAX_PARALLEL_ATTACHMENT_CHUNKS)
      : 1;
    let uploadId: string | undefined;
    try {
      const created = await this.createAttachmentUpload({
        threadId: input.threadId,
        name: input.fileName,
        size: input.blob.size,
      });
      uploadId = created.uploadId;
      const createdUploadId = created.uploadId;
      if (parallel > 1) {
        return await uploadBlobChunksInParallel({
          blob: input.blob,
          chunkBytes: created.chunkBytes,
          parallel,
          sendChunk: (offset, data, signal) =>
            this.uploadAttachmentChunk({
              uploadId: createdUploadId,
              offset,
              data,
              timeoutMs: LONG_REMOTE_REQUEST_TIMEOUT_MS,
              signal,
            }),
        });
      }
      const readChunk = async (start: number): Promise<Uint8Array> =>
        new Uint8Array(await input.blob.slice(start, start + created.chunkBytes).arrayBuffer());
      let offset = 0;
      // Read the next chunk from the blob while the current one is on the wire.
      let pending: Promise<Uint8Array> | undefined = readChunk(0);
      while (offset < input.blob.size && pending) {
        const bytes: Uint8Array = await pending;
        if (bytes.byteLength === 0) throw new Error("Attachment upload made no progress.");
        const nextOffset = offset + bytes.byteLength;
        pending = nextOffset < input.blob.size ? readChunk(nextOffset) : undefined;
        // A failed upload must not leave an unobserved read rejection behind.
        pending?.catch(() => undefined);
        const result = await this.uploadAttachmentChunk({
          uploadId: created.uploadId,
          offset,
          data: bytes,
          timeoutMs: LONG_REMOTE_REQUEST_TIMEOUT_MS,
        });
        if (result.received !== nextOffset) {
          throw new Error("Attachment upload reported an unexpected size.");
        }
        if (result.received === input.blob.size) {
          if (result.path === undefined) throw new Error("Attachment upload did not finish.");
          return result.path;
        }
        if (result.path !== undefined) {
          throw new Error("Attachment upload finished before every byte was received.");
        }
        offset = result.received;
      }
      throw new Error("Attachment upload did not finish.");
    } catch (error) {
      // The host may have been replaced or downgraded since the capability was cached.
      this.chunkedUploadCapabilityCache = undefined;
      if (uploadId !== undefined)
        await this.cancelAttachmentUpload(uploadId).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The host's chunked-upload capability. A supported capability is cached for
   * this client (one credential and endpoint) so each large file does not pay an
   * uncached environment round trip; an unsupported or failed lookup is never
   * cached, so an upgraded host is picked up on the next attempt.
   */
  private async chunkedUploadCapability(fileName: string): Promise<ChunkedUploadCapability> {
    const cached = this.chunkedUploadCapabilityCache;
    if (cached && cached.expiresAt > Date.now()) return cached.capability;
    this.chunkedUploadCapabilityCache = undefined;
    const descriptor = await this.environment();
    const capability = descriptor.capabilities?.chunkedAttachmentUpload;
    if (
      capability === undefined ||
      !(
        capability.versions.includes(CHUNKED_ATTACHMENT_UPLOAD_VERSION) ||
        capability.versions.includes(PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION)
      )
    ) {
      throw new RemoteAttachmentTooLargeError(
        fileName,
        SINGLE_REQUEST_ATTACHMENT_BYTES,
        "host-outdated",
      );
    }
    this.chunkedUploadCapabilityCache = {
      capability,
      expiresAt: Date.now() + CHUNKED_UPLOAD_CAPABILITY_TTL_MS,
    };
    return capability;
  }

  async schedules(): Promise<ScheduledTask[]> {
    const result = parseResponse(
      remoteSchedulesResponseSchema,
      await this.requestJson("/api/schedules"),
      "schedules",
    );
    return result.schedules;
  }

  private async scheduleCommand(
    command: RemoteScheduleCommand,
  ): Promise<ScheduledTask | undefined> {
    const result = parseResponse(
      remoteSchedulesResponseSchema,
      await this.requestJson("/api/schedules/command", { method: "POST", body: command }),
      "schedule command",
    );
    return result.schedule;
  }

  async createSchedule(task: ScheduledTaskInput): Promise<ScheduledTask> {
    const schedule = await this.scheduleCommand({ kind: "create", task });
    if (!schedule) throw new Error("The desktop did not return the created schedule.");
    return schedule;
  }

  async updateSchedule(id: string, task: ScheduledTaskInput): Promise<ScheduledTask> {
    const schedule = await this.scheduleCommand({ kind: "update", id, task });
    if (!schedule) throw new Error("The desktop did not return the updated schedule.");
    return schedule;
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.scheduleCommand({ kind: "delete", id });
  }

  async runScheduleNow(id: string): Promise<ScheduledTask> {
    const schedule = await this.scheduleCommand({ kind: "run", id });
    if (!schedule) throw new Error("The desktop did not return the running schedule.");
    return schedule;
  }

  async scheduleRuns(id: string): Promise<ScheduledTaskRun[]> {
    const query = new URLSearchParams({ id });
    const result = parseResponse(
      remoteScheduleRunsResponseSchema,
      await this.requestJson(`/api/schedules/runs?${query.toString()}`),
      "schedule runs",
    );
    return result.runs;
  }

  async automationsSnapshot(query: ScheduleRunInboxQuery): Promise<AutomationsSnapshot> {
    return parseResponse(
      remoteAutomationsSnapshotSchema,
      await this.requestJson(`/api/automations?${this.scheduleInboxQuery(query)}`),
      "automation results",
    );
  }

  async scheduleRunInbox(query: ScheduleRunInboxQuery): Promise<ScheduledTaskRun[]> {
    const result = parseResponse(
      remoteScheduleRunsResponseSchema,
      await this.requestJson(`/api/schedules/inbox?${this.scheduleInboxQuery(query)}`),
      "run inbox",
    );
    return result.runs;
  }

  async updateScheduleRunState(
    payload: UpdateScheduleRunStatePayload,
  ): Promise<ScheduledTaskRun | null> {
    const result = parseResponse(
      remoteScheduleRunCommandResponseSchema,
      await this.requestJson("/api/schedules/runs/command", {
        method: "POST",
        body: { kind: "update-state", payload },
      }),
      "run state",
    );
    return result.run ?? null;
  }

  async cancelScheduleRun(id: string): Promise<boolean> {
    const result = parseResponse(
      remoteScheduleRunCommandResponseSchema,
      await this.requestJson("/api/schedules/runs/command", {
        method: "POST",
        body: { kind: "cancel", id },
      }),
      "run cancellation",
    );
    return result.cancelled ?? false;
  }

  private scheduleInboxQuery(query: ScheduleRunInboxQuery): string {
    return new URLSearchParams({
      filter: query.filter,
      ...(query.limit ? { limit: String(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.search ? { search: query.search } : {}),
    }).toString();
  }

  async getPrWatch(input: PrWatchKey): Promise<PrWatch | null> {
    const query = new URLSearchParams({
      projectId: input.projectId,
      prNumber: String(input.prNumber),
    });
    const result = parseResponse(
      prWatchResponseSchema,
      await this.requestJson(`/api/pr-watches?${query.toString()}`),
      "PR automation",
    );
    return result.watch;
  }

  async checkPrWatch(input: PrWatchKey): Promise<void> {
    await this.requestJson("/api/pr-watches/check", { method: "POST", body: input });
  }

  async upsertPrWatch(input: PrWatchInput): Promise<PrWatch> {
    const result = parseResponse(
      prWatchResponseSchema,
      await this.requestJson("/api/pr-watches", { method: "POST", body: input }),
      "PR automation",
    );
    if (!result.watch) throw new Error("The desktop did not return the PR automation state.");
    return result.watch;
  }

  async deletePrWatch(input: PrWatchKey): Promise<void> {
    await this.requestJson("/api/pr-watches", { method: "DELETE", body: input });
  }

  async upsertForgePrWatch(input: ForgePrWatchInput): Promise<PrWatch> {
    const result = parseResponse(
      prWatchResponseSchema,
      await this.requestJson("/api/pr-watches/scoped", { method: "POST", body: input }),
      "PR automation",
    );
    if (!result.watch) throw new Error("The desktop did not return the PR automation state.");
    return result.watch;
  }

  async syncPrWatchAgent(input: PrWatchAgentSync): Promise<void> {
    await this.requestJson("/api/pr-watches/agent", { method: "POST", body: input });
  }

  /**
   * Profile: local usage stats + identity, computed on the paired desktop's
   * SQLite store. Response shapes are typed contracts with no runtime schema
   * (like {@link providerUsage}), so only a light shape check. The stats
   * blobs carry many more keys than the check names, so they must stay
   * looseObject — a plain z.object would strip everything unnamed.
   */
  async profileDevices(): Promise<ProfileDevicesResponse> {
    return parseExactOptionalResponse<ProfileDevicesResponse>(
      profileDevicesResponseSchema,
      await this.requestJson("/api/profile/devices"),
      "profile devices",
    );
  }

  async profileCoreStats(req: ProfileStatsRequest): Promise<ProfileCoreStats> {
    return parseExactOptionalResponse<ProfileCoreStats>(
      profileCoreStatsSchema,
      await this.requestJson("/api/profile/core-stats", {
        method: "POST",
        body: req,
        retryableRead: true,
      }),
      "profile stats",
    );
  }

  async profileTokenStats(req: ProfileStatsRequest): Promise<ProfileTokenStats> {
    return parseExactOptionalResponse<ProfileTokenStats>(
      profileTokenStatsSchema,
      await this.requestJson("/api/profile/token-stats", {
        method: "POST",
        body: req,
        retryableRead: true,
      }),
      "profile token stats",
    );
  }

  async setProfileIdentity(identity: ProfileIdentity): Promise<ProfileIdentityResponse> {
    return parseExactOptionalResponse<ProfileIdentityResponse>(
      profileIdentityResponseSchema,
      await this.requestJson("/api/profile/identity", { method: "POST", body: identity }),
      "profile identity",
    );
  }

  async browserState(): Promise<RemoteBrowserState> {
    const result = parseResponse(
      browserStateResponseSchema,
      await this.requestJson("/api/browser/state"),
      "browser state",
    );
    return result.state;
  }

  async agentVision(
    threadId: string,
    preview = true,
    signal?: AbortSignal,
  ): Promise<AgentVision | null> {
    return parseResponse(
      agentVisionResponseSchema,
      await this.requestJson(
        `/api/threads/${encodeURIComponent(threadId)}/agent-vision?preview=${preview ? "1" : "0"}`,
        { ...(signal ? { signal } : {}) },
      ),
      "agent vision",
    );
  }

  /** Tab mutation (create/close/activate/navigate/…); returns the new state. */
  async browserCommand(command: RemoteBrowserCommand): Promise<RemoteBrowserState> {
    const result = parseResponse(
      browserStateResponseSchema,
      await this.requestJson("/api/browser/command", { method: "POST", body: command }),
      "browser state",
    );
    return result.state;
  }
}
