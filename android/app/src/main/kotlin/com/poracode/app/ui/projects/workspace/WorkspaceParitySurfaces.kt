package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

// MARK: - Merge Conflict Parser & Resolution

internal data class MergeConflictHunk(
    val id: Int,
    val startIndex: Int,
    val endExclusive: Int,
    val currentLabel: String,
    val currentText: String,
    val incomingLabel: String,
    val incomingText: String,
)

internal enum class MergeConflictChoice { Current, Incoming, Both }

internal object MergeConflictResolver {
    fun findHunks(source: String): List<MergeConflictHunk> {
        val hunks = mutableListOf<MergeConflictHunk>()
        var cursor = 0
        var id = 0
        while (cursor < source.length) {
            val start = source.indexOf("<<<<<<<", cursor).takeIf { it >= 0 } ?: break
            val mid = source.indexOf("\n=======\n", start).takeIf { it >= 0 } ?: break
            val endMarker = source.indexOf("\n>>>>>>>", mid + 9).takeIf { it >= 0 } ?: break
            val lineEnd = source.indexOf('\n', endMarker + 8).let { if (it < 0) source.length else it }
            val firstNewline = source.indexOf('\n', start).takeIf { it in start..mid } ?: mid
            val currentLabel = source.substring(start + 7, firstNewline).trim()
            val currentBodyStart = if (firstNewline < mid) firstNewline + 1 else mid
            val currentText = source.substring(currentBodyStart, mid)
            val incomingText = source.substring(mid + 9, endMarker)
            val incomingLabel = source.substring(endMarker + 8, lineEnd).trim()
            val fullEnd = if (lineEnd < source.length) lineEnd + 1 else lineEnd
            hunks += MergeConflictHunk(
                id = id++,
                startIndex = start,
                endExclusive = fullEnd,
                currentLabel = currentLabel,
                currentText = currentText,
                incomingLabel = incomingLabel,
                incomingText = incomingText,
            )
            cursor = fullEnd
        }
        return hunks
    }

    fun resolve(source: String, hunk: MergeConflictHunk, choice: MergeConflictChoice): String {
        val replacement = when (choice) {
            MergeConflictChoice.Current -> hunk.currentText + "\n"
            MergeConflictChoice.Incoming -> hunk.incomingText + "\n"
            MergeConflictChoice.Both -> hunk.currentText + "\n" + hunk.incomingText + "\n"
        }
        return source.substring(0, hunk.startIndex) + replacement + source.substring(hunk.endExclusive)
    }
}

// MARK: - Rich File Editor Multi-Tab Strip & Find/Replace Bar

@Composable
internal fun EditorMultiTabStrip(
    openPaths: List<String>,
    activePath: String?,
    dirtyPaths: Set<String>,
    onSelect: (String) -> Unit,
    onClose: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.control)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 10.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        openPaths.forEach { path ->
            val active = path == activePath
            val name = path.substringAfterLast('/')
            Row(
                modifier = Modifier
                    .minimumInteractiveComponentSize()
                    .clip(shape)
                    .background(if (active) colors.paneControl else colors.surface)
                    .border(1.dp, if (active) colors.hairlineStrong else colors.hairlineSoft, shape)
                    .clickable { onSelect(path) }
                    .padding(start = 10.dp, end = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    if (path in dirtyPaths) "• $name" else name,
                    style = PoracodeTextStyles.rowMeta,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                PoracodeIconButton(
                    icon = PoracodeIcons.Close,
                    contentDescription = stringResource(R.string.workspace_close_tab),
                    tint = colors.muted,
                    iconSize = 14.dp,
                    onClick = { onClose(path) },
                )
            }
        }
    }
}

