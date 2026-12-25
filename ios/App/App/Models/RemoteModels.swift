import Foundation

// MARK: - Environment & auth

struct RemoteEnvironmentDescriptor: Codable, Sendable, Equatable {
    var protocolVersion: Int
    var hostMode: String?
    var desktopId: String
    var label: String
    var appVersion: String
    var platform: String?
    var auth: Auth
    var endpoints: Endpoints
    var capabilities: Capabilities? = nil
    /// Read-only UI data. Unknown catalog versions remain opaque and optional.
    var toolPresentation: JSONValue? = nil

    struct Auth: Codable, Sendable, Equatable {
        /// Optional on the wire for older helpers; validated when present.
        var policy: String?
        var bootstrapMethods: [String]
        var sessionMethods: [String]
        var scopes: [String]
    }

    struct Endpoints: Codable, Sendable, Equatable {
        var httpBaseUrl: String
        var wsBaseUrl: String
    }

    struct Capabilities: Codable, Sendable, Equatable {
        var sessionImport: VersionedCapability? = nil
        var threadForks: VersionedCapability? = nil
        /// Shell actions and end dates on automations. Absent on older hosts, which drop both.
        var automationOptions: VersionedCapability? = nil
        var conversationSnapshots: VersionedCapability? = nil
        var pushRouting: VersionedCapability?
        /// Additive since browser-origin forward entry shipped. Absent on older
        /// hosts; unknown keys on newer hosts are ignored by the decoder.
        var browserForward: VersionedCapability?
        /// Additive: cursor-sync versions the host advertises (v2 = chunked
        /// terminal baselines with ack credit). Absent on older hosts.
        var terminalCursorSync: VersionedCapability?
        /// C1: host-owned environments v1. Emitted only when every environment
        /// route is usable on the host; absent hides the feature.
        var sshEnvironments: VersionedCapability?
        /// B1: durable runtime history notices v1. Advertised only by a host
        /// whose composition wires the durable gap/notice store; absence or an
        /// unknown-only version list means "not advertised here".
        var runtimeHistoryNotices: VersionedCapability?
        /// Bounded catalog-change signals v1. A declared connection receives
        /// `remote-projects-changed` as `{type, mode:"signal"}` with no rows
        /// and refreshes through the bounded catalog reads.
        var boundedCatalogChanges: VersionedCapability?
        /// Bounded project-command results v1. Advertised only by a host whose
        /// project-command route accepts the per-request result declaration;
        /// absence or an unknown-only version list means "not advertised here"
        /// and keeps the complete legacy result.
        var projectCommandResults: VersionedCapability?
        /// Existing narrow project catalog intents v1. Never infer support
        /// from the protocol generation or bounded-result capability.
        var catalogMutations: VersionedCapability?
        var threadRuntimeSelection: VersionedCapability? = nil
        /// Chunked composer file uploads. Absent on older hosts; supported
        /// only when `versions` contains 1 or 2 (v2 adds out-of-order,
        /// concurrent chunks bounded by `maxParallelChunks`).
        var chunkedAttachmentUpload: ChunkedAttachmentUpload? = nil

        struct VersionedCapability: Codable, Sendable, Equatable {
            var versions: [Int]
        }

        struct ChunkedAttachmentUpload: Codable, Sendable, Equatable {
            var versions: [Int]
            var maxBytes: Int64
            var chunkBytes: Int
            /// v2 only: how many chunk requests the host accepts in flight.
            /// Absent means 1 (sequential).
            var maxParallelChunks: Int? = nil

            /// Positive v1 advertisement.
            var isV1: Bool { versions.contains(1) && maxBytes > 0 && chunkBytes > 0 }
            /// Positive v2 advertisement (out-of-order, concurrent chunks).
            var isV2: Bool { versions.contains(2) && maxBytes > 0 && chunkBytes > 0 }
            /// Any upload protocol this client speaks. Other version lists are unsupported.
            var isSupported: Bool { isV1 || isV2 }

            /// Hard client-side ceiling on concurrent chunk requests.
            static let maximumClientParallelChunks = 4

