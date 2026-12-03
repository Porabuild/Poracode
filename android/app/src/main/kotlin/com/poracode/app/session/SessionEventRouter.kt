package com.poracode.app.session

import com.poracode.app.model.PersistedRuntimeItem
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteWebSocketServerMessage
import com.poracode.app.model.array
import com.poracode.app.model.asObjectOrNull
import com.poracode.app.model.booleanOrNull
import com.poracode.app.model.obj
import com.poracode.app.model.string
import com.poracode.app.model.stringOrNull
import com.poracode.app.protocol.RuntimeEventReducer
import com.poracode.app.protocol.ThreadHydrationCoordinator
import com.poracode.app.protocol.ThreadRuntimeDomainState
import com.poracode.app.push.RemoteUserNotificationEvent
import com.poracode.app.push.RemoteNotificationReplayGate
import com.poracode.app.session.replay.GitSummaryIndexCache
import com.poracode.app.session.replay.HostReplayCacheUi
import com.poracode.app.session.replay.ReplayOutcome
import com.poracode.app.session.replay.SequencedEventApplier
import com.poracode.app.session.replay.SequencedReplayController
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Routes live WebSocket events into thread items + domain state.
 * Screens never own decoding.
 */
class SessionEventRouter(
    private val scope: CoroutineScope,
    private val jobs: SessionLifecycleJobs,
    private val hydration: ThreadHydrationCoordinator,
    private val isForeground: () -> Boolean,
    private val allowsLiveEvents: () -> Boolean,
    private val openThreadGeneration: () -> Int,
    private val state: () -> AppSession.UiState,
    private val updateState: ((AppSession.UiState) -> AppSession.UiState) -> Unit,
    private val setLastSeenSeq: (Int) -> Unit,
    private val refreshSnapshot: () -> Unit,
    private val refreshOpenThreadMetadata: suspend () -> Unit,
    private val api: () -> com.poracode.app.transport.RemoteApiGateway?,
    private val ioDispatcher: CoroutineDispatcher,
    private val handleUnauthorized: (String?) -> Unit,
    private val requestResync: (String) -> Unit = {},
    private val richChatEventSink: (Int, JsonElement) -> Unit = { _, _ -> },
    private val replayController: SequencedReplayController = SequencedReplayController(
        com.poracode.app.session.replay.HostStateCache(),
    ),
    private val onReplaySideEffects: (ReplayOutcome, Int) -> Unit = { _, _ -> },
    private val applyGitInterests: (List<com.poracode.app.protocol.git.GitInterest>) -> Unit = {},
    private val heavyReviewTarget: () -> HeavyReviewTarget? = { null },
    private val presentRemoteNotification: (
        RemoteUserNotificationEvent,
        Boolean,
    ) -> Unit = { _, _ -> },
    /**
     * Bounded catalog owner. Membership events schedule catalog passes and
     * `thread-state`/`thread-exited` update rows in place; a null catalog keeps
     * the legacy assembled-refresh behavior for tests that do not need one.
     */
    private val catalog: com.poracode.app.session.catalog.CatalogSyncController? = null,
) {
    /** Reader-thread writes, Main reads — see the volatile note on lastSeenSeq. */
    @Volatile
    private var lastSeededSnapshotSeq: Int? = null
    private val notificationReplay = RemoteNotificationReplayGate()
    fun handleServerMessage(message: RemoteWebSocketServerMessage) {
        seedFromLatestSnapshotIfNeeded()
        if (!allowsLiveEvents()) {
            if (message is RemoteWebSocketServerMessage.ResyncRequired) {
                setLastSeenSeq(message.seq)
            }
            return
        }
        when (message) {
            is RemoteWebSocketServerMessage.Ready -> notificationReplay.noteReady(message.seq)
            is RemoteWebSocketServerMessage.Event -> {
                val notification = try {
                    RemoteUserNotificationEvent.decodeIfPresent(message.event)
                } catch (_: Exception) {
                    return
                }
                if (notification != null) {
                    richChatEventSink(message.seq, message.event)
                    presentRemoteNotification(notification, notificationReplay.isReplay(message.seq))
                    setLastSeenSeq(message.seq)
                    return
                }
                // The seven sequenced replay transitions own strict
                // apply-before-cursor semantics: apply transactionally first,
                // and only advance the cursor after a successful apply. A stale
                // host or failed decode never mutates state or advances.
                val replayOutcome = replayController.handle(message.event)
                if (replayOutcome.handled) {
                    if (replayOutcome.applied) {
                        mirrorReplayCacheIntoState(replayOutcome.resetThreadIds)
                        onReplaySideEffects(replayOutcome, message.seq)
                        richChatEventSink(message.seq, message.event)
                        setLastSeenSeq(message.seq)
                    }
                    return
                }
                richChatEventSink(message.seq, message.event)
                val openId = state().openThreadId
                val gen = openThreadGeneration()
                if (openId != null && hydration.isHydrating) {
                    val batches = RuntimeEventReducer.collectRuntimeEvents(message.event)
                    val targetsOpen = batches.any { it.threadId == openId } ||
                        eventTargetsThread(message.event, openId) ||
                        (batches.isEmpty() && legacyFlatAffectsOpenThread(message.event))
                    if (targetsOpen) {
                        val disposition = hydration.dispositionForLive(
                            eventThreadId = openId,
                            openThreadId = openId,
                            openGeneration = gen,
                        )
                        if (disposition == ThreadHydrationCoordinator.LiveDisposition.Buffer) {
                            val buffered = hydration.bufferFrame(
                                seq = message.seq,
                                threadId = openId,
                                event = message.event,
                                openGeneration = gen,
                            )
                            if (buffered ==
                                ThreadHydrationCoordinator.BufferResult.Overflow
                            ) {
                                requestResync("hydration_buffer_overflow")
                                return
                            }
                            if (RuntimeEventReducer.shouldRefreshShell(message.event)) {
                                scheduleShellRefresh()
                            }
                            setLastSeenSeq(message.seq)
                            return
                        }
                    }
                }
                applyLiveEvent(message.event, message.seq.toLong())
                setLastSeenSeq(message.seq)
            }
            is RemoteWebSocketServerMessage.ResyncRequired -> {
                setLastSeenSeq(message.seq)
            }
            is RemoteWebSocketServerMessage.Pong,
            is RemoteWebSocketServerMessage.TerminalOutput,
            is RemoteWebSocketServerMessage.Unknown,
            -> Unit
        }
    }

    fun applyLiveEvent(event: JsonElement, seq: Long = 0L) {
        val objectMap = event.asObjectOrNull() ?: return
        val type = objectMap.string("type")

        // Catalog-scoped events: membership schedules bounded passes; thread
        // state/exit update the row in place so no full catalog refetch runs.
        when (type) {
            "remote-threads-changed" -> {
                if (catalog != null) {
                    if (objectMap["deleted"]?.booleanOrNull() == true) {
                        val ids = objectMap.array("threadIds")?.mapNotNull { it.stringOrNull() }.orEmpty()
                        catalog.removeConfirmedThreads(ids.toSet(), seq)
                    }
                    catalog.onMembershipChanged(threads = true)
                } else scheduleShellRefresh()
                return
            }
            "remote-projects-changed" -> {
                if (catalog != null) catalog.onMembershipChanged(projects = true)
                else scheduleShellRefresh()
                return
            }
            "thread-state", "thread-exited" -> {
                if (catalog != null) {
                    catalog.applyThreadEvent(objectMap, seq)
                    // Only the open thread has a metadata surface to refresh.
                    val openId = state().openThreadId
                    val target = objectMap.string("threadId")
                    if (type == "thread-state" &&
                        (openId == null || target == null || target == openId)
                    ) {
                        scheduleOpenThreadMetadataRefresh()
                    }
                } else {
                    scheduleShellRefresh()
                }
                return
            }
        }

        val batches = RuntimeEventReducer.collectRuntimeEvents(event)
        if (batches.isNotEmpty()) {
            updateState { s ->
                val openId = s.openThreadId
                var items = s.threadItems.toMutableList()
                var loadState = s.threadLoadState
                var domain = s.threadDomain
                for (batch in batches) {
                    if (openId == null || batch.threadId != openId) continue
                    domain = RuntimeEventReducer.applyBatch(
                        events = batch.events,
                        threadId = batch.threadId,
                        items = items,
                        domain = domain,
                    )
                    if (loadState == AppSession.LoadState.Empty ||
                        loadState == AppSession.LoadState.Loading
                    ) {
                        loadState = if (items.isEmpty()) {
                            AppSession.LoadState.Empty
                        } else {
                            AppSession.LoadState.Loaded
                        }
                    }
                }
                s.copy(
                    threadItems = items,
                    threadLoadState = loadState,
                    threadDomain = domain,
                )
            }
            if (RuntimeEventReducer.shouldRefreshOpenThreadMetadata(event)) {
                scheduleOpenThreadMetadataRefresh()
            }
            return
        }

        val openId = state().openThreadId
        if (openId == null) return
        val threadId = objectMap.string("threadId")
            ?: objectMap.obj("thread")?.string("id")
        if (threadId != null && threadId != openId) return

        val itemObject = objectMap.obj("item")
            ?: objectMap.obj("runtimeItem")
        if (itemObject != null) {
            decodeRuntimeItem(itemObject)?.let { upsertThreadItem(it) }
        }

        val itemId = objectMap.string("itemId")
        val stream = objectMap.string("stream")
        val delta = objectMap.string("delta") ?: objectMap.string("text")
        if (itemId != null && stream != null && delta != null) {
            val replace = objectMap["replace"]?.let {
                if (it is JsonPrimitive && it.isString) return
                it.booleanOrNull() ?: return
            } ?: false
            updateState { s ->
                val items = s.threadItems.toMutableList()
                RuntimeEventReducer.apply(
                    RuntimeEventReducer.contentDeltaEvent(
                        threadId = openId,
                        itemId = itemId,
                        stream = stream,
                        delta = delta,
                        replace = replace,
                        raw = objectMap,
                    ),
                    items,
                )
                s.copy(
                    threadItems = items,
                    threadLoadState = if (s.threadLoadState == AppSession.LoadState.Empty) {
                        AppSession.LoadState.Loaded
                    } else {
                        s.threadLoadState
                    },
                )
            }
        }

        if (type == "thread-state" ||
            type?.startsWith("turn.") == true ||
            type?.startsWith("session.") == true ||
            type == "error" ||
            type == "warning" ||
            type?.startsWith("request.") == true
        ) {
            scheduleOpenThreadMetadataRefresh()
        }
    }

    fun scheduleShellRefresh() {
        if (!isForeground()) return
        val job = scope.launch {
            delay(250)
            if (isForeground()) refreshSnapshot()
        }
        jobs.replace(SessionLifecycleJobs.SHELL_REFRESH, job)
    }

    fun scheduleOpenThreadMetadataRefresh() {
        if (!isForeground()) return
        val job = scope.launch {
            delay(250)
            if (isForeground()) refreshOpenThreadMetadata()
        }
        jobs.replace(SessionLifecycleJobs.THREAD_META, job)
    }

    suspend fun refreshOpenThreadMetadataImpl() {
        val client = api() ?: return
        val openId = state().openThreadId ?: return
        if (!com.poracode.app.protocol.RemoteAccessScopes.canRead(
                state().profile?.scopes.orEmpty(),
            )
        ) {
            return
        }
        try {
            val history = com.poracode.app.session.history.loadThreadHistoryTail(
                api = client,
                threadId = openId,
                targetTimelineEntryCount = 1,
                bounded = state().catalog.negotiated && !state().catalog.legacy,
                ioDispatcher = ioDispatcher,
            )
            if (!isForeground() || state().openThreadId != openId) return
            updateState { s ->
                s.copy(
                    threadSnapshot = com.poracode.app.session.history.mergeRefreshedHistory(
                        s.threadSnapshot,
                        history,
                    ),
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: com.poracode.app.model.RemoteClientException) {
            if (e.isUnauthorized) handleUnauthorized(e.message)
        } catch (_: Exception) {
            // Ignore transient failures.
        }
    }

    private fun eventTargetsThread(event: JsonElement, openId: String): Boolean {
        val objectMap = event.asObjectOrNull() ?: return false
        val threadId = objectMap.string("threadId")
            ?: objectMap.obj("thread")?.string("id")
        return threadId == openId
    }

    private fun legacyFlatAffectsOpenThread(event: JsonElement): Boolean {
        val objectMap = event.asObjectOrNull() ?: return false
        return objectMap.obj("item") != null ||
            objectMap.obj("runtimeItem") != null ||
            (objectMap.string("itemId") != null && objectMap.string("stream") != null)
    }

    private fun decodeRuntimeItem(obj: JsonObject): PersistedRuntimeItem? =
        runCatching {
            RemoteJson.decodeFromJsonElement(PersistedRuntimeItem.serializer(), obj)
        }.getOrNull()

    private fun upsertThreadItem(item: PersistedRuntimeItem) {
        updateState { s ->
            val items = s.threadItems.toMutableList()
            val index = items.indexOfFirst { it.id == item.id }
            if (index >= 0) {
                val existing = items[index]
                val mergedStreams = existing.streams.toMutableMap()
                for ((k, v) in item.streams) {
                    val prev = mergedStreams[k]
                    mergedStreams[k] = if (prev == null || v.length >= prev.length) v else prev
                }
                val nextState = when {
                    item.state == "completed" || existing.state == "completed" -> "completed"
                    else -> item.state
                }
                items[index] = existing.copy(
                    streams = mergedStreams,
                    state = nextState,
                    payload = RuntimeEventReducer.mergePayload(existing.payload, item.payload),
                    type = if (existing.type == "unknown" || existing.type.isEmpty()) {
                        item.type
                    } else {
                        existing.type
                    },
                )
            } else {
                items.add(item)
            }
            s.copy(
                threadItems = items,
                threadLoadState = if (s.threadLoadState == AppSession.LoadState.Empty) {
                    AppSession.LoadState.Loaded
                } else {
                    s.threadLoadState
                },
            )
        }
    }

    private fun seedFromLatestSnapshotIfNeeded() {
        val snap = state().snapshot ?: return
        if (lastSeededSnapshotSeq == snap.snapshotSeq) return
        replayController.seedFromShell(snap, authoritative = false)
        lastSeededSnapshotSeq = snap.snapshotSeq
        recomputeGitInterests()
    }

    /**
     * Recompute the merged Git-interest set (passive targets plus any heavy-review
     * variant a visible surface owns) and push it to the single authenticated
     * socket. Called on snapshot seed and whenever the heavy-review target or the
     * selected host/thread changes. Dedup/flush-on-ready is handled by the socket;
     * there is no second socket and no retry loop here.
     */
    internal fun recomputeGitInterests() {
        val snap = state().snapshot
        val interests = GitInterestComposer.compose(
            threads = snap?.threads.orEmpty(),
            selectedThreadId = state().openThreadId,
            connectionId = state().hostCatalog.selectedConnectionId,
            heavyReview = heavyReviewTarget(),
        )
        applyGitInterests(interests)
    }

    /** Exact-host binding; a host change clears the whole cache (no leakage). */
    fun bindReplayHost(hostId: String) {
        val cleared = replayController.bindHost(hostId)
        if (cleared) {
            lastSeededSnapshotSeq = null
            updateState { it.copy(hostReplay = HostReplayCacheUi.EMPTY) }
        }
    }

    /** Clear all host caches (unpair / host switch to a brand-new identity). */
    fun clearReplayCache() {
        replayController.clear()
        lastSeededSnapshotSeq = null
        updateState { it.copy(hostReplay = HostReplayCacheUi.EMPTY) }
    }

    /** Authoritative resync transaction: force-replace Git cache from the shell. */
    fun seedReplayAuthoritative(shell: com.poracode.app.model.RemoteShellSnapshot) {
        replayController.seedFromShell(shell, authoritative = true)
        lastSeededSnapshotSeq = shell.snapshotSeq
    }

    /** Union a bounded thread page's Git summaries into the replay cache (iOS `mergeGitSummaries` parity). */
    fun mergeGitPageSummaries(summaries: Map<String, RemoteGitSummary>) {
        if (summaries.isEmpty()) return
        replayController.mergeGitSummaries(summaries)
        mirrorReplayCacheIntoState()
    }

    /**
     * Open the agent-statuses base install-buffer boundary before the HTTP
     * fetch. Returns the attempt token the matching seed must present.
     */
    fun beginAgentStatusesBase(): Long = replayController.beginAgentStatusesBase()

    /** Install the authoritative GET agent-statuses base, then drain buffered live transitions. */
    fun seedAgentStatusesBase(
        native: List<com.poracode.app.model.AgentStatusEntry>,
        wsl: List<com.poracode.app.model.AgentStatusEntry>,
        generation: Long,
    ): com.poracode.app.session.replay.HostStateCache.AgentBaseInstall {
        val install = replayController.seedAgentStatusesBase(native, wsl, generation)
        mirrorReplayCacheIntoState()
        return install
    }

    /**
     * Mirror replay-cache effects into visible [AppSession.UiState]: thread-list
     * and rich-chat Git summaries, agent-status projection, and coalesced Git
     * refresh. Transcript clears / fresh terminal baselines are delivered through
     * [onReplaySideEffects] so terminal/rich-chat controllers own their buffers.
     */
    private val gitSummaryIndexCache = GitSummaryIndexCache()

    private fun mirrorReplayCacheIntoState(resetThreadIds: Set<String> = emptySet()) {
        val replay = replayController.state
        updateState { s ->
            val cache = HostReplayCacheUi(
                gitSummariesByThread = replay.gitSummaries,
                agentMergedStatuses = replay.mergedByUpdate,
                agentWindowsStatuses = replay.windowsList,
                agentWindowsLoaded = replay.windowsLoaded,
                agentWslStatuses = replay.wslList,
                agentWslLoaded = replay.wslLoaded,
                gitStateRevision = replay.gitState.revision,
                gitSummaryByTarget = gitSummaryIndexCache.indexFor(replay.gitState),
            )
            var next = s.copy(hostReplay = cache)
            val openId = s.openThreadId
            if (resetThreadIds.contains(openId)) {
                next = next.copy(
                    threadItems = emptyList(),
                    threadLoadState = AppSession.LoadState.Loading,
                    threadDomain = ThreadRuntimeDomainState(),
                )
            }
            next
        }
    }
}
