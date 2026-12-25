package com.poracode.app.ui.sidechat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteThread
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.richchat.RichMarkdownView
import com.poracode.app.ui.richchat.copyToClipboard
import com.poracode.app.ui.settings.LocalHostApiClientProvider
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Auxiliary AI Side Chat panel anchored inside the right inspector (`RichChatRightPanelTab.SideChat`).
 * Renders user prompts in Soft Hairline bubbles, assistant replies unboxed on the pane canvas,
 * and a compact single-capsule composer matching the main thread composer.
 */
@Composable
internal fun SideChatPanel(
    threadId: String,
    threadTitle: String?,
    onTransferToComposer: (String) -> Unit,
    modifier: Modifier = Modifier,
    parentThread: RemoteThread? = null,
    threadLifecycleController: ThreadLifecycleController? = null,
    onOpenThread: ((String) -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val hostApiProvider = LocalHostApiClientProvider.current
    val session = remember(threadId) { SideChatSessionStore.sessionFor(threadId) }
    val errorFallback = stringResource(R.string.side_chat_error)
    val copyLabel = stringResource(R.string.rich_chat_copy_message)
    var resolvedApi by remember(hostApiProvider, threadId) { mutableStateOf<RemoteApiClient?>(null) }
    LaunchedEffect(hostApiProvider, threadId) { resolvedApi = hostApiProvider?.invoke() }

    var draft by rememberSaveable(threadId) { mutableStateOf(session.pendingDraft.value) }
    LaunchedEffect(session.pendingDraft.value) {
        if (session.pendingDraft.value.isNotEmpty()) {
            draft = session.pendingDraft.value
            session.pendingDraft.value = ""
        }
    }

    val childId = session.childThreadId.value
    val isRunning = session.running.value
    val isBusy = session.starting.value || session.sending.value
    val canRunAi = parentThread != null && threadLifecycleController != null

    LaunchedEffect(childId, resolvedApi, isRunning) {
        val api = resolvedApi ?: hostApiProvider?.invoke()?.also { resolvedApi = it } ?: return@LaunchedEffect
        if (childId == null) return@LaunchedEffect
        if (isRunning) delay(350L)
        SideChatSessionStore.refreshHistory(session, api)
        while (session.running.value) {
            delay(1_200L)
            SideChatSessionStore.refreshHistory(session, api)
        }
    }

    val listState = rememberLazyListState()
    LaunchedEffect(session.messages.size) {
        if (session.messages.isNotEmpty()) {
            listState.animateScrollToItem(session.messages.lastIndex)
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .imePadding()
            .padding(horizontal = PoracodeMetrics.paneInline, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (childId != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (isRunning) {
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.8.dp, color = colors.muted)
                }
                Spacer(Modifier.weight(1f))
                if (onOpenThread != null) {
                    PoracodeActionButton(
                        label = stringResource(R.string.side_chat_open_thread),
                        variant = PoracodeButtonVariant.Outlined,
                        onClick = { onOpenThread(childId) },
                    )
                }
                PoracodeIconButton(
                    icon = PoracodeIcons.Refresh,
                    contentDescription = stringResource(R.string.side_chat_reset),
                    tint = colors.muted,
                    iconSize = 16.dp,
                    onClick = session::reset,
                )
            }
        }
        session.error.value?.let { err ->
            PoracodeStatusBanner(
                message = err,
                tone = PoracodeBannerTone.Danger,
                onDismiss = { session.error.value = null },
            )
        }
        if (session.messages.isEmpty() && !session.starting.value) {
            PoracodeCard(
                title = stringResource(R.string.side_chat_title),
                icon = PoracodeIcons.MarkChatUnread,
            ) {
                Text(
                    stringResource(R.string.side_chat_empty_message),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
                threadTitle?.takeIf(String::isNotBlank)?.let { title ->
                    Text(
                        stringResource(R.string.side_chat_context_label, title),
                        style = PoracodeTextStyles.rowMeta,
                        color = colors.muted,
                    )
                }
            }
            Spacer(Modifier.weight(1f))
        } else {
            LazyColumn(
                state = listState,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                items(session.messages, key = { it.id }) { msg ->
                    if (msg.isUser) {
                        val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
                        Text(
                            msg.text,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.foreground,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(shape)
                                .background(colors.paneCard)
                                .border(1.dp, colors.hairlineSoft, shape)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        )
                    } else {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            if (msg.text.isNotBlank()) {
                                RichMarkdownView(msg.text)
                            }
                            if (msg.streaming) {
                                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.8.dp, color = colors.muted)
                            } else if (msg.text.isNotBlank()) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    PoracodeIconButton(
                                        icon = PoracodeIcons.ContentCopy,
                                        contentDescription = copyLabel,
                                        tint = colors.muted,
                                        iconSize = 14.dp,
                                        onClick = { copyToClipboard(context, copyLabel, msg.text) },
                                    )
                                    PoracodeIconButton(
                                        icon = PoracodeIcons.NorthEast,
                                        contentDescription = stringResource(R.string.side_chat_move_to_composer),
                                        tint = colors.muted,
                                        iconSize = 14.dp,
                                        onClick = { onTransferToComposer(msg.text) },
                                    )
                                }
                            }
                        }
                    }
                }
                if (session.starting.value) {
                    item("starting") {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.8.dp, color = colors.muted)
                            Text(
                                stringResource(R.string.side_chat_starting),
                                style = PoracodeTextStyles.rowMeta,
                                color = colors.muted,
                            )
                        }
                    }
                }
            }
        }
        val composerShape = RoundedCornerShape(PoracodeRadius.composer)
        val canSend = draft.isNotBlank() && !isBusy && canRunAi
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(composerShape)
                .background(colors.composerSurface)
                .border(1.dp, colors.hairlineSoft, composerShape)
                .padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            BasicTextField(
                value = draft,
                onValueChange = { draft = it },
                maxLines = 4,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.foreground),
                cursorBrush = SolidColor(colors.foreground),
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 36.dp)
                    .padding(vertical = 8.dp),
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (draft.isEmpty()) {
                            Text(
                                stringResource(R.string.side_chat_placeholder),
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.fieldPlaceholder,
                                maxLines = 1,
                            )
                        }
                        inner()
                    }
                },
            )
            if (draft.isNotBlank()) {
                PoracodeIconButton(
                    icon = PoracodeIcons.NorthEast,
                    contentDescription = stringResource(R.string.side_chat_move_to_composer),
                    tint = colors.muted,
                    iconSize = 16.dp,
                    onClick = {
                        val text = draft.trim()
                        if (text.isNotEmpty()) {
                            onTransferToComposer(text)
                            draft = ""
                        }
                    },
                )
            }
            if (canRunAi) {
                val sendLabel = stringResource(R.string.side_chat_send)
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .minimumInteractiveComponentSize()
                        .clickable(enabled = canSend, role = Role.Button, onClickLabel = sendLabel) {
                            val text = draft.trim()
                            if (text.isNotEmpty()) {
                                draft = ""
                                scope.launch {
                                    val api = resolvedApi ?: hostApiProvider?.invoke()?.also { resolvedApi = it }
                                    SideChatSessionStore.sendQuestion(
                                        session = session,
                                        question = text,
                                        parentThread = parentThread,
                                        lifecycleController = threadLifecycleController,
                                        api = api,
                                        fallbackError = errorFallback,
                                    )
                                }
                            }
                        },
                ) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(if (canSend) colors.foreground else colors.default.copy(alpha = 0.6f)),
                    ) {
                        Icon(
                            imageVector = PoracodeIcons.Send,
                            contentDescription = sendLabel,
                            tint = if (canSend) colors.background else colors.muted.copy(alpha = 0.6f),
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }
    }
}
