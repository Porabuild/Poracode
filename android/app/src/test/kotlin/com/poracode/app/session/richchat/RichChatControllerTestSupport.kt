package com.poracode.app.session.richchat

import com.poracode.app.chat.RichCheckpoint
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.chat.RichThreadKey
import com.poracode.app.chat.RichThreadState
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.ThreadConfig
import com.poracode.app.transport.richchat.AttachmentUploadBody
import com.poracode.app.transport.richchat.BinaryRequestPlan
import com.poracode.app.transport.richchat.RequestResolution
import com.poracode.app.transport.richchat.RichChatAuthKind
import com.poracode.app.transport.richchat.RichChatBodyKind
import com.poracode.app.transport.richchat.RuntimeImagePathSegment
import com.poracode.app.transport.richchat.TerminalStartInput
import com.poracode.app.transport.richchat.ThreadGoalUpdate
import com.poracode.app.transport.richchat.ThreadSteerInput
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

internal val richConnectionA = ClientConnectionId("30000000-0000-4000-8000-000000000003")
internal val richConnectionB = ClientConnectionId("40000000-0000-4000-8000-000000000004")

internal fun richLease(
    connectionId: ClientConnectionId = richConnectionA,
    generation: Long = 1L,
    scopes: Set<String> = setOf(
        "session:read",
        "session:operate",
        "requests:resolve",
        "terminal:read",
        "terminal:operate",
    ),
    online: Boolean = true,
    ready: Boolean = true,
    noticesSupported: Boolean = false,
) = RichChatHostLease(connectionId, generation, scopes, online, ready, noticesSupported = noticesSupported)

internal fun richSnapshot(
    lease: RichChatHostLease = richLease(),
    threadId: String = "thread-a",
    items: List<RichRuntimeItem> = emptyList(),
    seq: Int = 1,
) = RichChatHistorySnapshot(
    key = RichThreadKey(lease.connectionId, threadId),
    snapshotSeq = seq,
    state = RichThreadState.hydrate(RichThreadKey(lease.connectionId, threadId), items),
    olderCursor = null,
    config = ThreadConfig(model = "gpt-5"),
    terminalScrollback = null,
    updatedAt = "2026-08-12T00:00:00.000Z",
)

internal class FakeRichChatSessionGateway : RichChatSessionGateway {
    val calls = mutableListOf<String>()
    val watchRequests = mutableListOf<RichTerminalWatchRequest>()
    var historyHandler: suspend (RichChatHostLease, String) -> RichChatHistorySnapshot =
        { lease, threadId -> richSnapshot(lease, threadId) }
    var olderHandler: suspend (RichChatHostLease, String, Int) -> RichChatHistoryPage =
        { _, _, _ -> RichChatHistoryPage(emptyList(), null) }
    var olderTurnsHandler: suspend (RichChatHostLease, String, String) -> RichChatTurnsPage =
        { _, _, _ -> RichChatTurnsPage(emptyList(), null) }
    var unitHandler: suspend (String) -> Unit = {}
    var checkpointHandler: suspend (String) -> RichCheckpoint = {
        RichCheckpoint("thread-a", "item-a", "refs/a", "abc", "2026-08-12T00:00:00Z")
    }
    var checkpointCollection = RichCheckpointCollection(emptyList(), emptyList())
    var uploadHandler: suspend (String, AttachmentUploadBody) -> String = { _, _ -> "/tmp/file" }
    var downloadHandler: suspend (
        RichChatHostLease,
        com.poracode.app.chat.RichChatFileAccess,
        com.poracode.app.model.ProjectLocation,
        java.io.File,
    ) -> com.poracode.app.transport.richchat.RichChatDownloadedFile =
        { _, _, _, _ -> error("downloadRichFile not stubbed") }

    override suspend fun downloadRichFile(
        lease: RichChatHostLease,
        request: com.poracode.app.chat.RichChatFileAccess,
        projectLocation: com.poracode.app.model.ProjectLocation,
        suggestedName: String,
        destinationDirectory: java.io.File,
    ): com.poracode.app.transport.richchat.RichChatDownloadedFile {
        calls += "download-file"
        return downloadHandler(lease, request, projectLocation, destinationDirectory)
    }

    val delegatedSubscriptions = mutableListOf<Pair<String, String>>()
    val delegatedUnsubscriptions = mutableListOf<Pair<String, String>>()
    var delegatedSubscribeHandler: suspend (parentItemId: String, viewerId: String) -> RichChatDelegatedWatchResult =
        { _, _ -> RichChatDelegatedWatchResult(emptyList(), 90_000L) }

