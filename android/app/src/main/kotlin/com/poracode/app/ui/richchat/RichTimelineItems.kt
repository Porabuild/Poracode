package com.poracode.app.ui.richchat

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.ui.graphics.Brush
import com.poracode.app.ui.theme.PoracodeIcons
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.poracode.app.R
import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.ui.theme.LocalChatTextSizeSp
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

private const val USER_BUBBLE_COLLAPSED_LINES = 4

@Composable
internal fun RichTimelineItem(
    item: RichRuntimeItem,
    runtime: RichChatSessionRuntime,
    canMutate: Boolean,
    onTruncateItem: (String) -> Unit,
    revertableItemIds: Set<String>,
    onRevertItem: (String) -> Unit,
    trailingActions: (@Composable () -> Unit)?,
    canTruncateItem: (String) -> Boolean,
    isFindMatch: Boolean = false,
    onAskInSideChat: ((String) -> Unit)? = null,
    timestampLabel: String? = null,
) {
    val colors = PoracodeTheme.colors
    val missingReportText = stringResource(R.string.rich_chat_background_task_report_missing)
    val text = if (RichChatUiLogic.backgroundTaskReportMissing(item)) {
        missingReportText
    } else {
        RichChatUiLogic.itemText(item)
    }
    val label = itemTypeLabel(item.type)
    val description = stringResource(R.string.rich_chat_item_description, label, text.take(120))
    val actions: @Composable () -> Unit = {
        MessageActions(
            item = item,
            copyText = text,
            canMutate = canMutate,
            revertable = item.id in revertableItemIds,
            onRevertItem = onRevertItem,
            onTruncateItem = onTruncateItem,
            trailingActions = trailingActions,
            canTruncateItem = canTruncateItem,
            onAskInSideChat = onAskInSideChat,
            timestampLabel = timestampLabel,
        )
    }
    val matchShape = RoundedCornerShape(PoracodeRadius.contentSurface)
    val modifier = Modifier
        .fillMaxWidth()
        .then(
            if (isFindMatch) {
                Modifier
                    .clip(matchShape)
                    .background(colors.accentSoft)
                    .border(1.5.dp, colors.accent, matchShape)
                    .padding(6.dp)
            } else {
                Modifier
            },
        )
        .semantics { contentDescription = description }

    when (item.type) {
        RichItemTypes.USER_MESSAGE, RichItemTypes.QUESTION_ANSWER -> Column(modifier) {
            var menuOpen by remember { mutableStateOf(false) }
            Box {
                RichUserBubble(
                    item = item,
                    text = text,
                    runtime = runtime,
                    canMutate = canMutate,
                    onLongPress = { menuOpen = true },
                )
                UserMessageMenu(
                    expanded = menuOpen,
                    onDismiss = { menuOpen = false },
                    item = item,
                    copyText = text,
                    canMutate = canMutate,
                    revertable = item.id in revertableItemIds,
                    onRevertItem = onRevertItem,
                    onTruncateItem = onTruncateItem,
                    canTruncateItem = canTruncateItem,
                    onAskInSideChat = onAskInSideChat,
                )
            }
            if (trailingActions != null) {
                Row(verticalAlignment = Alignment.CenterVertically) { trailingActions() }
            }
        }
        RichItemTypes.ASSISTANT_MESSAGE -> Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            RichAssistantContent(item, text, runtime)
            actions()
        }
        RichItemTypes.MODEL_SWITCH -> Box(modifier) { RichModelSwitchRow(item) }
        else -> Column(modifier.padding(start = 10.dp)) {
            RichActivityRow(item, text, runtime)
            if (canMutate && (item.id in revertableItemIds || trailingActions != null)) actions()
        }
    }
}