            /// Concurrent chunk requests to run: 1 unless v2 advertises more,
            /// never above `maximumClientParallelChunks`.
            var uploadParallelism: Int {
                guard isV2 else { return 1 }
                return min(max(maxParallelChunks ?? 1, 1), Self.maximumClientParallelChunks)
            }
        }
    }
}

typealias ChunkedAttachmentUploadCapability = RemoteEnvironmentDescriptor.Capabilities.ChunkedAttachmentUpload

extension RemoteEnvironmentDescriptor {
    var advertisesConversationSnapshots: Bool {
        capabilities?.conversationSnapshots?.versions.contains(1) == true
    }
    /// Frozen wire version for origin-bound browser forward entry
    /// (`/forward/<id>/enter?fwt=…` two-hop exchange on the current route).
    static let browserForwardEntryVersion = 1
    /// Frozen wire version of the B1 durable history-notice capability.
    static let runtimeHistoryNoticesVersion = 1
    /// Frozen wire version of the bounded catalog-change signal capability.
    static let boundedCatalogChangesVersion = 1
    /// Frozen wire version of the bounded project-command result capability.
    static let projectCommandResultsVersion = 1

    /// True only when the environment handshake advertises browser-origin
    /// forward entry at the supported version. A positive signal only: absence
    /// or unknown versions mean "not advertised here" — never that raw TCP
    /// forwarding is unavailable (the `ports:forward` scope stays that gate)
    /// and never that entry is isolated.
    var advertisesBrowserForwardEntry: Bool {
        capabilities?.browserForward?.versions
            .contains(Self.browserForwardEntryVersion) == true
    }

    /// True only when the handshake advertises durable history notices at the
    /// supported version. Positive signal only; every failure/absence is "not
    /// advertised" and leaves transcript reads undeclared.
    var advertisesRuntimeHistoryNotices: Bool {
        capabilities?.runtimeHistoryNotices?.versions
            .contains(Self.runtimeHistoryNoticesVersion) == true
    }

    /// True only when the handshake advertises bounded catalog-change signals
    /// at the supported version.
    var advertisesBoundedCatalogChanges: Bool {
        capabilities?.boundedCatalogChanges?.versions
            .contains(Self.boundedCatalogChangesVersion) == true
    }

    /// True only when the handshake advertises bounded project-command results
    /// at the supported version. Positive signal only; every failure/absence is
    /// "not advertised" and keeps the complete legacy request/result.
    var advertisesProjectCommandResults: Bool {
        capabilities?.projectCommandResults?.versions
            .contains(Self.projectCommandResultsVersion) == true
    }
    var advertisesCatalogMutations: Bool {
        capabilities?.catalogMutations?.versions.contains(1) == true
    }
}

struct RemoteAccessTokenResult: Codable, Sendable, Equatable {
    var accessToken: String
    var tokenType: String
    var expiresAt: String
    var scopes: [String]
}

struct RemoteWebSocketTicketResult: Codable, Sendable, Equatable {
    var ticket: String
    var expiresAt: String
}

struct RemoteHttpErrorPayload: Codable, Sendable {
    struct ErrorBody: Codable, Sendable {
        var code: String
        var message: String
    }

    var error: ErrorBody
}

// MARK: - Shell snapshot

/// Runtime environment pinned for a provider that cannot execute natively
/// (`threadConfigSchema.executionEnvironment`, remote protocol v9). The host
/// replaces thread configs wholesale on every config-carrying mutation, so
/// this field must survive every native round-trip or a pinned distro is
/// silently reset to the host default.
struct RemoteExecutionEnvironment: Codable, Sendable, Hashable {
    var kind: String
    var distro: String
}

struct ThreadConfig: Codable, Sendable, Hashable {
    var model: String
    var runtimeVariant: String? = nil
    var effort: String?
    var contextSize: String?
    var fast: Bool?
    var thinking: Bool?
    /// Per-thread workflow mode (`threadConfigSchema.workflows`); only offered
    /// for models the provider lists in `workflowModels`.
    var workflows: Bool?
    var mode: String?
    var approvalPolicy: String?
    var approvalsReviewer: String?
    var sandboxMode: String?
    var browserMcp: Bool?
    var crossagentMcp: Bool?
    var computerUse: Bool?
    var chromeMcp: Bool?
    var mcpServerOverrides: [String: Bool]?
    var pluginOverrides: [String: Bool]?
    var executionEnvironment: RemoteExecutionEnvironment?
    var crew: JSONValue? = nil
    var importedFrom: RemoteImportedSession? = nil
    var selectionBinding: ModelSelectionBinding? = nil

