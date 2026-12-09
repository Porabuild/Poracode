package com.poracode.app.transport.richchat

import com.poracode.app.model.RemoteClientException
import com.poracode.app.protocol.GeneratedRemoteV3RichChatContract
import com.poracode.app.protocol.GeneratedRemoteV3RichChatContract.JsonRoute
import com.poracode.app.protocol.ProtocolConstants
import com.poracode.app.transport.RemoteApiClient
import java.net.URLEncoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Generated-contract-backed rich-chat HTTP transport.
 *
 * Mutations issue one request only. Cancellation and transport loss are surfaced as ambiguous
 * outcomes so callers must resync instead of retrying. Binary image bodies remain request plans;
 * attachment uploads use an injected bounded raw-body executor.
 */
class GeneratedRichChatRemoteTransport(
    private val http: RemoteApiClient,
    private val rawUpload: RawAttachmentUploadExecutor? = null,
) : RichChatRemoteTransport {
    override suspend fun truncateRuntime(threadId: String, itemId: String) {
        val route = prepare { GeneratedRemoteV3RichChatContract.runtimeTruncate(threadId, itemId) }
        mutate("runtimeTruncate", threadPath(route, "runtime/truncate"))
    }

    /**
     * Compound checkpoint revert (WS2): one idempotent POST for provider rollback,
     * file restore, and transcript truncation. The command-id header keys server-side
     * journaling, so a retry after a lost response replays the same operation.
     */
    override suspend fun checkpointRevert(threadId: String, payload: JsonObject): String {
        val operationKey = (payload["operationKey"] as? JsonPrimitive)
            ?.takeIf { it.isString }
            ?.takeIf { it.content.isNotEmpty() }
            ?.content
            ?: throw RichChatInvalidRequestException("Checkpoint revert requires an operation key.")
        val route = prepare { GeneratedRemoteV3RichChatContract.checkpointRevert(threadId, payload) }
        val metadata = wireMetadata("thread-checkpoint-revert", "json", "json")
        if (
            metadata.method != "POST" ||
            metadata.path != CHECKPOINT_REVERT_PATH ||
            metadata.auth != "bearer" ||
            metadata.successStatus != 200
        ) {
            throw RichChatInvalidRequestException("Rich-chat route metadata is incompatible.")
        }
        val raw = executeRichChatOperation("checkpointRevert", mutating = true) {
            http.requestText(
                metadata.path.replace(
                    "{threadId}",
                    encode(route.pathValues.getValue("threadId")),
                ),
                method = "POST",
                jsonBody = route.body,
                extraHeaders = mapOf(
                    ProtocolConstants.COMMAND_ID_HEADER to "checkpoint-revert:$operationKey",
                ),
            )
        }
        val canonical = try {
            GeneratedRemoteV3RichChatContract.validateMutationResponse("checkpointRevert", raw)
        } catch (_: RemoteClientException) {
            throw RichChatMutationOutcomeUnknownException("checkpointRevert")
        }
        return decodeRevertOutcome(canonical)
    }

    override suspend fun threadCommand(threadId: String, command: JsonObject) {
        val route = prepare { GeneratedRemoteV3RichChatContract.threadCommand(threadId, command) }
        val metadata = wireMetadata("thread-command", "json", "json")
        if (
            metadata.method != "POST" ||
            metadata.path != THREAD_COMMAND_PATH ||
            metadata.auth != "bearer" ||
            metadata.successStatus != 200
        ) {
            throw RichChatInvalidRequestException("Rich-chat route metadata is incompatible.")
        }
        val canonicalBody = Json.parseToJsonElement(route.body) as JsonObject
        val commandKind = (canonicalBody.getValue("kind") as JsonPrimitive).content
        val headers = if (commandKind == "start" || commandKind == "fork") {
            mapOf(
                ProtocolConstants.COMMAND_ID_HEADER to
                    "thread-$commandKind:${route.pathValues.getValue("threadId")}",
            )
        } else {
            emptyMap()
        }
        mutate(
            "threadCommand",
            PreparedMutation(
                path = metadata.path.replace(
                    "{threadId}",
                    encode(route.pathValues.getValue("threadId")),
                ),
                body = route.body,
                headers = headers,
            ),
        )
    }

    override suspend fun updateThreadGoal(threadId: String, update: ThreadGoalUpdate) {
        val route = prepare {
            GeneratedRemoteV3RichChatContract.threadGoal(threadId, update.toPayload())
        }
        mutate("threadGoal", threadPath(route, "goal"))
    }

    override suspend fun setSteer(threadId: String, input: ThreadSteerInput) {
        val route = prepare {
            GeneratedRemoteV3RichChatContract.steerSet(threadId, input.toPayload())
        }
        mutate("steerSet", threadPath(route, "steer/set"))
    }

    override suspend fun clearSteer(threadId: String) {
        val route = prepare { GeneratedRemoteV3RichChatContract.steerClear(threadId) }
        mutate("steerClear", threadPath(route, "steer/clear"))
    }

    override suspend fun resolveRequest(threadId: String, resolution: RequestResolution) {
        val route = prepare {
            GeneratedRemoteV3RichChatContract.requestResolve(threadId, resolution.toPayload())
        }
        mutate("requestResolve", threadPath(route, "requests/resolve"))
    }

    override suspend fun closeThread(threadId: String) {
        val route = prepare { GeneratedRemoteV3RichChatContract.threadClose(threadId) }
        mutate("threadClose", threadPath(route, "close"))
    }

    override suspend fun startTerminal(input: TerminalStartInput) {
        val route = prepare {
            GeneratedRemoteV3RichChatContract.terminalStart(input.toPayload())
        }
        mutate("terminalStart", PreparedMutation("/api/terminal/start", route.body))
    }

    override suspend fun writeTerminal(threadId: String, data: String) {
        val route = prepare { GeneratedRemoteV3RichChatContract.terminalWrite(threadId, data) }
        mutate("terminalWrite", threadPath(route, "terminal/write"))
    }

    override suspend fun resizeTerminal(threadId: String, columns: Int, rows: Int) {
        val route = prepare {
            GeneratedRemoteV3RichChatContract.terminalResize(threadId, columns, rows)
        }
        mutate("terminalResize", threadPath(route, "terminal/resize"))
    }

    override suspend fun closeTerminal(threadId: String) {
        val route = prepare { GeneratedRemoteV3RichChatContract.terminalClose(threadId) }
        mutate("terminalClose", threadPath(route, "terminal/close"))
    }

    override suspend fun rollbackThreadConversation(payload: JsonObject) {
        procedureUnit("rollbackThreadConversation", payload)
    }

    override suspend fun createFileCheckpoint(payload: JsonObject): JsonObject =
        procedureObject("createFileCheckpoint", payload)

    override suspend fun finalizeFileCheckpoint(payload: JsonObject): JsonObject =
        procedureObject("finalizeFileCheckpoint", payload)

    override suspend fun listFileCheckpoints(payload: JsonObject): JsonObject =
        procedureObject("listFileCheckpoints", payload)

    override suspend fun restoreFileCheckpoint(payload: JsonObject) {
        procedureUnit("restoreFileCheckpoint", payload)
    }

    override suspend fun subagentSubscribe(payload: JsonObject): JsonObject =
        procedureObject("subagentSubscribe", payload)

    override suspend fun subagentUnsubscribe(payload: JsonObject) {
        procedureUnit("subagentUnsubscribe", payload)
    }

    override suspend fun stageThreadInput(payload: JsonObject) {
        procedureUnit("stageThreadInput", payload)
    }

    override suspend fun queueFollowUp(threadId: String, payload: JsonObject) {
        procedureUnit("queueThreadFollowUp", payload)
    }

    override suspend fun removeQueuedFollowUp(threadId: String, id: String) {
        procedureUnit("removeQueuedThreadFollowUp", queueItemPayload(threadId, id))
    }

    override suspend fun reorderQueuedFollowUp(threadId: String, id: String, beforeId: String?) {
        procedureUnit(
            "reorderQueuedThreadFollowUp",
            buildJsonObject {
                put("threadId", threadId)
                put("id", id)
                put("beforeId", if (beforeId == null) JsonNull else JsonPrimitive(beforeId))
            },
        )
    }

    override suspend fun editQueuedFollowUp(threadId: String, payload: JsonObject) {
        procedureUnit("editQueuedThreadFollowUp", payload)
    }

    override suspend fun steerQueuedFollowUp(threadId: String, id: String) {
        procedureUnit("steerQueuedThreadFollowUp", queueItemPayload(threadId, id))
    }

    override suspend fun pauseFollowUps(threadId: String, id: String) {
        procedureUnit("pauseThreadFollowUps", queueItemPayload(threadId, id))
    }

    override suspend fun resumeFollowUps(threadId: String) {
        procedureUnit("resumeThreadFollowUps", queueThreadPayload(threadId))
    }

    override suspend fun getFollowUpQueue(threadId: String): JsonObject? {
        val result = procedure("getThreadFollowUpQueue", queueThreadPayload(threadId), mutating = false)
        return result as? JsonObject
    }

    override suspend fun listThreadSessionActions(payload: JsonObject): JsonObject =
        sessionActionProcedure("listThreadSessionActions", payload, mutating = false)

    override suspend fun controlMcpApp(payload: JsonObject): JsonObject {
        val body = prepare { GeneratedMcpAppContract.request(payload) }
        val raw = executeRichChatOperation("controlMcpApp", mutating = true) {
            http.requestText(PROCEDURE_PATH, method = "POST", jsonBody = body)
        }
        return GeneratedMcpAppContract.response(raw)
    }

    override suspend fun invokeThreadSessionAction(payload: JsonObject): JsonObject =
        sessionActionProcedure("invokeThreadSessionAction", payload, mutating = true)

    override suspend fun readBackgroundTaskOutput(payload: JsonObject): JsonObject =
        sessionActionProcedure("invokeThreadSessionAction", payload, mutating = false)

    override suspend fun uploadAttachment(
        threadId: String,
        name: String,
        contentType: String,
        body: AttachmentUploadBody,
    ): String {
        val executor = rawUpload ?: throw RichChatRawTransportUnavailableException()
        if (contentType.isBlank() || '\r' in contentType || '\n' in contentType) {
            throw RichChatInvalidRequestException("Attachment content type is invalid.")
        }
        val route = prepare { GeneratedRemoteV3RichChatContract.attachmentUpload(threadId, name) }
        val metadata = wireMetadata("attachment-upload", "raw-upload", "json")
        val plan = AttachmentUploadPlan(
            method = metadata.method,
            path = metadata.path,
            query = route.query,
            authKind = metadata.auth.toAuthKind(),
            bodyKind = RichChatBodyKind.RAW_UPLOAD,
            contentLength = body.contentLength,
            contentType = contentType,
            expectedStatus = metadata.successStatus,
        )
        val raw = executeRichChatOperation("attachmentUpload", mutating = true) {
            executor.execute(plan, body)
        }
        val response = try {
            GeneratedRemoteV3RichChatContract.attachmentUploadResponse(raw)
        } catch (_: RemoteClientException) {
            throw RichChatMutationOutcomeUnknownException("attachmentUpload")
        }
        return (response["path"] as JsonPrimitive).content
    }

    override suspend fun createChunkedAttachmentUpload(
        threadId: String,
        name: String,
        size: Long,
    ): ChunkedAttachmentUploadCreated {
        val body = prepare {
            GeneratedRemoteV3RichChatContract.chunkedAttachmentCreateBody(threadId, name, size)
        }
        val raw = executeRichChatOperation("createChunkedAttachmentUpload", mutating = true) {
            http.requestText(CHUNKED_ATTACHMENT_UPLOADS_PATH, method = "POST", jsonBody = body)
        }
        val created = try {
            GeneratedRemoteV3RichChatContract.chunkedAttachmentCreateResponse(raw)
        } catch (_: RemoteClientException) {
            throw RichChatMutationOutcomeUnknownException("createChunkedAttachmentUpload")
        }
        return ChunkedAttachmentUploadCreated(created.uploadId, created.chunkBytes)
    }

    override suspend fun uploadAttachmentChunk(
        uploadId: String,
        offset: Long,
        body: AttachmentUploadBody,
    ): ChunkedAttachmentChunkResult {
        val executor = rawUpload ?: throw RichChatRawTransportUnavailableException()
        val route = prepare {
            GeneratedRemoteV3RichChatContract.chunkedAttachmentChunk(uploadId, offset)
        }
        val plan = AttachmentUploadPlan(
            method = "POST",
            path = "$CHUNKED_ATTACHMENT_UPLOADS_PATH/${encode(route.pathValues.getValue("uploadId"))}/chunk",
            query = route.query,
            authKind = RichChatAuthKind.BEARER,
            bodyKind = RichChatBodyKind.RAW_UPLOAD,
            contentLength = body.contentLength,
            contentType = CHUNK_CONTENT_TYPE,
            expectedStatus = 200,
        )
        val raw = executeRichChatOperation("uploadAttachmentChunk", mutating = true) {
            executor.execute(plan, body)
        }
        val received = try {
            GeneratedRemoteV3RichChatContract.chunkedAttachmentChunkResponse(raw)
        } catch (_: RemoteClientException) {
            throw RichChatMutationOutcomeUnknownException("uploadAttachmentChunk")
        }
        return ChunkedAttachmentChunkResult(received.received, received.path)
    }

    override suspend fun cancelChunkedAttachmentUpload(uploadId: String) {
        val id = prepare {
            GeneratedRemoteV3RichChatContract.chunkedAttachmentChunk(uploadId, 0).pathValues.getValue("uploadId")
        }
        val raw = executeRichChatOperation("cancelChunkedAttachmentUpload", mutating = true) {
            http.requestText(
                "$CHUNKED_ATTACHMENT_UPLOADS_PATH/${encode(id)}/cancel",
                method = "POST",
                jsonBody = "{}",
            )
        }
        try {
            GeneratedRemoteV3RichChatContract.chunkedAttachmentCancelResponse(raw)
        } catch (_: RemoteClientException) {
            throw RichChatMutationOutcomeUnknownException("cancelChunkedAttachmentUpload")
        }
    }

    override fun localImageRequest(path: String, variant: String?): BinaryRequestPlan {
        val route = prepare { GeneratedRemoteV3RichChatContract.localImage(path, variant) }
        val metadata = wireMetadata("local-image", "empty", "binary")
        return BinaryRequestPlan(
            method = metadata.method,
            path = metadata.path,
            query = route.query,
            authKind = metadata.auth.toAuthKind(),
            bodyKind = RichChatBodyKind.EMPTY,
            expectedStatus = metadata.successStatus,
        )
    }

    override fun runtimeImageRequest(
        threadId: String,
        itemId: String,
        path: List<RuntimeImagePathSegment>,
        variant: String?,
    ): BinaryRequestPlan {
        val route = prepare {
            GeneratedRemoteV3RichChatContract.runtimeImage(
                threadId, itemId, path.map(RuntimeImagePathSegment::toJson), variant,
            )
        }
        val metadata = wireMetadata("runtime-image", "empty", "binary")
        return BinaryRequestPlan(
            method = metadata.method,
            path = metadata.path
                .replace("{threadId}", encode(route.pathValues.getValue("threadId")))
                .replace("{itemId}", encode(route.pathValues.getValue("itemId"))),
            query = route.query,
            authKind = metadata.auth.toAuthKind(),
            bodyKind = RichChatBodyKind.EMPTY,
            expectedStatus = metadata.successStatus,
        )
    }

    private suspend fun procedureUnit(name: String, payload: JsonObject) {
        val result = procedure(name, payload)
        if (result !== JsonNull) throw RichChatMutationOutcomeUnknownException(name)
    }

    private fun queueThreadPayload(threadId: String): JsonObject = buildJsonObject {
        put("threadId", threadId)
    }

    private fun queueItemPayload(threadId: String, id: String): JsonObject = buildJsonObject {
        put("threadId", threadId)
        put("id", id)
    }

    private fun decodeRevertOutcome(canonical: String): String {
        val response = try {
            Json.parseToJsonElement(canonical) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw RichChatMutationOutcomeUnknownException("checkpointRevert")
        val outcome = (response["outcome"] as? JsonPrimitive)
            ?.takeIf { it.isString }
            ?.content
            ?: throw RichChatMutationOutcomeUnknownException("checkpointRevert")
        return when (outcome) {
            "completed", "completed_local_only", "noop" -> outcome
            "ambiguous" -> throw RichChatMutationOutcomeUnknownException("checkpointRevert")
            else -> throw RichChatRevertFailedException()
        }
    }

    private suspend fun procedureObject(name: String, payload: JsonObject): JsonObject {
        val mutating = name != "listFileCheckpoints"
        val result = procedure(name, payload, mutating)
        return result as? JsonObject ?: throw invalidResult(name, mutating)
    }

    private suspend fun procedure(
        name: String,
        payload: JsonObject,
        mutating: Boolean = true,
    ): JsonElement {
        val body = prepare { GeneratedRemoteV3RichChatContract.procedureRequest(name, payload) }
        val raw = executeRichChatOperation(name, mutating) {
            http.requestText(PROCEDURE_PATH, "POST", jsonBody = body, retryableRead = !mutating)
        }
        return try {
            GeneratedRemoteV3RichChatContract.procedureResponse(name, raw)
        } catch (_: RemoteClientException) {
            throw invalidResult(name, mutating)
        }
    }

    /**
     * Session actions ride the same procedure route through the generated root
     * codecs directly (see `GeneratedRichChatSessionActionCodec`). A 2xx
     * answer means the action ran, so an unusable body is an invalid response
     * — never a fake result and never a retry.
     */
    private suspend fun sessionActionProcedure(
        name: String,
        payload: JsonObject,
        mutating: Boolean,
    ): JsonObject {
        val body = prepare { GeneratedRichChatSessionActionCodec.request(name, payload) }
        val raw = executeRichChatOperation(name, mutating) {
            http.requestText(PROCEDURE_PATH, "POST", jsonBody = body, retryableRead = !mutating)
        }
        return GeneratedRichChatSessionActionCodec.response(name, raw)
    }

    private suspend fun mutate(operation: String, mutation: PreparedMutation) {
        val raw = executeRichChatOperation(operation, mutating = true) {
            http.requestText(
                mutation.path,
                method = "POST",
                jsonBody = mutation.body,
                extraHeaders = mutation.headers,
            )
        }
        try {
            GeneratedRemoteV3RichChatContract.validateMutationResponse(operation, raw)
        } catch (_: RemoteClientException) {
            throw RichChatMutationOutcomeUnknownException(operation)
        }
    }

    private fun threadPath(route: JsonRoute, suffix: String): PreparedMutation = PreparedMutation(
        path = "/api/threads/${encode(route.pathValues.getValue("threadId"))}/$suffix",
        body = route.body,
    )

    private fun <T> prepare(block: () -> T): T = try {
        block()
    } catch (_: RemoteClientException) {
        throw RichChatInvalidRequestException("Rich-chat request failed contract validation.")
    }

    private fun encode(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name())
            .replace("+", "%20")
            .replace("%21", "!")
            .replace("%27", "'")
            .replace("%28", "(")
            .replace("%29", ")")
            .replace("%7E", "~")

    private fun wireMetadata(
        id: String,
        bodyKind: String,
        responseKind: String,
    ): GeneratedRemoteV3RichChatContract.RouteMetadata {
        val metadata = prepare { GeneratedRemoteV3RichChatContract.routeMetadata(id) }
        if (metadata.bodyKind != bodyKind || metadata.responseKind != responseKind) {
            throw RichChatInvalidRequestException("Rich-chat route metadata is incompatible.")
        }
        return metadata
    }

    private fun String.toAuthKind(): RichChatAuthKind = when (this) {
        "bearer" -> RichChatAuthKind.BEARER
        "bearer-or-query" -> RichChatAuthKind.BEARER_OR_QUERY
        else -> throw RichChatInvalidRequestException("Rich-chat route auth is incompatible.")
    }

    private fun invalidResult(operation: String, mutating: Boolean): RichChatTransportException =
        if (mutating) {
            RichChatMutationOutcomeUnknownException(operation)
        } else {
            RichChatInvalidResponseException()
        }

    private data class PreparedMutation(
        val path: String,
        val body: String,
        val headers: Map<String, String> = emptyMap(),
    )

    private companion object {
        const val PROCEDURE_PATH = "/api/git/call"
        const val THREAD_COMMAND_PATH = "/api/threads/{threadId}/command"
        const val CHECKPOINT_REVERT_PATH = "/api/threads/{threadId}/checkpoint-revert"
        const val CHUNKED_ATTACHMENT_UPLOADS_PATH = "/api/files/attachment-uploads"
        const val CHUNK_CONTENT_TYPE = "application/octet-stream"
    }
}