    override suspend fun subscribeDelegatedAgent(
        lease: RichChatHostLease,
        threadId: String,
        parentItemId: String,
        viewerId: String,
    ): RichChatDelegatedWatchResult {
        calls += "delegated-subscribe"
        delegatedSubscriptions += parentItemId to viewerId
        return delegatedSubscribeHandler(parentItemId, viewerId)
    }

    override suspend fun unsubscribeDelegatedAgent(
        lease: RichChatHostLease,
        threadId: String,
        parentItemId: String,
        viewerId: String,
    ) {
        calls += "delegated-unsubscribe"
        delegatedUnsubscriptions += parentItemId to viewerId
    }

    override suspend fun history(
        lease: RichChatHostLease,
        threadId: String,
        targetTimelineEntryCount: Int,
    ): RichChatHistorySnapshot {
        calls += "history"
        return historyHandler(lease, threadId)
    }

    override suspend fun olderItems(
        lease: RichChatHostLease,
        threadId: String,
        beforePosition: Int,
        limit: Int,
        targetTimelineEntryCount: Int,
    ): RichChatHistoryPage {
        calls += "older"
        return olderHandler(lease, threadId, beforePosition)
    }

    override suspend fun olderTurns(
        lease: RichChatHostLease,
        threadId: String,
        cursor: String,
        limit: Int,
    ): RichChatTurnsPage {
        calls += "older-turns"
        return olderTurnsHandler(lease, threadId, cursor)
    }

    var runtimeGapHandler: suspend (RichChatHostLease, String) -> com.poracode.app.model.RemoteRuntimeGapRead =
        { _, _ -> com.poracode.app.model.RemoteRuntimeGapRead() }
    var acknowledgeGapHandler: suspend (String, String, String) -> com.poracode.app.model.RemoteRuntimeGapAck =
        { _, _, _ -> error("unexpected gap acknowledgement") }

    override suspend fun runtimeGap(
        lease: RichChatHostLease,
        threadId: String,
    ): com.poracode.app.model.RemoteRuntimeGapRead {
        calls += "runtime-gap"
        return runtimeGapHandler(lease, threadId)
    }

    override suspend fun acknowledgeRuntimeGap(
        lease: RichChatHostLease,
        threadId: String,
        episodeToken: String,
        commandId: String,
    ): com.poracode.app.model.RemoteRuntimeGapAck {
        calls += "runtime-gap-ack"
        return acknowledgeGapHandler(threadId, episodeToken, commandId)
    }

    val sentPrompts = mutableListOf<Pair<String, JsonArray?>>()

    override suspend fun send(
        lease: RichChatHostLease,
        threadId: String,
        prompt: String,
        config: ThreadConfig,
        segments: JsonArray?,
        userMessageItemId: String?,
    ) {
        sentPrompts += prompt to segments
        call("send")
    }

    override suspend fun interrupt(lease: RichChatHostLease, threadId: String) = call("interrupt")
    override suspend fun truncate(lease: RichChatHostLease, threadId: String, itemId: String) =
        call("truncate")

    override suspend fun updateGoal(
        lease: RichChatHostLease,
        threadId: String,
        update: ThreadGoalUpdate,
    ) = call("goal")

    override suspend fun setSteer(
        lease: RichChatHostLease,
        threadId: String,
        input: ThreadSteerInput,
    ) = call("steer-set")

    override suspend fun clearSteer(lease: RichChatHostLease, threadId: String) = call("steer-clear")

    override suspend fun queueFollowUp(
        lease: RichChatHostLease,
        threadId: String,
        prompt: String,
        config: JsonObject,
        segments: JsonArray?,
    ) = call("queue-set")

    override suspend fun removeQueuedFollowUp(lease: RichChatHostLease, threadId: String, id: String) =
        call("queue-remove")

    override suspend fun reorderQueuedFollowUp(
        lease: RichChatHostLease,
        threadId: String,
        id: String,
        beforeId: String?,
    ) = call("queue-reorder")

    override suspend fun editQueuedFollowUp(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ) = call("queue-edit")

    override suspend fun steerQueuedFollowUp(lease: RichChatHostLease, threadId: String, id: String) =
        call("queue-steer")

    override suspend fun pauseFollowUps(lease: RichChatHostLease, threadId: String, id: String) =
        call("queue-pause")

    override suspend fun resumeFollowUps(lease: RichChatHostLease, threadId: String) =
        call("queue-resume")