    static let empty = ThreadConfig(model: "default")
}

extension ThreadConfig {
    private enum CodingKeys: String, CodingKey {
        case model, runtimeVariant, effort, contextSize, fast, thinking, workflows, mode, approvalPolicy
        case approvalsReviewer, sandboxMode, browserMcp, crossagentMcp, computerUse, chromeMcp
        case mcpServerOverrides, pluginOverrides, executionEnvironment, crew, importedFrom, selectionBinding
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        model = try values.decode(String.self, forKey: .model)
        runtimeVariant = try values.decodeIfPresent(String.self, forKey: .runtimeVariant)
        effort = try values.decodeIfPresent(String.self, forKey: .effort)
        contextSize = try values.decodeIfPresent(String.self, forKey: .contextSize)
        fast = try values.decodeIfPresent(Bool.self, forKey: .fast)
        thinking = try values.decodeIfPresent(Bool.self, forKey: .thinking)
        workflows = try values.decodeIfPresent(Bool.self, forKey: .workflows)
        mode = try values.decodeIfPresent(String.self, forKey: .mode)
        approvalPolicy = try values.decodeIfPresent(String.self, forKey: .approvalPolicy)
        approvalsReviewer = try values.decodeIfPresent(String.self, forKey: .approvalsReviewer)
        sandboxMode = try values.decodeIfPresent(String.self, forKey: .sandboxMode)
        browserMcp = try values.decodeIfPresent(Bool.self, forKey: .browserMcp)
        crossagentMcp = try values.decodeIfPresent(Bool.self, forKey: .crossagentMcp)
        computerUse = try values.decodeIfPresent(Bool.self, forKey: .computerUse)
        chromeMcp = try values.decodeIfPresent(Bool.self, forKey: .chromeMcp)
        mcpServerOverrides = try values.decodeIfPresent([String: Bool].self, forKey: .mcpServerOverrides)
        pluginOverrides = try values.decodeIfPresent([String: Bool].self, forKey: .pluginOverrides)
        executionEnvironment = try values.decodeIfPresent(RemoteExecutionEnvironment.self, forKey: .executionEnvironment)
        importedFrom = try values.decodeIfPresent(RemoteImportedSession.self, forKey: .importedFrom)
        // Present null/future/unknown records fail, matching the strict wire
        // codec; an absent legacy record remains a valid unbound selection.
        selectionBinding = values.contains(.selectionBinding)
          ? try values.decode(ModelSelectionBinding.self, forKey: .selectionBinding) : nil
        // Absent keeps the host's binding untouched; an explicit null is kept as `.null`.
        if values.contains(.crew) {
            crew = try values.decode(JSONValue.self, forKey: .crew)
        } else {
            crew = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(model, forKey: .model)
        try values.encodeIfPresent(runtimeVariant, forKey: .runtimeVariant)
        try values.encodeIfPresent(effort, forKey: .effort)
        try values.encodeIfPresent(contextSize, forKey: .contextSize)
        try values.encodeIfPresent(fast, forKey: .fast)
        try values.encodeIfPresent(thinking, forKey: .thinking)
        try values.encodeIfPresent(workflows, forKey: .workflows)
        try values.encodeIfPresent(mode, forKey: .mode)
        try values.encodeIfPresent(approvalPolicy, forKey: .approvalPolicy)
        try values.encodeIfPresent(approvalsReviewer, forKey: .approvalsReviewer)
        try values.encodeIfPresent(sandboxMode, forKey: .sandboxMode)
        try values.encodeIfPresent(browserMcp, forKey: .browserMcp)
        try values.encodeIfPresent(crossagentMcp, forKey: .crossagentMcp)
        try values.encodeIfPresent(computerUse, forKey: .computerUse)
        try values.encodeIfPresent(chromeMcp, forKey: .chromeMcp)
        try values.encodeIfPresent(mcpServerOverrides, forKey: .mcpServerOverrides)
        try values.encodeIfPresent(pluginOverrides, forKey: .pluginOverrides)
        try values.encodeIfPresent(executionEnvironment, forKey: .executionEnvironment)
        try values.encodeIfPresent(crew, forKey: .crew)
        try values.encodeIfPresent(importedFrom, forKey: .importedFrom)
        try values.encodeIfPresent(selectionBinding, forKey: .selectionBinding)
    }
}

struct RemoteImportedSession: Codable, Sendable, Hashable {
    let path: String
    let importedAt: String
}

struct RemoteSlashCommand: Codable, Sendable, Hashable {
    let id: String
    let label: String
    var description: String? = nil
    var argumentHint: String? = nil
    var section: String? = nil
    var skillName: String? = nil
    var skillPath: String? = nil
    var skillInvocation: String? = nil
    var skillProvider: String? = nil
    var skillScope: String? = nil
    var pluginId: String? = nil
    var pluginName: String? = nil
}

/// The supervisor's `SessionRef` for a live structured session: the provider
/// session id plus the optional opaque execution identity captured when the
/// session was created. Absent on hosts predating the field and on threads
/// without a structured session.
struct RemoteSessionRef: Codable, Sendable, Hashable {
    var providerSessionID: String
    var discoveredAt: String
    var executionIdentity: String?

