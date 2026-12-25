package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.richchat.RichChatHistoryNoticeState
import com.poracode.app.session.richchat.RichChatOperationFailure
import com.poracode.app.transport.threads.THREAD_RUNTIME_SELECTION_UNSUPPORTED
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner
import kotlinx.coroutines.delay

/** Bounded pending window for an explicit host reconnect, mirroring the web notice. */
private const val RECONNECT_PENDING_MS = 4_000L

@Composable
internal fun RichChatStatusBanners(
    failure: RichChatOperationFailure?,
    needsRefresh: Boolean,
    canOperate: Boolean,
    onRefresh: () -> Unit,
    historyNotice: RichChatHistoryNoticeState = RichChatHistoryNoticeState(),
    onAcknowledgeNotice: () -> Unit = {},
    onRetryNoticeCheck: () -> Unit = {},
    /** The selected host has no live connection. Distinct from [needsRefresh]. */
    hostOffline: Boolean = false,
    /** Explicit host reconnect through the lifecycle's reconnect ladder. */
    onReconnect: () -> Unit = {},
) {
    var reconnecting by remember { mutableStateOf(false) }
    LaunchedEffect(reconnecting) {
        if (reconnecting) {
            delay(RECONNECT_PENDING_MS)
            reconnecting = false
        }
    }
    LaunchedEffect(hostOffline) {
        if (!hostOffline) reconnecting = false
    }

    val bannerModifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
    RichChatHistoryNoticeBanner(
        noticeState = historyNotice,
        canOperate = canOperate,
        onAcknowledge = onAcknowledgeNotice,
        onRetryCheck = onRetryNoticeCheck,
    )
    if (hostOffline) {
        PoracodeStatusBanner(
            message = stringResource(R.string.rich_chat_offline),
            tone = PoracodeBannerTone.Danger,
            actionLabel = stringResource(
                if (reconnecting) R.string.terminal_status_reconnecting else R.string.terminal_reconnect,
            ),
            onAction = if (!reconnecting) {
                {
                    reconnecting = true
                    onReconnect()
                }
            } else null,
            modifier = bannerModifier,
        )
    } else {
        failure?.let {
            PoracodeStatusBanner(
                message = richChatFailureText(it) ?: stringResource(R.string.rich_chat_request_failed),
                tone = PoracodeBannerTone.Danger,
                modifier = bannerModifier,
            )
        }
    }
    if (needsRefresh) {
        PoracodeStatusBanner(
            message = stringResource(R.string.rich_chat_refresh_required),
            tone = PoracodeBannerTone.Warning,
            actionLabel = stringResource(R.string.rich_chat_retry),
            onAction = onRefresh,
            modifier = bannerModifier,
        )
    }
    if (!canOperate) {
        PoracodeStatusBanner(
            message = stringResource(R.string.rich_chat_read_only),
            tone = PoracodeBannerTone.Info,
            modifier = bannerModifier,
        )
    }
}

@Composable
internal fun richChatFailureText(failure: RichChatOperationFailure?): String? = when (failure) {
    null -> null
    RichChatOperationFailure.NoSession -> stringResource(R.string.rich_chat_no_session)
    RichChatOperationFailure.Offline -> stringResource(R.string.rich_chat_offline)
    RichChatOperationFailure.SessionNotReady -> stringResource(R.string.rich_chat_session_not_ready)
    RichChatOperationFailure.NoThread -> stringResource(R.string.rich_chat_no_thread)
    RichChatOperationFailure.Backgrounded -> stringResource(R.string.rich_chat_backgrounded)
    RichChatOperationFailure.AuthenticationRequired -> stringResource(R.string.rich_chat_auth_required)
    is RichChatOperationFailure.AuthorizationDenied -> stringResource(R.string.rich_chat_permission_denied)
    RichChatOperationFailure.InvalidRequest -> stringResource(R.string.rich_chat_invalid_request)
    RichChatOperationFailure.InvalidResponse -> stringResource(R.string.rich_chat_invalid_response)
    is RichChatOperationFailure.Remote -> failure.hostMessage ?: stringResource(
        when {
            failure.code == THREAD_RUNTIME_SELECTION_UNSUPPORTED -> R.string.thread_lifecycle_runtime_unsupported
            failure.requestMayHaveCommitted -> R.string.rich_chat_request_uncertain
            else -> R.string.rich_chat_request_failed
        },
    )
}
