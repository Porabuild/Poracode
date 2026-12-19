package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.PoracodeTheme

/** Localized menu labels for the shared panel capabilities. */
@Composable
internal fun richChatSessionPanelLabel(panel: RichChatSessionActionPanelKind): String =
    stringResource(
        when (panel) {
            RichChatSessionActionPanelKind.ReviseCommand -> R.string.rich_chat_session_action_revise
            RichChatSessionActionPanelKind.ListRules -> R.string.rich_chat_session_action_rules
        },
    )

@Composable
internal fun RichChatSessionReviseSheet(
    suggestion: String?,
    missingSuggestion: Boolean,
    isPending: Boolean,
    enabled: Boolean,
    failureText: String?,
    onDismiss: () -> Unit,
    onSubmit: (command: String, note: String) -> Unit,
    onInsert: (String) -> Unit,
    onDiscard: () -> Unit,
) {
    val sheetTitle = stringResource(
        if (suggestion != null) R.string.rich_chat_session_revise_result_title
        else R.string.rich_chat_session_action_revise,
    )
    PoracodeSheet(
        onDismissRequest = { if (!isPending) onDismiss() },
        title = sheetTitle,
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (suggestion != null) {
                ReviseSuggestionReview(
                    suggestion = suggestion,
                    enabled = enabled,
                    onInsert = onInsert,
                    onDiscard = onDiscard,
                )
            } else {
                if (missingSuggestion) {
                    PoracodeStatusBanner(
                        message = stringResource(R.string.rich_chat_session_revise_empty),
                        tone = PoracodeBannerTone.Danger,
                    )
                }
                ReviseCommandForm(
                    isPending = isPending,
                    enabled = enabled,
                    failureText = failureText,
                    onSubmit = onSubmit,
                )
            }
        }
    }
}

@Composable
private fun ReviseSuggestionReview(
    suggestion: String,
    enabled: Boolean,
    onInsert: (String) -> Unit,
    onDiscard: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeCard(modifier = Modifier.fillMaxWidth()) {
        Text(
            suggestion,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = GeistMono),
            color = colors.foreground,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 220.dp)
                .verticalScroll(rememberScrollState()),
        )
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        PoracodeActionButton(
            label = stringResource(R.string.rich_chat_session_revise_insert),
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = enabled,
            onClick = { onInsert(suggestion) },
        )
        PoracodeActionButton(
            label = stringResource(R.string.rich_chat_session_revise_discard),
            variant = PoracodeButtonVariant.Outlined,
            onClick = onDiscard,
        )
    }
    Text(
        stringResource(R.string.rich_chat_session_revise_insert_hint),
        style = MaterialTheme.typography.bodySmall,
        color = colors.muted,
    )
}

@Composable
private fun ReviseCommandForm(
    isPending: Boolean,
    enabled: Boolean,
    failureText: String?,
    onSubmit: (command: String, note: String) -> Unit,
) {
    val colors = PoracodeTheme.colors
    var command by rememberSaveable { mutableStateOf("") }
    var note by rememberSaveable { mutableStateOf("") }
    val normalizedCommand = command.trim()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        PoracodeTextField(
            value = command,
            onValueChange = { command = it },
            label = { Text(stringResource(R.string.rich_chat_session_revise_command_field)) },
            enabled = enabled && !isPending,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeTextField(
            value = note,
            onValueChange = { note = it },
            label = { Text(stringResource(R.string.rich_chat_session_revise_note_field)) },
            enabled = enabled && !isPending,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeActionButton(
            label = stringResource(R.string.rich_chat_session_revise_submit),
            variant = PoracodeButtonVariant.PrimaryNeutral,
            enabled = enabled && !isPending && normalizedCommand.isNotEmpty(),
            onClick = { onSubmit(normalizedCommand, note.trim()) },
        )
        Text(
            stringResource(R.string.rich_chat_session_revise_hint),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
        failureText?.let {
            PoracodeStatusBanner(message = it, tone = PoracodeBannerTone.Danger)
        }
    }
}