    private enum CodingKeys: String, CodingKey {
        case providerSessionID = "providerSessionId"
        case discoveredAt
        case executionIdentity
    }
}

struct RemoteThreadPullRequestLink: Codable, Sendable, Hashable, Identifiable {
    struct MergeQueueRef: Codable, Sendable, Hashable {
        var state: String
        var position: Int? = nil
        var estimatedTimeToMerge: Int? = nil
    }

    struct StackRef: Codable, Sendable, Hashable {
        var kind: String? = nil
        var number: Int? = nil
        var position: Int
        var size: Int
        var base: String? = nil
    }

    var projectId: String
    var repository: String
    var number: Int
    var url: String
    var source: String
    var headBranch: String? = nil
    var baseBranch: String? = nil
    var title: String? = nil
    var state: String? = nil
    var isDraft: Bool? = nil
    var isInMergeQueue: Bool? = nil
    var mergeQueue: MergeQueueRef? = nil
    var additions: Int? = nil
    var deletions: Int? = nil
    var checksStatus: String? = nil
    var reviewDecision: String? = nil
    var mergeable: String? = nil
    var mergeStateStatus: String? = nil
    var stack: StackRef? = nil
    var linkedAt: String
    var updatedAt: String

    var id: String { "\(projectId):\(repository.lowercased())#\(number)" }
}

struct RemoteThread: Codable, Sendable, Identifiable, Hashable {
    var forkedFrom: JSONValue? = nil
    var id: String
    var remoteServerId: String?
    var remoteId: String?
    var projectId: String
    var title: String
    var agentKind: String
    var agentInstanceId: String?
    var config: ThreadConfig
    var status: String
    var threadStatusSource: String?
    var attention: String
    var canResumeWithConfig: Bool?
    var worktreePath: String?
    var worktreeBranch: String?
    var archived: Bool?
    // Already optional on the wire. Older native catalog caches use updatedAt.
    var archivedAt: String? = nil
    var done: Bool?
    var starred: Bool?
    var presentationMode: String?
    var createdAt: String
    var updatedAt: String
    var activeTurnStartedAt: String?
    var lastTurnStartedAt: String?
    var lastTurnEndedAt: String?
    var errorMessage: String?
    var slashCommands: [RemoteSlashCommand]? = nil
    /// Live negotiated session-control inventory for the thread's current
    /// structured session, kept as raw JSON in the shared descriptor shape
    /// (`src/shared/contracts/sessionConfigOptions.ts`). The domain model uses
    /// raw JSON alongside the generated wire bindings. Tri-state: absent on older hosts, `null`
    /// retires a retired session's inventory, `[]` is an active-but-empty
    /// session. Strict projection happens in the rich-chat composer catalog.
    var sessionConfigOptions: JSONValue? = nil
    /// Host-owned cut-off marker (`error` | `restart`) for a turn that ended
    /// unfinished without Stop; absent on older hosts and once a turn starts.
    var interruptedTurn: String? = nil
    var parentThreadId: String?
    var groupId: String?
    var groupName: String?
    /// Live structured-session identity; absent on older hosts.
    var sessionRef: RemoteSessionRef?
    /// Linked pull requests persisted on the host; absent on older hosts.
    var pullRequests: [RemoteThreadPullRequestLink]? = nil
    /// Readonly host projection. Absence is unknown, never permission to launch or mutate.
    @WorkspaceDirectoryProjection var additionalDirectories: [ProjectLocation]? = nil
    @WorkspaceGrantRevisionProjection var workspaceGrantRevision: Int64? = nil

