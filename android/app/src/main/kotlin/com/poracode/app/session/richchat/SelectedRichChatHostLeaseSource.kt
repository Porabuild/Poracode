package com.poracode.app.session.richchat

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.RemoteEnvironmentDescriptor
import com.poracode.app.session.AppSession
import com.poracode.app.transport.RemoteWebSocketClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Converts the selected app session into a monotonic rich-chat host lease. */
class SelectedRichChatHostLeaseSource(initial: AppSession.UiState) {
    private data class HostBinding(
        val connectionId: ClientConnectionId,
        val desktopId: String,
        val endpoint: String,
        val websocketEndpoint: String,
        val pairedAtEpochMs: Long,
        val protocolVersion: Int,
        val tokenExpiresAt: String?,
        val scopes: Set<String>,
        val noticesSupported: Boolean,
        val terminalCursorSyncV2Supported: Boolean,
        val chunkedAttachmentUpload: RemoteEnvironmentDescriptor.ChunkedAttachmentUpload?,
    )

    private val mutableState = MutableStateFlow<RichChatHostLease?>(null)
    val state: StateFlow<RichChatHostLease?> = mutableState.asStateFlow()
    private var generation = 0L
    private var bindingGeneration = 0L
    private var binding: HostBinding? = null

    init {
        update(initial)
    }

    @Synchronized
    fun update(appState: AppSession.UiState) {
        val connectionId = appState.hostCatalog.selectedConnectionId
        val profile = appState.profile
        if (connectionId == null || profile == null) {
            if (binding != null || mutableState.value != null) {
                generation += 1L
                bindingGeneration += 1L
            }
            binding = null
            mutableState.value = null
            return
        }
        val nextBinding = HostBinding(
            connectionId = connectionId,
            desktopId = profile.desktopId,
            endpoint = profile.httpBaseUrl,
            websocketEndpoint = profile.wsBaseUrl,
            pairedAtEpochMs = profile.pairedAtEpochMs,
            protocolVersion = profile.protocolVersion,
            tokenExpiresAt = profile.tokenExpiresAt,
            scopes = profile.scopes.toSet(),
            noticesSupported = appState.liveRuntimeHistoryNoticeVersions.contains(
                com.poracode.app.model.RemoteEnvironmentDescriptor.RUNTIME_HISTORY_NOTICES_VERSION,
            ),
            terminalCursorSyncV2Supported = appState.liveTerminalCursorSyncVersions.contains(
                com.poracode.app.model.RemoteEnvironmentDescriptor.TERMINAL_CURSOR_SYNC_V2,
            ),
            chunkedAttachmentUpload = appState.liveChunkedAttachmentUpload?.takeIf {
                it.isSupported()
            },
        )
        val ready = appState.phase == AppSession.Phase.Ready && !appState.sessionExpired
        val online = ready &&
            appState.socketState == RemoteWebSocketClient.ConnectionState.Online
        val previous = mutableState.value
        if (binding != nextBinding) bindingGeneration += 1L
        if (
            binding != nextBinding ||
            (previous != null && (previous.online && !online || previous.ready && !ready))
        ) {
            generation += 1L
        }
        if (generation == 0L) generation = 1L
        binding = nextBinding
        mutableState.value = RichChatHostLease(
            connectionId = connectionId,
            generation = generation,
            scopes = nextBinding.scopes,
            online = online,
            ready = ready,
            bindingGeneration = bindingGeneration,
            noticesSupported = nextBinding.noticesSupported,
            terminalCursorSyncV2Supported = nextBinding.terminalCursorSyncV2Supported,
            desktopId = nextBinding.desktopId,
            chunkedAttachmentUpload = nextBinding.chunkedAttachmentUpload,
        )
    }
}