    override suspend fun threadCommand(
        lease: RichChatHostLease,
        threadId: String,
        command: JsonObject,
    ) = call("command")

    override suspend fun closeThread(lease: RichChatHostLease, threadId: String) = call("thread-close")

    override suspend fun resolveRequest(
        lease: RichChatHostLease,
        threadId: String,
        resolution: RequestResolution,
    ) = call("resolve")

    override suspend fun rollback(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ) = call("rollback")

    override suspend fun checkpointRevert(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ) = call("checkpoint-revert")

    override suspend fun createCheckpoint(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ): RichCheckpoint {
        calls += "checkpoint-create"
        return checkpointHandler("checkpoint-create")
    }

    override suspend fun finalizeCheckpoint(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ): RichCheckpoint {
        calls += "checkpoint-finalize"
        return checkpointHandler("checkpoint-finalize")
    }

    override suspend fun listCheckpoints(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ): RichCheckpointCollection {
        calls += "checkpoint-list"
        return checkpointCollection
    }

    override suspend fun restoreCheckpoint(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ) = call("checkpoint-restore")

    override suspend fun stageInput(
        lease: RichChatHostLease,
        threadId: String,
        payload: JsonObject,
    ) = call("stage")

    var sessionActionIds: List<String> = emptyList()
    var sessionActionListError: Throwable? = null
    var sessionActionInvokeHandler: suspend (String, JsonObject) -> JsonObject = { _, _ ->
        kotlinx.serialization.json.buildJsonObject { }
    }

    override suspend fun listSessionActions(
        lease: RichChatHostLease,
        threadId: String,
    ): List<String> {
        calls += "session-actions-list"
        sessionActionListError?.let { throw it }
        return sessionActionIds
    }

    override suspend fun invokeSessionAction(
        lease: RichChatHostLease,
        threadId: String,
        actionId: String,
        payload: JsonObject,
    ): JsonObject {
        calls += "session-action-invoke:$actionId"
        return sessionActionInvokeHandler(actionId, payload)
    }

    override suspend fun readBackgroundTaskOutput(
        lease: RichChatHostLease,
        threadId: String,
        actionId: String,
        payload: JsonObject,
    ): JsonObject {
        calls += "session-action-read:$actionId"
        return sessionActionInvokeHandler(actionId, payload)
    }

    override suspend fun uploadAttachment(
        lease: RichChatHostLease,
        threadId: String,
        name: String,
        contentType: String,
        body: AttachmentUploadBody,
    ): String {
        calls += "upload"
        return uploadHandler(name, body)
    }

    override suspend fun localImagePlan(lease: RichChatHostLease, path: String): BinaryRequestPlan {
        calls += "local-image"
        return imagePlan("/api/files/image")
    }

    override suspend fun runtimeImagePlan(
        lease: RichChatHostLease,
        threadId: String,
        itemId: String,
        path: List<RuntimeImagePathSegment>,
    ): BinaryRequestPlan {
        calls += "runtime-image"
        return imagePlan("/api/threads/$threadId/items/$itemId/image")
    }

    override suspend fun startTerminal(lease: RichChatHostLease, input: TerminalStartInput) =
        call("terminal-start")

    override suspend fun watchTerminal(
        lease: RichChatHostLease,
        request: RichTerminalWatchRequest,
    ) {
        calls += "terminal-watch"
        watchRequests += request
    }

    override suspend fun unwatchTerminal(lease: RichChatHostLease, terminalId: String) =
        call("terminal-unwatch")

    override suspend fun writeTerminal(
        lease: RichChatHostLease,
        threadId: String,
        data: String,
    ) = call("terminal-write")

    override suspend fun resizeTerminal(
        lease: RichChatHostLease,
        threadId: String,
        columns: Int,
        rows: Int,
    ) = call("terminal-resize")

    override suspend fun closeTerminal(lease: RichChatHostLease, threadId: String) =
        call("terminal-close")

    private suspend fun call(name: String) {
        calls += name
        unitHandler(name)
    }

    private fun imagePlan(path: String) = BinaryRequestPlan(
        method = "GET",
        path = path,
        query = emptyList(),
        authKind = RichChatAuthKind.BEARER_OR_QUERY,
        bodyKind = RichChatBodyKind.EMPTY,
    )
}

internal fun fixture(name: String): String = checkNotNull(
    RichChatControllerTestSupport::class.java.classLoader?.getResource("fixtures/$name"),
) { "missing fixture $name" }.readText()

private object RichChatControllerTestSupport