    var isArchived: Bool { archived ?? false }
    var isDone: Bool { done ?? false }
    var isStarred: Bool { starred ?? false }
}

struct RemoteRuntimeSummary: Codable, Sendable, Hashable {
    var itemCount: Int
    var latestItemId: String?
    var latestItemType: String?
    var latestItemState: String?
}

/// Read-only projection of the existing optional remoteHostWorkspaceSchema.
/// Older protocol-14 hosts omit names; clients keep their own workspace filing.
struct RemoteHostWorkspace: Codable, Sendable, Equatable {
    let id: String
    let name: String
}

struct RemoteShellSnapshot: Codable, Sendable, Equatable {
    var snapshotSeq: Int
    var projects: [RemoteProject]
    var threads: [RemoteThread]
    var runtimeSummariesByThread: [String: RemoteRuntimeSummary]
    var updatedAt: String
    /// Additive since git summaries shipped. Absent on older hosts — kept as raw
    /// JSON so a decode failure in one entry cannot reject the whole snapshot
    /// route; strict projection happens at install time.
    var gitSummariesByThread: JSONValue?
    /// Additive normalized host-owned Git/PR state. Absent on legacy hosts.
    var gitState: JSONValue?
    /// B4 bounded-page carries. Absent on legacy hosts and absent in every
    /// in-memory snapshot assembled from a legacy response.
    var reads: String? = nil
    var threadsNextCursor: String? = nil
    var projectsNextCursor: String? = nil
    var snapshotEpoch: String? = nil
    var workspaces: [RemoteHostWorkspace]? = nil
}

extension RemoteShellSnapshot {
    /// Strict projection of the additive git summaries. `nil` means the host
    /// omitted the field and the cached summaries must be preserved.
    func decodedGitSummaries() throws -> [String: GitThreadSummary]? {
        guard let gitSummariesByThread else { return nil }
        return try GitThreadSummary.map(wire: gitSummariesByThread)
    }

    /// Strict projection of the additive Git/PR state snapshot.
    func decodedGitState() throws -> GitStateSnapshot? {
        guard let gitState else { return nil }
        return try GitStateSnapshot(wire: gitState)
    }
}

// MARK: - B1 durable history notices

/// The durable thread-level history-incomplete notice as the transcript
/// renders it. Wire shape is the host's `remoteRuntimeHistoryNoticeSchema`;
/// `refusedEvents`/`refusedBytes` are cumulative lower bounds, never exact
/// loss totals, and the idempotence token is deliberately absent (it is a
/// server-side key, never a client credential).
struct RemoteHistoryNotice: Codable, Sendable, Equatable, Hashable {
    var kind: String
    var source: String
    var reason: String
    var refusedEvents: Int
    var refusedBytes: Int
    var acknowledgedCount: Int
    var firstAcknowledgedAt: Int
    var lastAcknowledgedAt: Int
}

/// The current unacknowledged episode's opaque precondition. `token` is echoed
/// back to the acknowledge route; `suspect` episodes come from a surviving
/// boot touch and carry a foreign boot epoch instead of a UUID.
struct RemoteHistoryGapDescriptor: Codable, Sendable, Equatable, Hashable {
    var token: String
    var source: String
    var reason: String
    var refusedEvents: Int
    var refusedBytes: Int
    var createdAt: Int
}

/// `GET /api/threads/{threadId}/runtime/gap` result.
struct RemoteHistoryGapRead: Equatable, Sendable {
    var gap: RemoteHistoryGapDescriptor?
    var notice: RemoteHistoryNotice?
}

/// The acknowledgement outcome projection. `applied` records the notice and
/// clears the matching episode; `already` replays a previously recorded
/// acknowledgement (zero writes); `stale` means the echoed token no longer
/// matches the current episode — `current` is the truthful state, which may be
/// clean (`nil`). A client never auto-acknowledges the replacement.
enum RemoteHistoryGapAcknowledgeOutcome: Equatable, Sendable {
    case applied(notice: RemoteHistoryNotice, supersededAcceptedEvents: Int)
    case already(notice: RemoteHistoryNotice)
    case stale(current: RemoteHistoryGapDescriptor?)
}

// MARK: - Thread history

struct PersistedRuntimeItem: Codable, Sendable, Identifiable, Hashable {
    var id: String
    var type: String
    var state: String
    var payload: JSONValue?
    var streams: [String: String]
    var parentItemId: String?
    /// Only opt-in history projections omit bodies; live events stay complete.
    var detailsDeferred: Bool? = nil

