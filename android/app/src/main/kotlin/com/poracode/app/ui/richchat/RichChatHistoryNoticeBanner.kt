package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.richchat.RichChatHistoryNoticeState
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner
import java.util.Locale

/**
 * B1 durable history-incomplete banner. Renders server-truth notice state —
 * never a fabricated timeline item or provider error — with the explicit
 * acknowledgement action only when an actual descriptor was read.
 */
@Composable
internal fun RichChatHistoryNoticeBanner(
    noticeState: RichChatHistoryNoticeState,
    canOperate: Boolean,
    onAcknowledge: () -> Unit,
    onRetryCheck: () -> Unit,
) {
    val notice = noticeState.notice
    val descriptor = noticeState.descriptor
    val bannerModifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
    if (notice == null && descriptor == null) {
        if (noticeState.gapReadFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.rich_chat_history_notice_check_failed),
                tone = PoracodeBannerTone.Warning,
                actionLabel = stringResource(R.string.rich_chat_retry),
                onAction = onRetryCheck,
                modifier = bannerModifier,
            )
        }
        return
    }
    val source = notice?.source ?: descriptor?.source
    val reason = notice?.reason ?: descriptor?.reason
    val refusedEvents = notice?.refusedEvents ?: descriptor?.refusedEvents ?: 0L
    val refusedBytes = notice?.refusedBytes ?: descriptor?.refusedBytes ?: 0L
    val body = stringResource(R.string.rich_chat_history_notice_body)
    val detail = stringResource(
        R.string.rich_chat_history_notice_detail,
        refusedEvents,
        formatLowerBoundBytes(refusedBytes),
        historyNoticeSourceText(source),
        historyNoticeReasonText(reason),
    )
    val ackLabel = descriptor?.let {
        stringResource(
            if (noticeState.acknowledging) {
                R.string.rich_chat_history_notice_ack_in_flight
            } else {
                R.string.rich_chat_history_notice_ack
            },
        )
    }
    PoracodeStatusBanner(
        title = stringResource(R.string.rich_chat_history_notice_title),
        message = "$body\n$detail",
        tone = PoracodeBannerTone.Danger,
        actionLabel = ackLabel,
        onAction = if (descriptor != null && canOperate && !noticeState.acknowledging) onAcknowledge else null,
        modifier = bannerModifier,
    )
}

@Composable
private fun historyNoticeSourceText(source: String?): String = stringResource(
    when (source) {
        "exact" -> R.string.rich_chat_history_notice_source_exact
        "suspect" -> R.string.rich_chat_history_notice_source_suspect
        else -> R.string.rich_chat_history_notice_source_unknown
    },
)

@Composable
private fun historyNoticeReasonText(reason: String?): String = stringResource(
    when (reason) {
        "thread-events" -> R.string.rich_chat_history_notice_reason_thread_events
        "thread-bytes" -> R.string.rich_chat_history_notice_reason_thread_bytes
        "global-events" -> R.string.rich_chat_history_notice_reason_global_events
        "global-bytes" -> R.string.rich_chat_history_notice_reason_global_bytes
        "oversize" -> R.string.rich_chat_history_notice_reason_oversize
        "age" -> R.string.rich_chat_history_notice_reason_age
        "degraded" -> R.string.rich_chat_history_notice_reason_degraded
        "rebase-dropped" -> R.string.rich_chat_history_notice_reason_rebase_dropped
        "shutdown" -> R.string.rich_chat_history_notice_reason_shutdown
        "unclean-epoch" -> R.string.rich_chat_history_notice_reason_unclean_epoch
        else -> R.string.rich_chat_history_notice_reason_unknown
    },
)

/**
 * Locale-neutral lower-bound size label. The exact byte count is deliberately
 * not rendered as a loss total; unit suffixes are plain technical tokens.
 */
internal fun formatLowerBoundBytes(bytes: Long): String {
    if (bytes < 1_000L) return "$bytes B"
    val units = listOf("KB" to 1_000L, "MB" to 1_000_000L, "GB" to 1_000_000_000L)
    var index = 0
    while (index < units.size - 1 && bytes >= units[index + 1].second) index += 1
    val (label, scale) = units[index]
    val scaled = bytes.toDouble() / scale
    val text = if (scaled >= 100) {
        scaled.toLong().toString()
    } else {
        String.format(Locale.US, "%.1f", scaled)
    }
    return "$text $label"
}
