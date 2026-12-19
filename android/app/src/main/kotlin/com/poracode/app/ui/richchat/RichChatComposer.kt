package com.poracode.app.ui.richchat

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.ProjectFileEntry
import com.poracode.app.model.RemoteSlashCommand
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.session.richchat.RichChatOperationFailure
import com.poracode.app.session.richchat.RichChatOperationResult
import com.poracode.app.transport.richchat.AttachmentUploadBody
import com.poracode.app.ui.components.LocalShowAllPermissionModes
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.rememberCameraCapture
import com.poracode.app.ui.crews.LocalSavedCrews
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.app.ui.voice.VoiceDictationSheet
import com.poracode.app.ui.voice.rememberVoiceDictationPrefs
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

data class PickedAttachmentUpload(
    val name: String,
    val mimeType: String,
    val body: AttachmentUploadBody,
)

@Composable
fun RichChatComposer(
    contextKey: String,
    userHiddenModels: JsonObject? = null,
    draft: String,
    attachments: List<UploadedAttachment>,
    sending: Boolean,
    uploading: Boolean,
    enabled: Boolean,
    errorText: String?,
    configuration: ThreadConfig,
    agentStatus: AgentStatusEntry?,
    canConfigure: Boolean,
    threadSlashCommands: List<RemoteSlashCommand>? = null,
    currentThread: RemoteThread? = null,
    mentionItems: List<RichRuntimeItem> = emptyList(),
    workspaceFiles: List<ProjectFileEntry> = emptyList(),
    mentionThreads: List<RemoteThread> = emptyList(),
    isTurnActive: Boolean = false,
    canInterruptSettledWork: Boolean = false,
    queuedSegments: List<RichPromptSegment> = emptyList(),
    sessionActionIds: List<String>? = null,
    sessionActionOwnerKey: String? = null,
    sessionActionInventoryFailure: RichChatOperationFailure? = null,
    sessionActionInventoryRefreshing: Boolean = false,
    sessionActionInvokingId: String? = null,
    onSessionActionInvoke: (suspend (String, JsonObject, Boolean) -> RichChatOperationResult<JsonObject>)? = null,
    onSessionActionRefreshInventory: () -> Unit = {},
    onInsertIntoComposer: ((String) -> Unit)? = null,
    onDraftChange: (String) -> Unit,
    onConfigurationChange: (ThreadConfig) -> Unit,
    onQueueSegment: (RichPromptSegment) -> Unit = {},
    onRemoveSegment: (RichPromptSegment) -> Unit = {},
    onAttachmentUri: (Uri) -> Unit,
    onRemoveAttachment: (UploadedAttachment) -> Unit,
    onCameraUnavailable: () -> Unit = {},
    onSend: () -> Unit,
    onQueueSend: (() -> Unit)? = null,
    onInterrupt: () -> Unit,
    resumePlan: RichChatResumePlan? = null,
    onResume: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    var showControls by rememberSaveable(contextKey) { mutableStateOf(false) }
    var controlsFocus by remember { mutableStateOf<RichChatComposerControlsFocus?>(null) }
    var showCrewRoster by rememberSaveable(contextKey) { mutableStateOf(false) }
    var showCrewPicker by rememberSaveable(contextKey) { mutableStateOf(false) }
    var showVoiceDictation by rememberSaveable(contextKey) { mutableStateOf(false) }
    val savedCrews = LocalSavedCrews.current
    val voicePrefs = rememberVoiceDictationPrefs()
    val currentCrewId = remember(configuration.crew) {
        (configuration.crew as? JsonObject)?.get("crewId")?.let { (it as? JsonPrimitive)?.content }
    }
    val crewPresentation = remember(configuration.crew) { decodeReadOnlyCrew(configuration.crew) }
    var editorValue by remember(contextKey) { mutableStateOf(TextFieldValue(draft, TextRange(draft.length))) }
    val inputValue = if (editorValue.text == draft) editorValue else TextFieldValue(draft, TextRange(draft.length))
    val controlsEnabled = canConfigure && !sending
    val liveSessionControls = remember(currentThread?.sessionConfigOptions) {
        RichChatLiveSessionControls.from(currentThread?.sessionConfigOptions)
    }
    val showAllPermissionModes = LocalShowAllPermissionModes.current
    val catalog = remember(
        agentStatus, configuration, threadSlashCommands, liveSessionControls, userHiddenModels, showAllPermissionModes,
    ) {
        agentStatus?.let {
            RichChatComposerControlCatalog(
                it, configuration, threadSlashCommands, liveSessionControls, userHiddenModels, showAllPermissionModes,
            )
        }
    }
    LaunchedEffect(controlsEnabled) {
        if (!controlsEnabled) showControls = false
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) {
        it?.let(onAttachmentUri)
    }
    val captureFromCamera = rememberCameraCapture(
        onCaptured = onAttachmentUri,
        onUnavailable = onCameraUnavailable,
    )
    val inputDescription = stringResource(R.string.rich_chat_message)
    val placeholderText = agentStatus?.label?.let {
        stringResource(R.string.rich_chat_message_agent, it)
    } ?: stringResource(R.string.rich_chat_message)
    val mcpLabels = mapOf(
        "app-controls" to stringResource(R.string.rich_chat_app_controls),
        "browser" to stringResource(R.string.rich_chat_browser_mcp),
        "crossagents" to stringResource(R.string.rich_chat_crossagent_mcp),
        "chrome" to stringResource(R.string.rich_chat_chrome_mcp),
        "computer-use" to stringResource(R.string.rich_chat_computer_use),
    )
    val slashSuggestions = catalog?.slashSuggestions(
        draft, inputValue.selection.start, inputValue.selection.end,
    ).orEmpty().take(MAX_SUGGESTIONS)
    val mentionSuggestions = remember(draft, mentionItems, currentThread, workspaceFiles, mentionThreads, mcpLabels) {
        RichChatMentionCatalog.suggestions(
            draft = draft, items = mentionItems, currentThread = currentThread,
            mcpLabels = mcpLabels, workspaceFiles = workspaceFiles, mentionThreads = mentionThreads,
        )
    }
    val hasSendableContent = draft.isNotBlank() || queuedSegments.isNotEmpty() || attachments.isNotEmpty()
    val colors = PoracodeTheme.colors
    val cardShape = RoundedCornerShape(PoracodeRadius.composer)
    val inputInteraction = remember { MutableInteractionSource() }
    val inputFocused by inputInteraction.collectIsFocusedAsState()
    val compact = !inputFocused && !hasSendableContent

    val modelControl: @Composable (Modifier, Boolean) -> Unit = { controlModifier, isCompactControl ->
        catalog?.let { controlCatalog ->
            val summary = buildList {
                controlCatalog.modelLabel(configuration.model).takeIf { it.isNotBlank() }?.let(::add)
                controlCatalog.displayEffort(configuration)?.let { effort ->
                    controlCatalog.effortLabel(configuration.model, effort).takeIf { it.isNotBlank() }?.let(::add)
                }
            }.joinToString(" · ")
            ComposerModelControl(
                summary = summary,
                providerLabel = agentStatus?.label ?: currentThread?.agentKind.orEmpty(),
                enabled = controlsEnabled,
                onClick = { controlsFocus = null; showControls = true },
                compact = isCompactControl,
                modifier = controlModifier.testTag("rich_chat_composer_controls"),
            )
        }
    }
    val primaryAction: @Composable () -> Unit = {
        RichChatComposerPrimaryAction(
            sending = sending, isTurnActive = isTurnActive,
            canInterruptSettledWork = canInterruptSettledWork,
            hasSendableContent = hasSendableContent, resumePlan = resumePlan,
            compact = compact, enabled = enabled, uploading = uploading,
            onInterrupt = onInterrupt, onResume = onResume, onSend = onSend, onQueueSend = onQueueSend,
        )
    }

    Column(
        modifier
            .fillMaxWidth()
            .padding(start = PoracodeMetrics.pageInline, end = PoracodeMetrics.pageInline, top = 4.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (slashSuggestions.isNotEmpty()) {
            RichChatSlashSuggestions(
                options = slashSuggestions,
                onSelect = { option ->
                    option.toPromptSegment()?.let(onQueueSegment)
                    val reference = RichChatSkillReference.atCaret(draft, inputValue.selection.start, inputValue.selection.end)
                    val next = reference?.removingToken(draft)
                        ?: if (option.skill == null) "/${option.displayId} " else ""
                    editorValue = TextFieldValue(next, TextRange(reference?.start ?: next.length))
                    onDraftChange(next)
                },
            )
        } else if (mentionSuggestions.isNotEmpty()) {
            RichChatSuggestionList(
                options = mentionSuggestions,
                onSelect = { option ->
                    option.mcpConfigKey?.let {
                        onConfigurationChange(RichChatMentionCatalog.enableMcp(it, configuration))
                    }
                    if (queuedSegments.none { it == option.segment }) onQueueSegment(option.segment)
                    onDraftChange(RichChatMentionCatalog.consumeTrailingMention(draft))
                },
            )
        }
        RichChatComposerAttachmentsRow(attachments, onRemoveAttachment)
        RichChatComposerQueuedSegmentsRow(queuedSegments, onRemoveSegment)
        errorText?.let { PoracodeStatusBanner(message = it, tone = PoracodeBannerTone.Danger) }

        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val wideComposer = maxWidth >= 600.dp
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(cardShape)
                    .background(colors.composerSurface)
                    .border(1.dp, colors.hairlineSoft, cardShape)
                    .padding(
                        start = 8.dp,
                        end = if (compact) 4.dp else 8.dp,
                        top = if (compact) 2.dp else 4.dp,
                        bottom = if (compact) 2.dp else 8.dp,
                    ),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    BasicTextField(
                        value = inputValue,
                        onValueChange = {
                            editorValue = it
                            if (it.text != draft) onDraftChange(it.text)
                        },
                        enabled = enabled,
                        maxLines = 6,
                        interactionSource = inputInteraction,
                        textStyle = MaterialTheme.typography.bodyLarge.copy(
                            color = if (enabled) colors.foreground else colors.muted,
                        ),
                        cursorBrush = SolidColor(colors.foreground),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 40.dp)
                            .testTag("rich_chat_message")
                            .semantics { contentDescription = inputDescription },
                        decorationBox = { inner ->
                            Box(Modifier.padding(horizontal = 8.dp, vertical = 10.dp), contentAlignment = Alignment.CenterStart) {
                                if (inputValue.text.isEmpty()) {
                                    Text(
                                        placeholderText,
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
                    if (compact) {
                        if (configuration.mode == "plan" && catalog != null) {
                            PlanModeRemovablePill(
                                enabled = controlsEnabled,
                                onRemove = {
                                    val fallbackMode = catalog.modes.firstOrNull { it.id != "plan" }?.id
                                    onConfigurationChange(configuration.copy(mode = fallbackMode))
                                },
                            )
                        }
                        modelControl(Modifier, true)
                        if (voicePrefs.showDictationButton) {
                            PoracodeIconButton(
                                icon = PoracodeIcons.Mic,
                                contentDescription = stringResource(R.string.voice_dictation_title),
                                enabled = enabled && !sending,
                                onClick = { showVoiceDictation = true },
                                tint = colors.muted,
                                iconSize = 18.dp,
                            )
                        }
                        primaryAction()
                    }
                }
                if (!compact) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        RichChatSessionActionEntry(
                            contextKey = sessionActionOwnerKey ?: contextKey,
                            agentKind = currentThread?.agentKind.orEmpty(),
                            actionIds = sessionActionIds.orEmpty(),
                            invokingActionId = sessionActionInvokingId,
                            enabled = enabled && !sending,
                            onInvoke = onSessionActionInvoke ?: { _, _, _ -> RichChatOperationResult.Stale },
                            onInsertIntoComposer = onInsertIntoComposer ?: {},
                        ) { entries, open ->
                            RichChatComposerAddMenu(
                                enabled = enabled && !sending,
                                uploading = uploading,
                                entries = entries,
                                actionsEnabled = sessionActionInvokingId == null && onSessionActionInvoke != null,
                                inventoryFailure = richChatFailureText(sessionActionInventoryFailure),
                                inventoryRefreshing = sessionActionInventoryRefreshing,
                                onAttach = { launcher.launch(arrayOf("*/*")) },
                                onCamera = captureFromCamera,
                                onOpenAction = open,
                                onRetry = onSessionActionRefreshInventory,
                                onOpenControls = { focus -> controlsFocus = focus; showControls = true },
                            )
                        }
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            modelControl(Modifier, false)
                            if (wideComposer && catalog != null) {
                                RichChatWideComposerPills(
                                    catalog = catalog,
                                    configuration = configuration,
                                    enabled = controlsEnabled,
                                    onOpenControls = { focus -> controlsFocus = focus; showControls = true },
                                    onConfigurationChange = onConfigurationChange,
                                )
                            } else if (configuration.mode == "plan" && catalog != null) {
                                PlanModeRemovablePill(
                                    enabled = controlsEnabled,
                                    onRemove = {
                                        val fallbackMode = catalog.modes.firstOrNull { it.id != "plan" }?.id
                                        onConfigurationChange(configuration.copy(mode = fallbackMode))
                                    },
                                )
                            }
                            RichChatComposerCrewControl(
                                crewPresentation = crewPresentation,
                                hasStartedSession = currentThread?.sessionRef != null,
                                savedCrews = savedCrews,
                                controlsEnabled = controlsEnabled,
                                onOpenPicker = { showCrewPicker = true },
                                onOpenRoster = { showCrewRoster = true },
                            )
                        }
                        if (voicePrefs.showDictationButton) {
                            PoracodeIconButton(
                                icon = PoracodeIcons.Mic,
                                contentDescription = stringResource(R.string.voice_dictation_title),
                                enabled = enabled && !sending,
                                onClick = { showVoiceDictation = true },
                                tint = colors.muted,
                                iconSize = 18.dp,
                            )
                        }
                        primaryAction()
                    }
                }
            }
        }
    }
    if (showVoiceDictation) {
        VoiceDictationSheet(
            languageTag = null,
            backend = voicePrefs.backend,
            onInsertTranscript = { spoken ->
                onDraftChange(if (draft.isBlank()) spoken else "${draft.trimEnd()} $spoken")
            },
            onDismiss = { showVoiceDictation = false },
        )
    }
    if (showControls && catalog != null) {
        RichChatComposerControlsSheet(
            configuration = configuration, catalog = catalog, enabled = controlsEnabled,
            hasStartedSession = currentThread?.sessionRef != null, focusSection = controlsFocus,
            onDismiss = { controlsFocus = null; showControls = false },
            onSave = { onConfigurationChange(it); controlsFocus = null; showControls = false },
        )
    }
    RichChatComposerCrewOverlays(
        showCrewRoster, showCrewPicker, crewPresentation, savedCrews, currentCrewId,
        currentThread, configuration, onConfigurationChange,
        { showCrewRoster = false }, { showCrewPicker = false },
    )
}

private const val MAX_SUGGESTIONS = 6