    /// Best-effort text for transcript rows (canonical streams + payload content blocks).
    var displayText: String {
        TranscriptText.displayText(for: self)
    }
}

struct RemoteThreadSnapshot: Codable, Sendable, Equatable {
    var snapshotSeq: Int
    var thread: RemoteThread
    var runtimeItems: [PersistedRuntimeItem]
    var runtimeNextCursor: Int?
    var completedTurns: [JSONValue]
    var contextUsage: JSONValue?
    var terminalScrollback: String?
    var updatedAt: String
    /// Tri-state follow-up queue: `followUpQueuePresent == false` means the
    /// wire field was absent (supervisor read failed — callers preserve the
    /// projected queue); explicit null clears; an object carries queue state.
    var followUpQueue: JSONValue?
    var followUpQueuePresent: Bool = false
    /// B4: `ct1.` continuation for older completed turns. Absent on legacy
    /// hosts and on legacy responses; additive on declared hosts.
    var completedTurnsNextCursor: String? = nil
    /// B4 capability echo; present only on bounded declared-host responses.
    var reads: String? = nil
    /// B1 durable history notice. Optional on the wire and absent on hosts
    /// without the feature; an omitted field never clears a retained notice.
    var runtimeNotice: RemoteHistoryNotice? = nil
    /// Authoritative live background work. Raw JSON so the strict protocol
    /// `backgroundTaskSchema` parser stays the single field decoder; `nil`
    /// with `backgroundTasksPresent == false` means an old host that does not
    /// report the roster, and retained live metadata must be preserved.
    var backgroundTasks: [JSONValue]? = nil
    var backgroundTasksPresent: Bool = false
    /// App projection of validated cache metadata. The generated root codec
    /// owns its wire schema; only durable fields may be reused on a match.
    var historyCache: JSONValue? = nil
    var historyProjection: String? = nil
    var runtimeResumeCursor: String? = nil

    private enum CodingKeys: String, CodingKey {
        case snapshotSeq, thread, runtimeItems, runtimeNextCursor, completedTurns
        case contextUsage, terminalScrollback, updatedAt, followUpQueue
        case completedTurnsNextCursor, reads, runtimeNotice, backgroundTasks, historyCache, historyProjection
        case runtimeResumeCursor
    }