@Composable
internal fun EditorFindReplaceBar(
    query: String,
    replacement: String,
    matchCount: Int,
    onQueryChange: (String) -> Unit,
    onReplacementChange: (String) -> Unit,
    onReplaceAll: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.surface)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            PoracodeTextField(
                value = query,
                onValueChange = onQueryChange,
                placeholder = { Text(stringResource(R.string.workspace_find_placeholder)) },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            Text("$matchCount", style = PoracodeTextStyles.rowMeta, color = colors.muted)
            PoracodeIconButton(
                icon = PoracodeIcons.Close,
                contentDescription = stringResource(R.string.workspace_close_find),
                onClick = onClose,
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            PoracodeTextField(
                value = replacement,
                onValueChange = onReplacementChange,
                placeholder = { Text(stringResource(R.string.workspace_replace_placeholder)) },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            PoracodeActionButton(
                label = stringResource(R.string.workspace_replace_all),
                variant = PoracodeButtonVariant.Outlined,
                enabled = query.isNotEmpty() && matchCount > 0,
                onClick = onReplaceAll,
            )
        }
    }
}

// MARK: - PR Ask-AI Side Chat Sheet

@Composable
internal fun PullRequestAskAiSheet(
    prNumber: Int,
    onAsk: suspend (String) -> String?,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val colors = PoracodeTheme.colors
    var prompt by rememberSaveable(prNumber) { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var messages by remember(prNumber) { mutableStateOf<List<Pair<Boolean, String>>>(emptyList()) }
    val unavailableText = stringResource(R.string.workspace_ask_ai_unavailable)

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.workspace_ask_ai_title, prNumber),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = 500.dp)
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            LazyColumn(
                modifier = Modifier.weight(1f, fill = false).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                itemsIndexed(messages) { _, (isUser, text) ->
                    PoracodeCard {
                        Text(
                            stringResource(
                                if (isUser) R.string.workspace_ask_ai_you
                                else R.string.workspace_ask_ai_assistant,
                            ),
                            style = PoracodeTextStyles.rowMeta,
                            fontWeight = if (isUser) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (isUser) colors.foreground else colors.muted,
                        )
                        Text(text, style = MaterialTheme.typography.bodySmall, color = colors.foreground)
                    }
                }
                if (sending) {
                    item {
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 6.dp),
                            horizontalArrangement = Arrangement.Center,
                        ) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        }
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeTextField(
                    value = prompt,
                    onValueChange = { prompt = it },
                    placeholder = { Text(stringResource(R.string.workspace_ask_ai_placeholder, prNumber)) },
                    modifier = Modifier.weight(1f),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.workspace_ask_ai_send),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = prompt.isNotBlank() && !sending,
                    onClick = {
                        val q = prompt.trim()
                        if (q.isEmpty() || sending) return@PoracodeActionButton
                        prompt = ""
                        messages = messages + (true to q)
                        sending = true
                        scope.launch {
                            val reply = runCatching { onAsk(q) }.getOrNull() ?: unavailableText
                            messages = messages + (false to reply)
                            sending = false
                        }
                    },
                )
            }
        }
    }
}

// MARK: - Git AI Action Bar

@Composable
internal fun GitReviewAiActionBar(
    hasConflicts: Boolean,
    busy: Boolean,
    onGenerateCommitMessage: () -> Unit,
    onCommitAndPush: () -> Unit,
    onCommitPushAndPr: () -> Unit,
    onFixConflictsInAgent: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            PoracodeActionButton(
                label = stringResource(R.string.workspace_git_ai_message),
                variant = PoracodeButtonVariant.Outlined,
                enabled = !busy,
                onClick = onGenerateCommitMessage,
                modifier = Modifier.weight(1f),
            )
            PoracodeActionButton(
                label = stringResource(R.string.workspace_git_commit_and_push),
                variant = PoracodeButtonVariant.Outlined,
                enabled = !busy,
                onClick = onCommitAndPush,
                modifier = Modifier.weight(1f),
            )
            PoracodeActionButton(
                label = stringResource(R.string.workspace_git_commit_push_pr),
                variant = PoracodeButtonVariant.Tonal,
                enabled = !busy,
                onClick = onCommitPushAndPr,
                modifier = Modifier.weight(1f),
            )
        }
        if (hasConflicts) {
            PoracodeActionButton(
                label = stringResource(R.string.workspace_git_fix_conflicts_agent),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = !busy,
                onClick = onFixConflictsInAgent,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
