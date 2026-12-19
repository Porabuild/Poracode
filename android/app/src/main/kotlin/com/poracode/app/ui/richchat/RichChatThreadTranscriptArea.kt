package com.poracode.app.ui.richchat

import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ProjectLocation
import com.poracode.app.session.richchat.RichChatControllerState
import com.poracode.app.session.richchat.RichChatLoadPhase
import com.poracode.app.session.richchat.RichChatOperationFailure
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.acknowledgeHistoryGap
import com.poracode.app.session.richchat.readHistoryGapIfSupported
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.ErrorStateView
import com.poracode.app.ui.components.LoadingStateView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Status banners plus the load-phase transcript content of a rich chat thread. [scope] is the
 * screen's, so history-gap launches outlive this subtree; [afterBanners] composes between the two.
 */
@Composable
internal fun RichChatThreadTranscriptArea(
    state: RichChatControllerState,
    checkpointFailure: RichChatOperationFailure?,
    layout: RichChatThreadLayout,
    runtime: RichChatSessionRuntime,
    threadId: String,
    threadKey: String = threadId,
    activeFindMatchItemId: String? = null,
    findQuery: String = "",
    findMatchCase: Boolean = false,
    findBarOpen: Boolean = false,
    openPromptRailSeq: Int = 0,
    onAskInSideChat: ((String) -> Unit)? = null,
    agentStatus: AgentStatusEntry?,
    projectLocation: ProjectLocation?,
    canOperate: Boolean,
    hostOffline: Boolean,
    onReconnect: () -> Unit,
    onOpenAgentSettings: () -> Unit,
    onTruncateItem: (String) -> Unit,
    onRevertItem: (String) -> Unit,
    requestFork: ((String) -> Unit)?,
    forkBoundaryItemId: String?,
    fileDownloadSnackbarHost: SnackbarHostState,
    scope: CoroutineScope,
    afterBanners: @Composable () -> Unit = {},
) {
    // Mirrors iOS's merged status view: a checkpoint restore/rollback/load failure is
    // otherwise only visible if the checkpoints sheet happens to be open.
    RichChatStatusBanners(
        state.failure ?: checkpointFailure,
        state.needsAuthoritativeRefresh,
        canOperate,
        onRefresh = { runtime.refreshSelectedThread() },
        historyNotice = state.historyNotice,
        onAcknowledgeNotice = { scope.launch { runtime.chat.acknowledgeHistoryGap() } },
        onRetryNoticeCheck = {
            scope.launch {
                val lease = runtime.chat.selection.value
                if (lease != null) runtime.chat.readHistoryGapIfSupported(lease)
            }
        },
        hostOffline = hostOffline,
        onReconnect = onReconnect,
    )
    afterBanners()
    when (state.loadPhase) {
        RichChatLoadPhase.Idle, RichChatLoadPhase.Loading -> LoadingStateView(
            stringResource(R.string.rich_chat_loading_transcript),
        )
        RichChatLoadPhase.Failed -> ErrorStateView(
            message = richChatFailureText(state.failure)
                ?: stringResource(R.string.rich_chat_request_failed),
            onRetry = runtime::refreshSelectedThread,
            retryLabel = stringResource(R.string.rich_chat_retry),
        )
        RichChatLoadPhase.Empty -> EmptyStateView(
            title = stringResource(R.string.rich_chat_empty_title),
            message = stringResource(R.string.rich_chat_empty_message),
        )
        RichChatLoadPhase.Loaded -> RichChatLoadedTranscript(
            layout = layout,
            runtime = runtime,
            threadId = threadId,
            threadKey = threadKey,
            activeFindMatchItemId = activeFindMatchItemId,
            findQuery = findQuery,
            findMatchCase = findMatchCase,
            findBarOpen = findBarOpen,
            openPromptRailSeq = openPromptRailSeq,
            onAskInSideChat = onAskInSideChat,
            agentStatus = agentStatus,
            projectLocation = projectLocation,
            canOperate = canOperate,
            onOpenAgentSettings = onOpenAgentSettings,
            onTruncateItem = onTruncateItem,
            onRevertItem = onRevertItem,
            requestFork = requestFork,
            forkBoundaryItemId = forkBoundaryItemId,
            fileDownloadSnackbarHost = fileDownloadSnackbarHost,
        )
    }
}