    init(
        snapshotSeq: Int,
        thread: RemoteThread,
        runtimeItems: [PersistedRuntimeItem],
        runtimeNextCursor: Int? = nil,
        completedTurns: [JSONValue],
        contextUsage: JSONValue? = nil,
        terminalScrollback: String? = nil,
        updatedAt: String,
        followUpQueue: JSONValue? = nil,
        followUpQueuePresent: Bool = false,
        completedTurnsNextCursor: String? = nil,
        reads: String? = nil,
        runtimeNotice: RemoteHistoryNotice? = nil,
        backgroundTasks: [JSONValue]? = nil,
        backgroundTasksPresent: Bool = false,
        historyCache: JSONValue? = nil,
        historyProjection: String? = nil,
        runtimeResumeCursor: String? = nil
    ) {
        self.snapshotSeq = snapshotSeq
        self.thread = thread
        self.runtimeItems = runtimeItems
        self.runtimeNextCursor = runtimeNextCursor
        self.completedTurns = completedTurns
        self.contextUsage = contextUsage
        self.terminalScrollback = terminalScrollback
        self.updatedAt = updatedAt
        self.followUpQueue = followUpQueue
        self.followUpQueuePresent = followUpQueuePresent
        self.completedTurnsNextCursor = completedTurnsNextCursor
        self.reads = reads
        self.runtimeNotice = runtimeNotice
        self.backgroundTasks = backgroundTasks
        self.backgroundTasksPresent = backgroundTasksPresent
        self.historyCache = historyCache
        self.historyProjection = historyProjection
        self.runtimeResumeCursor = runtimeResumeCursor
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        snapshotSeq = try container.decode(Int.self, forKey: .snapshotSeq)
        thread = try container.decode(RemoteThread.self, forKey: .thread)
        runtimeItems = try container.decode([PersistedRuntimeItem].self, forKey: .runtimeItems)
        runtimeNextCursor = try container.decodeIfPresent(Int.self, forKey: .runtimeNextCursor)
        completedTurns = try container.decode([JSONValue].self, forKey: .completedTurns)
        contextUsage = try container.decodeIfPresent(JSONValue.self, forKey: .contextUsage)
        terminalScrollback = try container.decodeIfPresent(String.self, forKey: .terminalScrollback)
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
        if container.contains(.followUpQueue) {
            followUpQueuePresent = true
            followUpQueue = try container.decodeIfPresent(JSONValue.self, forKey: .followUpQueue)
        } else {
            followUpQueuePresent = false
            followUpQueue = nil
        }
        completedTurnsNextCursor = try container.decodeIfPresent(
            String.self, forKey: .completedTurnsNextCursor
        )
        reads = try container.decodeIfPresent(String.self, forKey: .reads)
        runtimeNotice = try container.decodeIfPresent(RemoteHistoryNotice.self, forKey: .runtimeNotice)
        historyCache = try container.decodeIfPresent(JSONValue.self, forKey: .historyCache)
        historyProjection = try container.decodeIfPresent(String.self, forKey: .historyProjection)
        runtimeResumeCursor = try container.decodeIfPresent(String.self, forKey: .runtimeResumeCursor)
        if container.contains(.backgroundTasks) {
            backgroundTasksPresent = true
            backgroundTasks = try container.decodeIfPresent([JSONValue].self, forKey: .backgroundTasks)
        } else {
            backgroundTasksPresent = false
            backgroundTasks = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(snapshotSeq, forKey: .snapshotSeq)
        try container.encode(thread, forKey: .thread)
        try container.encode(runtimeItems, forKey: .runtimeItems)
        try container.encodeIfPresent(runtimeNextCursor, forKey: .runtimeNextCursor)
        try container.encode(completedTurns, forKey: .completedTurns)
        try container.encodeIfPresent(contextUsage, forKey: .contextUsage)
        try container.encodeIfPresent(terminalScrollback, forKey: .terminalScrollback)
        try container.encode(updatedAt, forKey: .updatedAt)
        if followUpQueuePresent {
            try container.encode(followUpQueue, forKey: .followUpQueue)
        }
        try container.encodeIfPresent(completedTurnsNextCursor, forKey: .completedTurnsNextCursor)
        try container.encodeIfPresent(reads, forKey: .reads)
        try container.encodeIfPresent(runtimeNotice, forKey: .runtimeNotice)
        if backgroundTasksPresent {
            try container.encode(backgroundTasks, forKey: .backgroundTasks)
        }
    }
}

struct RemoteRuntimeItemsPage: Codable, Sendable, Equatable {
    var items: [PersistedRuntimeItem]
    var nextCursor: Int?
    /// B1 additive notice carry on item pages. Absent leaves a retained notice
    /// untouched; the turns page deliberately carries no notice field.
    var runtimeNotice: RemoteHistoryNotice? = nil
}

// MARK: - WebSocket envelopes

enum RemoteWebSocketServerMessage: Sendable, Equatable {
    /// `epoch` is present only on an `eventEpoch=v1` connection to a host that reports one.
    case ready(seq: Int, epoch: String?)
    case event(seq: Int, event: JSONValue)
    case resyncRequired(seq: Int, reason: String)
    case pong(id: String?, sentAt: Double?, receivedAt: Double)
    case terminalOutput(id: String, data: String)
    case unknown(type: String, raw: JSONValue)

