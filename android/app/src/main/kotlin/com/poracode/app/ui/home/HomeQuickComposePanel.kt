package com.poracode.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.ui.components.PoracodeChip
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.richchat.ComposerModelControl
import com.poracode.app.ui.richchat.RichChatMentionOption
import com.poracode.app.ui.richchat.RichChatSlashCommandOption
import com.poracode.app.ui.richchat.RichChatSlashSuggestions
import com.poracode.app.ui.richchat.RichChatSuggestionList
import com.poracode.app.ui.richchat.UploadedAttachment
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * The composer card: flat prompt field, suggestion lists, queued chips, and
 * the bottom toolbar (model control, add menu, send).
 */
@Composable
internal fun HomeQuickComposeInputCard(
    inputValue: TextFieldValue,
    onPromptEdit: (TextFieldValue) -> Unit,
    focusRequester: FocusRequester,
    skillSuggestions: List<RichChatSlashCommandOption>,
    onSkillSelect: (RichChatSlashCommandOption) -> Unit,
    mentionSuggestions: List<RichChatMentionOption>,
    onMentionSelect: (RichChatMentionOption) -> Unit,
    queuedMentionSegments: List<RichPromptSegment>,
    onRemoveMentionSegment: (RichPromptSegment) -> Unit,
    attachments: List<UploadedAttachment>,
    onRemoveAttachment: (UploadedAttachment) -> Unit,
    selectedSkill: RichPromptSegment.Skill?,
    onClearSelectedSkill: (() -> Unit)? = null,
    modelSummary: String,
    providerLabel: String,
    controlsEnabled: Boolean,
    onOpenControls: () -> Unit,
    canOperate: Boolean,
    busy: Boolean,
    uploading: Boolean,
    canStart: Boolean,
    onOpenAddMenu: () -> Unit,
    onOpenVoice: (() -> Unit)? = null,
    onStart: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val cardShape = RoundedCornerShape(16.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(cardShape)
            .background(colors.composerSurface)
            .border(1.dp, colors.hairlineSoft, cardShape)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        RichChatSlashSuggestions(skillSuggestions, onSelect = onSkillSelect)
        if (mentionSuggestions.isNotEmpty()) {
            RichChatSuggestionList(
                options = mentionSuggestions,
                onSelect = onMentionSelect,
            )
        }
        BasicTextField(
            value = inputValue,
            onValueChange = onPromptEdit,
            maxLines = 7,
            minLines = 2,
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.foreground),
            cursorBrush = SolidColor(colors.foreground),
            modifier = Modifier
                .fillMaxWidth()
                .focusRequester(focusRequester)
                .testTag("home_new_thread_prompt"),
            decorationBox = { inner ->
                Box(
                    Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                    contentAlignment = Alignment.TopStart,
                ) {
                    if (inputValue.text.isEmpty()) {
                        Text(
                            stringResource(R.string.home_quick_compose_prompt),
                            style = MaterialTheme.typography.bodyLarge,
                            color = colors.fieldPlaceholder,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    inner()
                }
            },
        )
        if (queuedMentionSegments.isNotEmpty()) {
            HomeQuickComposeMentionChips(queuedMentionSegments, onRemoveMentionSegment)
        }
        if (attachments.isNotEmpty()) {
            HomeQuickComposeAttachmentChips(attachments, onRemoveAttachment)
        }
        selectedSkill?.let { skill ->
            Box(Modifier.padding(horizontal = 4.dp)) {
                PoracodeTagChip(
                    text = skill.invocation,
                    trailingIcon = if (onClearSelectedSkill != null) PoracodeIcons.Close else null,
                    selected = true,
                    contentDescription = if (onClearSelectedSkill != null) {
                        stringResource(R.string.rich_chat_remove_attachment, skill.invocation)
                    } else {
                        skill.invocation
                    },
                    onClick = onClearSelectedSkill,
                )
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            ComposerModelControl(
                summary = modelSummary,
                providerLabel = providerLabel,
                enabled = controlsEnabled,
                onClick = onOpenControls,
            )
            Spacer(Modifier.weight(1f))
            IconButton(
                onClick = onOpenAddMenu,
                enabled = canOperate && !busy,
                modifier = Modifier.minimumInteractiveComponentSize().size(36.dp),
                colors = IconButtonDefaults.iconButtonColors(
                    containerColor = colors.default,
                    contentColor = colors.foreground,
                    disabledContainerColor = colors.default.copy(alpha = 0.5f),
                    disabledContentColor = colors.muted.copy(alpha = 0.5f),
                ),
            ) {
                if (uploading) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 1.5.dp,
                        color = colors.muted,
                    )
                } else {
                    Icon(
                        PoracodeIcons.Add,
                        contentDescription = stringResource(R.string.rich_chat_add_attachment),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            if (onOpenVoice != null) {
                IconButton(
                    onClick = onOpenVoice,
                    enabled = canOperate && !busy,
                    modifier = Modifier.minimumInteractiveComponentSize().size(36.dp),
                    colors = IconButtonDefaults.iconButtonColors(
                        containerColor = colors.default,
                        contentColor = colors.foreground,
                        disabledContainerColor = colors.default.copy(alpha = 0.5f),
                        disabledContentColor = colors.muted.copy(alpha = 0.5f),
                    ),
                ) {
                    Icon(
                        PoracodeIcons.Mic,
                        contentDescription = stringResource(R.string.home_quick_compose_voice),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            val canSend = canStart && !busy && !uploading
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .minimumInteractiveComponentSize()
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(if (canSend) colors.foreground else colors.default.copy(alpha = 0.6f))
                    .clickable(enabled = canSend, role = Role.Button, onClick = onStart)
                    .testTag("home_new_thread_start"),
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.muted,
                    )
                } else {
                    Icon(
                        PoracodeIcons.ArrowUpward,
                        contentDescription = stringResource(R.string.home_start),
                        tint = if (canSend) colors.background else colors.muted.copy(alpha = 0.6f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

/** Under-card row: the project-branch chip plus the slash-commands chip. */
@Composable
internal fun HomeQuickComposeBranchRow(
    worktreeBranch: String?,
    showCommands: Boolean,
    onPickWorktree: () -> Unit,
    onOpenCommands: () -> Unit,
    showBranch: Boolean = true,
) {
    if (!showBranch && !showCommands) return
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (showBranch) {
            PoracodeChip(
                label = worktreeBranch?.let { stringResource(R.string.workspace_branch, it) }
                    ?: stringResource(R.string.home_quick_compose_current_branch),
                onClick = onPickWorktree,
                modifier = Modifier.weight(1f, fill = false),
                leading = {
                    Icon(
                        PoracodeIcons.AccountTree,
                        contentDescription = null,
                        modifier = Modifier.size(14.dp),
                        tint = PoracodeTheme.colors.muted,
                    )
                },
            )
        }
        if (showCommands) {
            PoracodeChip(
                label = stringResource(R.string.home_quick_compose_commands),
                onClick = onOpenCommands,
            )
        }
    }
}

/**
 * "Add to composer" sheet matching Desktop/iOS `+` menu: Photo/Image, File,
 * Camera, Skills/Commands, Worktree/Branch, and Mode toggle.
 */
@Composable
internal fun HomeQuickComposeAddSheet(
    showing: Boolean,
    canOperate: Boolean,
    onDismiss: () -> Unit,
    onPhoto: () -> Unit = {},
    onAttach: () -> Unit,
    onCamera: () -> Unit,
    showSkills: Boolean = false,
    onOpenSkills: () -> Unit = {},
    worktreeLabel: String? = null,
    onOpenWorktree: (() -> Unit)? = null,
    modeLabel: String? = null,
    onToggleMode: (() -> Unit)? = null,
) {
    if (!showing) return
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.rich_chat_add_to_composer),
    ) {
        PoracodeSheetAction(
            label = stringResource(R.string.home_quick_compose_photo),
            icon = PoracodeIcons.Image,
            enabled = canOperate,
            onClick = onPhoto,
        )
        PoracodeSheetAction(
            label = stringResource(R.string.rich_chat_file),
            icon = PoracodeIcons.AttachFile,
            enabled = canOperate,
            onClick = onAttach,
            trailing = {
                Text(
                    stringResource(R.string.rich_chat_attach),
                    style = MaterialTheme.typography.labelMedium,
                    color = PoracodeTheme.colors.muted,
                )
            },
        )
        PoracodeSheetAction(
            label = stringResource(R.string.home_quick_compose_camera_capture),
            icon = PoracodeIcons.PhotoCamera,
            enabled = canOperate,
            onClick = onCamera,
        )
        if (showSkills) {
            PoracodeSheetAction(
                label = stringResource(R.string.home_quick_compose_skills),
                icon = PoracodeIcons.AutoAwesome,
                enabled = canOperate,
                onClick = onOpenSkills,
            )
        }
        if (onOpenWorktree != null) {
            PoracodeSheetAction(
                label = stringResource(R.string.home_quick_compose_worktree_title),
                icon = PoracodeIcons.AccountTree,
                enabled = canOperate,
                onClick = onOpenWorktree,
                trailing = worktreeLabel?.let { label ->
                    {
                        Text(
                            label,
                            style = MaterialTheme.typography.labelMedium,
                            color = PoracodeTheme.colors.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                },
            )
        }
        if (onToggleMode != null && modeLabel != null) {
            PoracodeSheetAction(
                label = stringResource(R.string.home_quick_compose_mode),
                icon = PoracodeIcons.Terminal,
                enabled = canOperate,
                onClick = onToggleMode,
                trailing = {
                    Text(
                        modeLabel,
                        style = MaterialTheme.typography.labelMedium,
                        color = PoracodeTheme.colors.muted,
                    )
                },
            )
        }
    }
}
