package com.poracode.app.session.richchat

import com.poracode.remote.v3.generated.TerminalCursorAction
import com.poracode.remote.v3.generated.TerminalCursorFrame
import com.poracode.remote.v3.generated.TerminalCursorReconciler
import com.poracode.remote.v3.generated.TerminalCursorState
import com.poracode.app.model.terminal.TerminalConnectionPhase
import com.poracode.app.model.terminal.TerminalConnectionStatus
import com.poracode.app.model.terminal.TerminalProcessState
import com.poracode.app.model.terminal.TerminalServerFrame
import com.poracode.app.protocol.terminal.TerminalRemoteV3Codec
import com.poracode.app.transport.richchat.TerminalStartInput
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Terminal state machine with explicit terminal generation, watch id, and cursor ownership. */
class RichTerminalController(
    private val session: StateFlow<RichChatHostLease?>,
    private val gateway: RichChatSessionGateway,
    private val lifecycle: ForegroundOperationRegistry,
    private val watchIdFactory: () -> String = { UUID.randomUUID().toString() },
) {
    private val mutableState = MutableStateFlow(RichTerminalState())
    val state: StateFlow<RichTerminalState> = mutableState.asStateFlow()
    private val writeMutex = Mutex()
    private val resizeMutex = Mutex()
    private var generation = 0L
    private val epochs = RichTerminalOperationEpochs()
    private val detachedCleanup = RichTerminalDetachedCleanup(session, gateway, lifecycle)

    private val queryReplyBridge = RichTerminalQueryReplies()
    val queryReplies: SharedFlow<String> get() = queryReplyBridge.replies

    suspend fun start(input: TerminalStartInput): RichChatOperationResult<RichTerminalLease> {
        val host = prepareHost(RichChatCapability.TerminalOperate) ?: return currentRejection()
        val token = begin(input.shellId, host, OP_START)
        return run(token, RichChatCapability.TerminalOperate, true) {
            gateway.startTerminal(host, input)
            if (!canPublish(token)) return@run RichChatOperationResult.Stale
            val lease = RichTerminalLease(host, input.shellId, token.generation)
            mutableState.value = RichTerminalState(lease = lease)
            queryReplyBridge.reset()
            RichChatOperationResult.Success(lease)
        }
    }

    suspend fun watch(
        terminalId: String = mutableState.value.lease?.terminalId.orEmpty(),
        watchId: String = watchIdFactory(),
    ): RichChatOperationResult<RichTerminalLease> {
        if (terminalId.isEmpty() || watchId.isEmpty()) {
            return rejected(RichChatOperationFailure.InvalidRequest)
        }
        val host = prepareHost(RichChatCapability.TerminalRead) ?: run {
            mutableState.value.failure?.let { failure ->
                mutableState.update {
                    it.copy(connection = RichTerminalWatchPolicy.gateStatus(failure))
                }
            }
            return currentRejection()
        }
        val token = begin(terminalId, host, OP_WATCH)
        val lease = RichTerminalLease(host, terminalId, token.generation)
        // Request cursor-sync v2 with the retained position as resume (only
        // with a durable generation); the transport negotiates down to v1 on
        // hosts that do not advertise v2. The new watch's cursor is seeded
        // from the same retained position so a served resume suffix (or the
        // up-to-date marker) APPENDS — a bare watching cursor here would make
        // the suffix REPLACE the retained transcript.
        val retained = mutableState.value.cursor
        val resume = RichTerminalWatchPolicy.resumeFromRetained(retained)
        mutableState.value = RichTerminalState(
            lease = lease,
            cursor = RichTerminalWatchPolicy.seedFromRetained(retained, watchId),
            activeOperations = setOf(OP_WATCH),
            streamBoundaryRevision = mutableState.value.streamBoundaryRevision,
            lastStreamBoundaryGeneration = mutableState.value.lastStreamBoundaryGeneration,
        )
        return run(token, RichChatCapability.TerminalRead, false) {
            gateway.watchTerminal(
                host,
                RichTerminalWatchRequest(
                    terminalId = terminalId,
                    watchId = watchId,
                    cursorSyncVersion = TerminalRemoteV3Codec.CURSOR_SYNC_V2_VERSION,
                    resume = resume,
                ),
            )
            if (!canPublish(token)) return@run RichChatOperationResult.Stale
            mutableState.update {
                it.copy(watching = true, activeOperations = it.activeOperations - OP_WATCH)
            }
            RichChatOperationResult.Success(lease)
        }
    }

    suspend fun rewatch(watchId: String = watchIdFactory()): RichChatOperationResult<RichTerminalLease> {
        val terminalId = mutableState.value.lease?.terminalId
            ?: return rejected(RichChatOperationFailure.NoThread)
        return watch(terminalId, watchId)
    }

    suspend fun unwatch(): RichChatOperationResult<Unit> =
        mutableState.value.lease?.let { unwatch(it) } ?: RichChatOperationResult.Success(Unit)

    suspend fun unwatch(expected: RichTerminalLease): RichChatOperationResult<Unit> {
        val current = mutableState.value.lease ?: return RichChatOperationResult.Stale
        if (current != expected) return RichChatOperationResult.Stale
        val host = prepareHost(RichChatCapability.TerminalRead) ?: return currentRejection()
        if (expected.host.key != host.key) return RichChatOperationResult.Stale
        val token = capture(expected, OP_UNWATCH)
        return run(token, RichChatCapability.TerminalRead, false) {
            gateway.unwatchTerminal(host, expected.terminalId)
            if (!canPublish(token)) return@run RichChatOperationResult.Stale
            mutableState.update {
                if (it.lease != expected) it else it.copy(
                    cursor = null,
                    watching = false,
                    activeOperations = emptySet(),
                )
            }
            RichChatOperationResult.Success(Unit)
        }
    }

    suspend fun unwatchDetached(expected: RichTerminalLease): RichChatOperationResult<Unit> =
        detachedCleanup.unwatch(expected)

    /** Recheck authority inside the atomic update, including after a CAS retry. */
    private fun updateWatch(
        lease: RichTerminalLease,
        watchId: String,
        transform: (RichTerminalState) -> RichTerminalState?,
    ): Boolean {
        var applied = false
        mutableState.update { current ->
            val next = if (lifecycle.isForeground && session.isCurrent(lease.host) &&
                current.connection.phase != TerminalConnectionPhase.Suspended &&
                current.lease == lease && current.cursor?.watchId == watchId
            ) transform(current) else null
            applied = next != null
            next ?: current
        }
        return applied
    }

    fun applyFrame(source: RichTerminalLease, frame: TerminalCursorFrame): Boolean {
        if (frame.terminalId != source.terminalId) return false
        return updateWatch(source, frame.watchId) { current ->
            val cursor = current.cursor ?: return@updateWatch null
            val result = TerminalCursorReconciler.reconcile(cursor, frame)
            if (result.action == TerminalCursorAction.IGNORE) null else current.copy(
                cursor = result.state,
                needsAuthoritativeRefresh = result.action == TerminalCursorAction.RESYNC,
            )
        }
    }

    fun applyTransportFrame(sourceHost: RichChatHostKey, frame: TerminalServerFrame): Boolean {
        val lease = mutableState.value.lease ?: return false
        if (lease.host.key != sourceHost) return false
        return when (frame) {
            is TerminalServerFrame.Cursor -> {
                queryReplyBridge.offer(frame.frame)
                val applied = applyFrame(lease, frame.frame)
                // A BASELINE carries authoritative process/dimension state
                // even when the reconciler ignores its payload — the v2
                // up-to-date resume marker has an empty range but still
                // reports the live process state.
                if (frame.frame.kind == com.poracode.remote.v3.generated.TerminalCursorFrameKind.BASELINE &&
                    frame.frame.terminalId == lease.terminalId
                ) {
                    updateWatch(lease, frame.frame.watchId) { current ->
                        current.copy(
                            processState = frame.processState,
                            dimensions = frame.dimensions,
                            watchError = null,
                        )
                    }
                }
                applied
            }
            is TerminalServerFrame.WatchError -> {
                if (frame.error.terminalId != lease.terminalId) return false
                updateWatch(lease, frame.error.watchId) { it.copy(watchError = frame.error) }
            }
            // Raw chunks never cross the transport boundary — the watch transport
            // assembles them into one synthesized BASELINE cursor frame.
            is TerminalServerFrame.BaselineChunk -> false
        }
    }

    fun connectionReset(
        sourceHost: RichChatHostKey,
        terminalId: String,
        watchId: String,
        status: TerminalConnectionStatus,
    ): Boolean {
        val lease = mutableState.value.lease ?: return false
        if (lease.host.key != sourceHost || lease.terminalId != terminalId) return false
        return updateWatch(lease, watchId) { current ->
            // Retain an established durable position across reconnects — the
            // v2 resume request presents it and the reconciler appends the
            // served suffix; buffered pre-reset frames are dropped as before.
            current.copy(
                cursor = RichTerminalWatchPolicy.retainedForReset(current.cursor, watchId),
                connection = status,
                needsAuthoritativeRefresh = false,
                processState = null,
                dimensions = null,
                watchError = null,
            )
        }
    }

    fun updateConnection(
        sourceHost: RichChatHostKey,
        terminalId: String,
        watchId: String,
        status: TerminalConnectionStatus,
    ): Boolean {
        val lease = mutableState.value.lease ?: return false
        if (lease.host.key != sourceHost || lease.terminalId != terminalId) return false
        return updateWatch(lease, watchId) { current ->
            current.copy(
                connection = status,
                watching = status.phase != TerminalConnectionPhase.Idle &&
                    status.phase != TerminalConnectionPhase.Failed &&
                    status.phase != TerminalConnectionPhase.Suspended,
            )
        }
    }

    suspend fun write(data: String): RichChatOperationResult<Unit> {
        val queued = mutableState.value
        return writeMutex.withLock {
            val current = mutableState.value
            if (current.lease != queued.lease ||
                current.cursor?.generation != queued.cursor?.generation ||
                current.needsAuthoritativeRefresh
            ) return@withLock RichChatOperationResult.Stale
            if (current.processState == TerminalProcessState.Exited) {
                return@withLock RichChatOperationResult.Failed(RichChatOperationFailure.NoThread)
            }
            if (data.isEmpty()) return@withLock RichChatOperationResult.Success(Unit)
            terminalMutation(OP_WRITE) { host, terminalId ->
                gateway.writeTerminal(host, terminalId, data)
            }
        }
    }

    suspend fun resize(columns: Int, rows: Int): RichChatOperationResult<Unit> =
        resizeMutex.withLock {
            if (columns <= 0 || rows <= 0) {
                return@withLock rejected(RichChatOperationFailure.InvalidRequest)
            }
            terminalMutation(OP_RESIZE) { host, terminalId ->
                gateway.resizeTerminal(host, terminalId, columns, rows)
            }
        }

    suspend fun close(): RichChatOperationResult<Unit> {
        val current = mutableState.value.lease
            ?: return rejected(RichChatOperationFailure.NoThread)
        val result = terminalMutation(OP_CLOSE) { host, id -> gateway.closeTerminal(host, id) }
        if (result is RichChatOperationResult.Success) {
            runCatching { gateway.unwatchTerminal(current.host, current.terminalId) }
            clearTerminal()
        }
        return result
    }

    fun enterBackground() {
        lifecycle.enterBackground()
        suspendForReconnect()
    }

    fun suspendForReconnect() {
        val current = mutableState.value
        if (current.connection.phase == TerminalConnectionPhase.Suspended &&
            !current.watching && current.activeOperations.isEmpty() &&
            (current.lease == null || current.needsAuthoritativeRefresh)
        ) return
        // A transport's Suspended notification can arrive first. It does not
        // replace invalidating controller operations and arming a fresh watch.
        bumpGenerationAndEpoch()
        mutableState.update {
            it.copy(
                lease = it.lease?.copy(generation = generation),
                watching = false,
                activeOperations = emptySet(),
                failure = null,
                needsAuthoritativeRefresh = it.lease != null,
                connection = TerminalConnectionStatus(TerminalConnectionPhase.Suspended),
            )
        }
    }

    fun clearTerminal() {
        bumpGenerationAndEpoch()
        mutableState.value = RichTerminalState()
    }

    @Synchronized
    fun applyHostStreamGeneration(terminalId: String, streamGeneration: String, fromCursor: Long): Boolean {
        val current = mutableState.value
        val lease = current.lease ?: return false
        if (lease.terminalId != terminalId || current.cursor?.generation == streamGeneration ||
            current.lastStreamBoundaryGeneration == streamGeneration ||
            fromCursor < (current.cursor?.toCursor ?: 0L)
        ) return false
        bumpGenerationAndEpoch()
        mutableState.value = current.copy(
            lease = lease.copy(generation = generation),
            watching = false,
            activeOperations = emptySet(),
            needsAuthoritativeRefresh = true,
            connection = TerminalConnectionStatus(TerminalConnectionPhase.Connecting),
            streamBoundaryRevision = current.streamBoundaryRevision + 1,
            lastStreamBoundaryGeneration = streamGeneration,
        )
        return true
    }

    @Synchronized
    fun clearTerminalIfCurrent(expected: RichTerminalLease): Boolean {
        if (mutableState.value.lease != expected) return false
        clearTerminal()
        return true
    }

    /**
     * Discard the current cursor/baseline/process state so a stale pre-reset buffer
     * can never be reused, while preserving the terminal lease and watch intent so
     * exactly one fresh watch/baseline is requested by the caller. Bumps the terminal
     * generation and operation epoch so in-flight frames/operations for the prior
     * baseline are rejected. No network side effect: the caller issues the rewatch.
     */
    fun discardCursorForFreshBaseline() {
        val current = mutableState.value
        val lease = current.lease ?: return
        bumpGenerationAndEpoch()
        mutableState.update { latest ->
            if (latest.lease != lease) {
                latest
            } else {
                latest.copy(
                    lease = latest.lease?.copy(generation = generation),
                    cursor = latest.cursor?.let { TerminalCursorState.watching(it.watchId) },
                    needsAuthoritativeRefresh = false,
                    processState = null,
                    exitCode = null,
                    dimensions = null,
                    watchError = null,
                )
            }
        }
    }

    /**
     * Applies an accepted `thread-exited` for the exact watched terminal (mirrors iOS
     * `applyHostThreadExit`): mark the PTY exited, preserve the exit code, retain the
     * lease/cursor/transcript/watch intent (no second socket, idempotent), and bump the
     * generation so in-flight frames/operations cannot revive the dead PTY.
     */
    fun applyHostThreadExit(lease: RichTerminalLease, exitCode: Int?): Boolean {
        val current = mutableState.value
        val currentLease = current.lease ?: return false
        if (currentLease != lease || current.processState == TerminalProcessState.Exited) return false
        bumpGenerationAndEpoch()
        mutableState.update { latest ->
            if (latest.lease != lease) {
                latest
            } else {
                latest.copy(
                    lease = latest.lease?.copy(generation = generation),
                    processState = TerminalProcessState.Exited,
                    exitCode = exitCode,
                    // The exit bumps every epoch, so no in-flight operation can release
                    // its own entry any more; none of them can still succeed.
                    activeOperations = emptySet(),
                )
            }
        }
        return true
    }

    private suspend fun terminalMutation(
        kind: String,
        operation: suspend (RichChatHostLease, String) -> Unit,
    ): RichChatOperationResult<Unit> {
        val current = mutableState.value.lease
            ?: return rejected(RichChatOperationFailure.NoThread)
        val host = prepareHost(RichChatCapability.TerminalOperate) ?: return currentRejection()
        if (current.host.key != host.key) return RichChatOperationResult.Stale
        val token = capture(current.copy(host = host), kind)
        return run(token, RichChatCapability.TerminalOperate, true) {
            operation(host, current.terminalId)
            if (!canPublish(token)) return@run RichChatOperationResult.Stale
            mutableState.update {
                it.copy(activeOperations = it.activeOperations - kind, failure = null)
            }
            RichChatOperationResult.Success(Unit)
        }
    }

    private fun begin(
        terminalId: String,
        host: RichChatHostLease,
        kind: String,
    ): TerminalOperationToken {
        generation += 1L
        // Own the slot before publishing busy, so a racing release sees it lost.
        val token = TerminalOperationToken(host.key, terminalId, generation, kind, epochs.next(kind))
        mutableState.update { it.copy(activeOperations = it.activeOperations + kind, failure = null) }
        return token
    }

    private fun capture(lease: RichTerminalLease, kind: String): TerminalOperationToken {
        val token = TerminalOperationToken(
            lease.host.key, lease.terminalId, lease.generation, kind, epochs.next(kind),
        )
        mutableState.update { it.copy(activeOperations = it.activeOperations + kind, failure = null) }
        return token
    }

    private suspend fun <T> run(
        token: TerminalOperationToken,
        capability: RichChatCapability,
        mutation: Boolean,
        operation: suspend () -> RichChatOperationResult<T>,
    ): RichChatOperationResult<T> = try {
        val result = lifecycle.run { lifecycleToken ->
            val inner = operation()
            if (lifecycle.isCurrent(lifecycleToken)) inner else RichChatOperationResult.Stale
        }
        // A start/watch that turns Stale never reaches the success cleanup, so it would
        // strand its kind in activeOperations and wedge the pane busy with no lease to
        // reconcile or dismiss. Release it on every abandoned path, ownership-guarded.
        if (result is RichChatOperationResult.Stale) releaseOperationIfOwned(token)
        result
    } catch (error: CancellationException) {
        releaseOperationIfOwned(token)
        throw error
    } catch (_: RichChatBackgroundException) {
        releaseOperationIfOwned(token)
        rejected(RichChatOperationFailure.Backgrounded)
    } catch (error: Exception) {
        if (!canPublish(token)) {
            releaseOperationIfOwned(token)
            RichChatOperationResult.Stale
        } else {
            val failure = error.asRichChatFailure(capability, mutation)
            mutableState.update {
                it.copy(
                    activeOperations = it.activeOperations - token.kind,
                    failure = failure,
                    needsAuthoritativeRefresh = it.needsAuthoritativeRefresh ||
                        (failure as? RichChatOperationFailure.Remote)?.requestMayHaveCommitted == true,
                )
            }
            RichChatOperationResult.Failed(failure)
        }
    }

    /** Releases [token]'s kind only while it still owns that kind's epoch slot. */
    private fun releaseOperationIfOwned(token: TerminalOperationToken) {
        // Ownership is checked inside the CAS loop: a newer begin takes the epoch
        // before publishing busy, so either this retry sees it lost or its add wins.
        mutableState.update {
            if (!epochs.holds(token.kind, token.epoch) || token.kind !in it.activeOperations) it
            else it.copy(activeOperations = it.activeOperations - token.kind)
        }
    }

    private fun prepareHost(capability: RichChatCapability): RichChatHostLease? {
        if (!lifecycle.isForeground) {
            rejected<Unit>(RichChatOperationFailure.Backgrounded)
            return null
        }
        val (host, failure) = session.currentLease(capability)
        if (failure != null || host == null) {
            rejected<Unit>(failure!!)
            return null
        }
        return host
    }

    private fun canPublish(token: TerminalOperationToken): Boolean {
        if (!lifecycle.isForeground) return false
        val currentHost = session.value ?: return false
        if (currentHost.key != token.host || !currentHost.online || !currentHost.ready) return false
        if (!epochs.holds(token.kind, token.epoch)) return false
        if (token.kind == OP_START) return generation == token.generation
        val current = mutableState.value.lease ?: return false
        return current.host.key == token.host && current.terminalId == token.terminalId &&
            current.generation == token.generation
    }

    private fun currentRejection() = RichChatOperationResult.Failed(
        mutableState.value.failure ?: RichChatOperationFailure.NoThread,
    )

    private fun <T> rejected(failure: RichChatOperationFailure): RichChatOperationResult<T> {
        mutableState.update { it.copy(failure = failure) }
        return RichChatOperationResult.Failed(failure)
    }

    @Synchronized
    private fun bumpGenerationAndEpoch() {
        generation += 1L
        epochs.bumpAll()
    }

    private companion object {
        const val OP_START = "terminal-start"
        const val OP_WATCH = "terminal-watch"
        const val OP_UNWATCH = "terminal-unwatch"
        const val OP_WRITE = "terminal-write"
        const val OP_RESIZE = "terminal-resize"
        const val OP_CLOSE = "terminal-close"
    }
}