    static func decode(from data: Data) throws -> RemoteWebSocketServerMessage {
        let canonical = try GeneratedRemoteV3Contract.serverWebSocketMessage(data)
        let root = try JSONDecoding.decode(JSONValue.self, from: canonical)
        guard case .object(let object) = root,
            case .string(let type)? = object["type"]
        else {
            throw RemoteClientError.invalidResponse("WebSocket message missing type.")
        }

        switch type {
        case "ready":
            guard let seq = object["seq"]?.numberInt else {
                throw RemoteClientError.invalidResponse("ready missing seq")
            }
            let epoch = object["epoch"]?.stringValue
            return .ready(seq: seq, epoch: epoch?.isEmpty == false ? epoch : nil)
        case "event":
            guard let seq = object["seq"]?.numberInt,
                let event = object["event"]
            else {
                throw RemoteClientError.invalidResponse("event missing fields")
            }
            return .event(seq: seq, event: event)
        case "resync-required":
            guard let seq = object["seq"]?.numberInt,
                let reason = object["reason"]?.stringValue
            else {
                throw RemoteClientError.invalidResponse("resync-required missing fields")
            }
            return .resyncRequired(seq: seq, reason: reason)
        case "pong":
            let id = object["id"]?.stringValue
            let sentAt = object["sentAt"]?.numberValue
            guard let receivedAt = object["receivedAt"]?.numberValue else {
                throw RemoteClientError.invalidResponse("pong missing receivedAt")
            }
            return .pong(id: id, sentAt: sentAt, receivedAt: receivedAt)
        case "terminal-output":
            guard let id = object["id"]?.stringValue,
                let data = object["data"]?.stringValue
            else {
                throw RemoteClientError.invalidResponse("terminal-output missing fields")
            }
            return .terminalOutput(id: id, data: data)
        default:
            return .unknown(type: type, raw: root)
        }
    }
}

extension JSONValue {
    var numberValue: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    /// Exact JSON integer only — rejects fractional, NaN, and infinite values (no Int truncation).
    var numberInt: Int? {
        guard let number = numberValue, number.isFinite else { return nil }
        return Int(exactly: number)
    }
}

// MARK: - Client errors

struct RemoteClientError: LocalizedError, Sendable, Equatable {
    var message: String
    var status: Int
    var code: String
    /// Allowlisted response headers captured for a failed request (C1 R1).
    /// Only evidence a caller explicitly asked for is ever retained.
    var responseEvidence: [String: String]?
    /// Optional parsed `Retry-After` delay in milliseconds for 429/503 admission refusals.
    var retryAfterMs: Int? = nil

    var errorDescription: String? { message }

    static func invalidResponse(_ message: String) -> RemoteClientError {
        RemoteClientError(message: message, status: 500, code: "invalid_response")
    }

    static func protocolMismatch(found: Int?) -> RemoteClientError {
        RemoteClientError(
            message: PairingError.protocolVersionMismatch(found: found).errorDescription
                ?? "Protocol mismatch",
            status: 409,
            code: "protocol_version_mismatch"
        )
    }

    static var certificateMismatch: RemoteClientError {
        RemoteClientError(
            message: TlsCertPin.mismatchMessage,
            status: 502,
            code: TlsCertPin.mismatchCode
        )
    }

    /// Unsupported auth policy / bootstrap / session method literals (terminal incompatible).
    static func unsupportedEnvironment(_ message: String) -> RemoteClientError {
        RemoteClientError(message: message, status: 409, code: "unsupported_environment")
    }

    var isUnauthorized: Bool { status == 401 || status == 403 }
    var isNotFound: Bool { status == 404 }
    var isTransportFailure: Bool {
        status == 0 || status == 502 || status == 504 || code == "timeout" || code == "network"
    }
}
