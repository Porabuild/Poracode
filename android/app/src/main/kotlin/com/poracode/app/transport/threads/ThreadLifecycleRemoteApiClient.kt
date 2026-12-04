package com.poracode.app.transport.threads

import com.poracode.app.model.RemoteClientException
import com.poracode.app.model.stringOrNull
import com.poracode.app.model.threads.ExistingThreadStartRequest
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.protocol.ProtocolConstants
import com.poracode.app.protocol.threads.GeneratedRemoteV3ThreadLifecycleContract
import com.poracode.app.transport.ForegroundNetworkGate
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.session.threads.ThreadGatewayException
import kotlinx.coroutines.CancellationException
import java.net.URLEncoder
import okhttp3.OkHttpClient

internal const val THREAD_RUNTIME_SELECTION_UNSUPPORTED = "thread_runtime_selection_unsupported"

/** Generated-codec-validated thread lifecycle client with automatic retries disabled. */
class ThreadLifecycleRemoteApiClient private constructor(
    private val http: RemoteApiClient,
) : ThreadLifecycleRemoteGateway {
    constructor(
        endpoint: String,
        accessToken: String,
        client: OkHttpClient = RemoteApiClient.defaultClient(),
        networkGate: ForegroundNetworkGate = ForegroundNetworkGate.shared,
    ) : this(
        RemoteApiClient(
            endpoint = endpoint,
            accessToken = accessToken,
            client = client.newBuilder().retryOnConnectionFailure(false).build(),
            networkGate = networkGate,
        ),
    )

    override suspend fun startExisting(request: ExistingThreadStartRequest): String {
        val effective = if (request.config.runtimeVariant == null && request.agentKind.substringBefore(':') == "grok" &&
            request.sessionRef?.get("providerSessionId")?.stringOrNull()?.startsWith("sdk:") == true
        ) request.copy(config = request.config.copy(runtimeVariant = "sdk")) else request
        val selectsRuntime = effective.config.runtimeVariant != null
        val response = requestLaunch(
            legacyPath = "/api/threads/start",
            runtimePath = "/api/v1/thread-runtime/start",
            selectsRuntime = selectsRuntime,
            jsonBody = GeneratedRemoteV3ThreadLifecycleContract.startExistingRequest(effective, selectsRuntime),
            timeoutMs = 600_000,
            extraHeaders = mapOf(
                ProtocolConstants.COMMAND_ID_HEADER to request.commandId.value,
            ),
        )
        return GeneratedRemoteV3ThreadLifecycleContract.startExistingResponse(response, selectsRuntime)
    }

    override suspend fun command(command: ThreadLifecycleCommand) {
        val selectsRuntime = command is ThreadLifecycleCommand.Start && command.config.runtimeVariant != null
        val threadId = GeneratedRemoteV3ThreadLifecycleContract.commandPath(command.threadId, selectsRuntime)
        val encoded = encodePath(threadId)
        val response = requestLaunch(
            legacyPath = "/api/threads/$encoded/command",
            runtimePath = "/api/v1/thread-runtime/$encoded/command",
            selectsRuntime = selectsRuntime,
            jsonBody = GeneratedRemoteV3ThreadLifecycleContract.commandRequest(command, selectsRuntime),
            timeoutMs = when (command) {
                is ThreadLifecycleCommand.Start -> 600_000
                is ThreadLifecycleCommand.Archive,
                is ThreadLifecycleCommand.Delete,
                is ThreadLifecycleCommand.DeleteWorktreeGroup -> 300_000
                else -> null
            },
            extraHeaders = command.commandId?.let {
                mapOf(ProtocolConstants.COMMAND_ID_HEADER to it.value)
            }.orEmpty(),
        )
        GeneratedRemoteV3ThreadLifecycleContract.commandResponse(response, selectsRuntime)
    }

    private suspend fun requestLaunch(
        legacyPath: String,
        runtimePath: String,
        selectsRuntime: Boolean,
        jsonBody: String,
        timeoutMs: Long?,
        extraHeaders: Map<String, String>,
    ): String {
        if (selectsRuntime) {
            val supported = try {
                http.environment().capabilities?.threadRuntimeSelection?.versions?.contains(1) == true
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                false
            }
            if (!supported) throw ThreadGatewayException(409, THREAD_RUNTIME_SELECTION_UNSUPPORTED, false)
        }
        try {
            return http.requestText(
                path = if (selectsRuntime) runtimePath else legacyPath,
                method = "POST", jsonBody = jsonBody, timeoutMs = timeoutMs, extraHeaders = extraHeaders,
            )
        } catch (error: RemoteClientException) {
            if (selectsRuntime && (error.code == THREAD_RUNTIME_SELECTION_UNSUPPORTED ||
                    error.status == 404 && error.code !in listOf("thread_not_found", "project_not_found"))
            ) throw ThreadGatewayException(error.status, THREAD_RUNTIME_SELECTION_UNSUPPORTED, false)
            throw error
        }
    }

    private fun encodePath(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
}
