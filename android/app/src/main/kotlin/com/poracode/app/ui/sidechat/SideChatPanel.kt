package com.poracode.app.ui.sidechat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.res.stringResource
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
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.richchat.RichMarkdownView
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
 * Spawns and polls a real host-backed child thread (`parentThreadId = threadId`) when connected,
 * while also letting users transfer answers or drafts cleanly into the main thread composer.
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
    val scope = rememberCoroutineScope()
    val hostApiProvider = LocalHostApiClientProvider.current
    val session = remember(threadId) { SideChatSessionStore.sessionFor(threadId) }
    val errorFallback = stringResource(R.string.side_chat_error)
    var resolvedApi by remember { mutableStateOf<RemoteApiClient?>(null) }
    LaunchedEffect(Unit) { resolvedApi = hostApiProvider?.invoke() }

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
        while (true) {
            SideChatSessionStore.refreshHistory(session, api)
            delay(if (session.running.value) 1_200L else 4_000L)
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
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.8.dp, color = colors.accent)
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
                verticalArrangement = Arrangement.spacedBy(8.dp),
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
                                .background(colors.listRow)
                                .border(1.dp, colors.hairlineSoft, shape)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        )
                    } else {
                        PoracodeCard {
                            if (msg.text.isNotBlank()) {
                                RichMarkdownView(msg.text)
                            }
                            if (msg.streaming) {
                                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.8.dp, color = colors.muted)
                            } else if (msg.text.isNotBlank()) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.End,
                                ) {
                                    PoracodeActionButton(
                                        label = stringResource(R.string.side_chat_move_to_composer),
                                        icon = PoracodeIcons.Send,
                                        variant = PoracodeButtonVariant.Tonal,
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
                            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.8.dp, color = colors.accent)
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
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PoracodeTextField(
                value = draft,
                onValueChange = { draft = it },
                placeholder = { Text(stringResource(R.string.side_chat_placeholder)) },
                maxLines = 4,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            ) {
                PoracodeActionButton(
                    label = stringResource(R.string.side_chat_move_to_composer),
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = draft.isNotBlank(),
                    onClick = {
                        val text = draft.trim()
                        if (text.isNotEmpty()) {
                            onTransferToComposer(text)
                            draft = ""
                        }
                    },
                )
                if (canRunAi) {
                    PoracodeActionButton(
                        label = stringResource(R.string.side_chat_send),
                        icon = PoracodeIcons.Send,
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = draft.isNotBlank() && !isBusy,
                        onClick = {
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
                    )
                }
            }
        }
    }
}
