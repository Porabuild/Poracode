package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonObject

/** Read-only listing chrome: one progress/failed/empty/content surface per panel. */
@Composable
internal fun RichChatSessionListingSheet(
    title: String,
    emptyText: String,
    state: RichChatListingState,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeSheet(onDismissRequest = onDismiss, title = title) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when (state) {
                RichChatListingState.Idle, RichChatListingState.Loading ->
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = colors.accent)
                RichChatListingState.Failed ->
                    PoracodeStatusBanner(
                        message = stringResource(R.string.rich_chat_session_listing_failed),
                        tone = PoracodeBannerTone.Danger,
                    )
                is RichChatListingState.Entries ->
                    if (state.lines.isEmpty()) {
                        Text(
                            emptyText,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            state.lines.forEach { line -> RichChatRuleEntryRow(line) }
                        }
                    }
            }
        }
    }
}

@Composable
private fun RichChatRuleEntryRow(entry: RichChatRuleEntryView) {
    val colors = PoracodeTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(entry.name, style = MaterialTheme.typography.bodyMedium, color = colors.foreground)
        Text(
            entry.path,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = GeistMono),
            color = colors.muted,
        )
        entry.details.forEach { detail ->
            Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
    }
}

internal sealed interface RichChatListingState {
    data object Idle : RichChatListingState
    data object Loading : RichChatListingState
    data object Failed : RichChatListingState
    data class Entries(val lines: List<RichChatRuleEntryView>) : RichChatListingState
}

internal fun decodeRichChatListingLines(
    contributor: RichChatSessionActionPanelContributor,
    panel: RichChatSessionActionPanelKind,
    result: JsonObject,
): List<RichChatRuleEntryView> = when (panel) {
    RichChatSessionActionPanelKind.ListRules ->
        contributor.ruleEntries(result)
    else -> throw RichChatSessionActionResultException()
}