/** User prompts and structured answers share the compact transcript surface with 4-line collapse for long prompts. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun RichUserBubble(
    item: RichRuntimeItem,
    text: String,
    runtime: RichChatSessionRuntime,
    canMutate: Boolean,
    onLongPress: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.contentSurface)
    val interactiveQuestions = remember(item) { extractInteractiveQuestions(item) }
    val scope = rememberCoroutineScope()
    var expanded by rememberSaveable(item.id) { mutableStateOf(false) }
    var hasOverflow by remember(item.id, text) { mutableStateOf(text.lines().size > USER_BUBBLE_COLLAPSED_LINES) }
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.paneCard)
            .border(1.dp, colors.hairlineSoft, shape)
            .combinedClickable(
                onClickLabel = null,
                onLongClickLabel = stringResource(R.string.thread_lifecycle_actions),
                onClick = {},
                onLongClick = onLongPress,
            )
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        when {
            item.type == RichItemTypes.QUESTION_ANSWER && interactiveQuestions.isNotEmpty() && canMutate -> {
                RichAsyncQuestionReplyForm(
                    sourceItemId = item.id,
                    questions = interactiveQuestions,
                    onSubmit = { submission ->
                        val reply = submission.formattedReplyText()
                        if (reply.isNotBlank()) {
                            scope.launch { runtime.chat.send(prompt = reply) }
                        }
                    },
                )
            }
            item.type == RichItemTypes.QUESTION_ANSWER -> {
                RichQuestionAnswerContent(RichQuestionAnswerPresentation.entries(item))
            }
            text.isNotBlank() -> {
                Box(Modifier.fillMaxWidth()) {
                    ChatText(
                        text = text,
                        color = colors.foreground,
                        maxLines = if (expanded) Int.MAX_VALUE else USER_BUBBLE_COLLAPSED_LINES,
                        overflow = if (expanded) TextOverflow.Clip else TextOverflow.Ellipsis,
                        onTextLayout = { layout ->
                            if (!expanded && layout.hasVisualOverflow) {
                                hasOverflow = true
                            }
                        },
                    )
                    if (hasOverflow && !expanded) {
                        Box(
                            Modifier
                                .align(Alignment.BottomCenter)
                                .fillMaxWidth()
                                .height(22.dp)
                                .background(
                                    Brush.verticalGradient(
                                        listOf(Color.Transparent, colors.paneCard),
                                    ),
                                ),
                        )
                    }
                }
                if (hasOverflow) {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(role = Role.Button) { expanded = !expanded }
                            .padding(vertical = 2.dp, horizontal = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Icon(
                            imageVector = if (expanded) PoracodeIcons.ExpandLess else PoracodeIcons.ExpandMore,
                            contentDescription = null,
                            tint = colors.muted,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = stringResource(if (expanded) R.string.rich_chat_show_less else R.string.rich_chat_show_more),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                            color = colors.muted,
                        )
                    }
                }
            }
        }
        RichChatUiLogic.images(item).forEach { RichRemoteImage(it, runtime) }
    }
}

@Composable
private fun RichAssistantContent(item: RichRuntimeItem, text: String, runtime: RichChatSessionRuntime) {
    val body = RichChatUiLogic.messageBody(item)
    val fileCards = RichChatUiLogic.chatFiles(item)
    if (body.isNotBlank()) {
        RichAssistantMarkdown(body, settled = item.state == RichItemState.COMPLETED)
    }
    fileCards.forEach { ref -> RichChatFileCard(ref) }
    if (body.isBlank() && fileCards.isEmpty() && text.isNotBlank()) {
        RichMarkdownView(text)
    }
    RichChatUiLogic.images(item).forEach { RichRemoteImage(it, runtime) }
    if (item.state != RichItemState.COMPLETED && body.isBlank() && text.isBlank()) {
        WorkingIndicator()
    }
}

@Composable
private fun ChatText(
    text: String,
    color: Color,
    maxLines: Int = Int.MAX_VALUE,
    overflow: TextOverflow = TextOverflow.Clip,
    onTextLayout: ((androidx.compose.ui.text.TextLayoutResult) -> Unit)? = null,
) {
    val chatTextSize = LocalChatTextSizeSp.current
    RichMarkdownText(
        text = richInlineMarkdown(text, linkColor = PoracodeTheme.colors.accent, plainText = true),
        style = MaterialTheme.typography.bodyMedium,
        fontSize = chatTextSize.sp,
        lineHeight = (chatTextSize + 6).sp,
        color = color,
        maxLines = maxLines,
        overflow = overflow,
        onTextLayout = onTextLayout,
    )
}

@Composable
private fun WorkingIndicator() {
    val colors = PoracodeTheme.colors
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size(12.dp),
            strokeWidth = 1.5.dp,
            color = colors.muted,
            trackColor = Color.Transparent,
        )
        Text(
            stringResource(R.string.rich_chat_working),
            style = PoracodeTextStyles.rowDescription,
            color = colors.muted,
        )
    }
}

@Composable
internal fun itemTypeLabel(type: String): String = stringResource(
    when (type) {
        RichItemTypes.USER_MESSAGE, RichItemTypes.QUESTION_ANSWER -> R.string.rich_chat_you
        RichItemTypes.ASSISTANT_MESSAGE -> R.string.rich_chat_assistant
        RichItemTypes.REASONING -> R.string.rich_chat_reasoning
        RichItemTypes.COMMAND_EXECUTION -> R.string.rich_chat_command
        RichItemTypes.FILE_CHANGE -> R.string.rich_chat_file_changes
        RichItemTypes.WEB_SEARCH -> R.string.rich_chat_web_search
        RichItemTypes.IMAGE_VIEW -> R.string.rich_chat_image
        else -> R.string.rich_chat_activity
    },
)
