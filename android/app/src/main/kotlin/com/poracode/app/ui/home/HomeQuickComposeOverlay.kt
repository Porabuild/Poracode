package com.poracode.app.ui.home

import com.poracode.app.ui.thread.ThreadLifecycleUiLogic
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import com.poracode.app.ui.richchat.RichChatSkillReference
import com.poracode.app.ui.richchat.RichChatSlashCommandOption
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.ui.components.rememberCameraCapture
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.richchat.AttachmentUiError
import com.poracode.app.ui.richchat.RichChatMentionCatalog
import com.poracode.app.ui.richchat.UploadedAttachment
import com.poracode.app.ui.richchat.attachmentSaver
import com.poracode.app.ui.richchat.promptSegmentsSaver
import com.poracode.app.ui.richchat.uploadAttachmentForThread
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.UUID

@Composable
internal fun HomeQuickComposeOverlay(
    state: AppSession.UiState,
    userHiddenModels: kotlinx.serialization.json.JsonObject? = null,
    threads: List<HostPresentation.UnifiedThreadItem>,
    runtime: ThreadSessionRuntime,
    richChat: RichChatSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    excludedProjectIds: Map<String, Set<String>>,
    initialProjectId: String? = null,
    centeredModal: Boolean = false,
    onDismiss: () -> Unit,
    onStarted: (String) -> Unit,
) {
    val connectionId = state.hostCatalog.selectedConnectionId
    val currentItems = remember(threads, connectionId) {
        threads.filter { it.connectionId == connectionId }
    }
    val projects = remember(
        state.snapshot?.projects,
        connectionId,
        currentItems,
        excludedProjectIds,
        state.hostReplay,
    ) {
        val excluded = excludedProjectIds[connectionId?.value].orEmpty()
        state.snapshot?.projects.orEmpty()
            .filter { it.disabled != true && it.id !in excluded }
            .filter { project ->
                HomeThreadListPresentation.launchDefaults(project, currentItems) != null ||
                    homeQuickComposeStatuses(project.location, state.hostReplay)
                        .any { it.installed }
            }
            .sortedBy { it.name.lowercase() }
    }
    val latestProjectId = currentItems.firstOrNull()?.project?.id
    var projectId by rememberSaveable(initialProjectId) {
        mutableStateOf(
            initialProjectId?.takeIf { id -> projects.any { it.id == id } }
                ?: latestProjectId
                ?: projects.firstOrNull()?.id.orEmpty(),
        )
    }
    val threadId = rememberSaveable { UUID.randomUUID().toString().lowercase() }
    var prompt by rememberSaveable { mutableStateOf("") }
    var editorValue by remember { mutableStateOf(TextFieldValue()) }
    val inputValue = if (editorValue.text == prompt) editorValue else TextFieldValue(prompt, TextRange(prompt.length))
    var selectedAgentKind by rememberSaveable { mutableStateOf("") }
    var selectedRuntimeId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedPresentationWireValue by rememberSaveable {
        mutableStateOf(ThreadPresentationMode.Gui.wireValue)
    }
    var selectedWorktreePath by rememberSaveable { mutableStateOf("") }
    var configuration by remember { mutableStateOf(ThreadConfig()) }
    var configurationSelectionKey by remember { mutableStateOf<String?>(null) }
    var selectedSkill by remember { mutableStateOf<RichPromptSegment.Skill?>(null) }
    var queuedMentionSegments by rememberSaveable(stateSaver = promptSegmentsSaver) {
        mutableStateOf(emptyList<RichPromptSegment>())
    }
    var showingControls by remember { mutableStateOf(false) }
    var showingAddMenu by remember { mutableStateOf(false) }
    var showingWorktrees by remember { mutableStateOf(false) }
    var showingCommands by remember { mutableStateOf(false) }
    var createdWorktree by remember { mutableStateOf<HomeQuickComposeWorktree?>(null) }
    var failed by rememberSaveable { mutableStateOf(false) }
    var attachments by rememberSaveable(stateSaver = attachmentSaver) {
        mutableStateOf(emptyList<UploadedAttachment>())
    }
    var uploading by rememberSaveable { mutableStateOf(false) }
    var attachmentError by rememberSaveable { mutableStateOf<AttachmentUiError?>(null) }
    val controllerState by runtime.controller.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val focusRequester = remember { FocusRequester() }
    val keyboardController = LocalSoftwareKeyboardController.current
    val context = LocalContext.current
    val uploadUri: (android.net.Uri) -> Unit = { uri ->
        uploadAttachmentForThread(
            uri = uri, context = context, runtime = richChat, threadId = threadId, scope = scope,
            onStart = { uploading = true; attachmentError = null },
            onFinish = { uploading = false },
            onFailure = { attachmentError = it },
            onSuccess = { attachments += it },
        )
    }
    val attachmentLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) {
        it?.let(uploadUri)
    }
    val captureFromCamera = rememberCameraCapture(
        onCaptured = uploadUri,
        onUnavailable = { attachmentError = AttachmentUiError.CameraUnavailable },
    )
    val project = projects.firstOrNull { it.id == projectId } ?: projects.firstOrNull()
    val defaults = project?.let { HomeThreadListPresentation.launchDefaults(it, currentItems) }
    val availableModes = project?.let {
        homeQuickComposePresentationModes(it.location, state.hostReplay)
    }.orEmpty()
    val selectedMode = selectedPresentationWireValue.toPresentationMode()
    val normalizedMode = selectedMode.takeIf { it in availableModes }
        ?: availableModes.firstOrNull()
        ?: selectedMode
    val agents = project?.let {
        homeQuickComposeStatuses(it.location, state.hostReplay)
            .filter { status -> status.installed && (supportsPresentation(status, normalizedMode) || homeQuickComposeRuntimes(status).isNotEmpty()) }
            .distinctBy { status -> status.kind }
            .sortedBy { status -> status.label.lowercase() }
    }.orEmpty()
    val selectedAgent = agents.firstOrNull { it.kind == canonicalHomeQuickComposeKind(selectedAgentKind) }
        ?: agents.firstOrNull { it.kind == defaults?.agentKind }
        ?: agents.firstOrNull()
    val runtimeOptions = selectedAgent?.let(::homeQuickComposeRuntimes).orEmpty()
    val preferredRuntime = selectedRuntimeId
        ?: "sdk".takeIf { canonicalHomeQuickComposeKind(selectedAgentKind) != selectedAgentKind }
        ?: defaults?.takeIf { it.agentKind == selectedAgent?.kind }?.config?.runtimeVariant
    val selectedRuntime = runtimeOptions.firstOrNull { it.id == preferredRuntime }
        ?: runtimeOptions.firstOrNull { it.mode == normalizedMode }
        ?: runtimeOptions.firstOrNull()
    val effectiveMode = selectedRuntime?.mode ?: normalizedMode
    val runtimeVariant = if (runtimeOptions.isNotEmpty()) selectedRuntime?.variant
        else defaults?.takeIf { it.agentKind == selectedAgent?.kind }?.config?.runtimeVariant
    val selectedCatalog = selectedAgent?.let { status ->
        remember(status, effectiveMode, configuration.model, runtimeVariant, userHiddenModels) {
            HomeQuickComposeCatalog(status, effectiveMode, configuration.copy(runtimeVariant = runtimeVariant), userHiddenModels)
        }
    }
    val worktrees = project?.let { homeQuickComposeWorktrees(it.id, currentItems) }.orEmpty()
    val selectedWorktree = worktrees.firstOrNull { it.path == selectedWorktreePath }
        ?: createdWorktree?.takeIf { it.path == selectedWorktreePath }
    val currentBranch = currentItems
        .asSequence()
        .filter { it.project.id == project?.id }
        .maxByOrNull { it.thread.updatedAt }
        ?.thread
        ?.worktreeBranch
    val slashCommands = selectedCatalog?.slashCommands.orEmpty()
    val busy = controllerState.active != null
    val unresolvedGrokRuntime = selectedRuntimeId != null && runtimeOptions.none { it.id == selectedRuntimeId }
    val hasLaunchTarget = project != null &&
        (selectedAgent != null || defaults?.agentKind?.substringBefore(':')?.let { it != "grok" } == true)
    val mentionThreadsForSuggestions = remember(currentItems) { currentItems.map { it.thread } }
    val mentionSuggestions = rememberHomeQuickComposeMentionSuggestions(
        prompt = prompt,
        projectRuntime = projectRuntime,
        connectionId = connectionId,
        project = project,
        mentionThreads = mentionThreadsForSuggestions,
    )

    LaunchedEffect(project?.id, availableModes) {
        if (availableModes.isNotEmpty() && selectedPresentationWireValue !in availableModes.map {
                it.wireValue
            }) {
            selectedPresentationWireValue = availableModes.first().wireValue
        }
    }
    LaunchedEffect(project?.id) {
        selectedAgentKind = defaults?.agentKind.orEmpty()
        selectedRuntimeId = null
        selectedWorktreePath = ""
        createdWorktree = null
        selectedSkill = null
        queuedMentionSegments = queuedMentionSegments.filterNot { it is RichPromptSegment.Skill }
    }
    LaunchedEffect(project?.id, selectedAgent?.kind, effectiveMode, runtimeVariant) {
        val key = listOf(project?.id, selectedAgent?.kind ?: defaults?.agentKind, effectiveMode, runtimeVariant)
            .joinToString("|")
        if (configurationSelectionKey == key) return@LaunchedEffect
        val modelSeed = configuration.model
        val base = if (selectedAgent?.kind == defaults?.agentKind && defaults != null && defaults.config.runtimeVariant == runtimeVariant) {
            defaults.config
        } else {
                ThreadConfig(
                    model = selectedCatalog?.models
                    ?.firstOrNull { it.id != modelSeed }
                        ?.id
                        ?: modelSeed.ifBlank { "default" },
                    crew = configuration.crew,
                )
        }
        configuration = selectedAgent?.let {
            val runtimeConfig = base.copy(runtimeVariant = runtimeVariant)
            HomeQuickComposeCatalog(it, effectiveMode, runtimeConfig, userHiddenModels).normalize(runtimeConfig)
        } ?: base
        configurationSelectionKey = key
    }
    LaunchedEffect(project?.id) {
        if (project != null) {
            focusRequester.requestFocus()
            keyboardController?.show()
        }
    }

    val backModifier = rememberPredictiveBackModifier(onBack = onDismiss)
    val scrimInteraction = remember { MutableInteractionSource() }
    Box(Modifier.fillMaxSize().then(backModifier)) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.32f))
                .clickable(
                    interactionSource = scrimInteraction,
                    indication = null,
                    onClick = onDismiss,
                ),
        )
        val colors = PoracodeTheme.colors
        val paneTitleText = stringResource(R.string.home_new_thread)
        val sheetShape = if (centeredModal) RoundedCornerShape(PoracodeRadius.sheet)
        else RoundedCornerShape(topStart = PoracodeRadius.sheet, topEnd = PoracodeRadius.sheet)
        androidx.compose.material3.Surface(
            modifier = Modifier
                .align(if (centeredModal) Alignment.Center else Alignment.BottomCenter)
                .statusBarsPadding()
                .imePadding()
                .navigationBarsPadding()
                .then(if (centeredModal) Modifier.padding(horizontal = 24.dp, vertical = 16.dp).widthIn(max = 640.dp) else Modifier)
                .fillMaxWidth(),
            shape = sheetShape,
            color = colors.surface,
            shadowElevation = if (centeredModal) 8.dp else 12.dp,
        ) {
            Column(
                modifier = Modifier
                    .semantics { paneTitle = paneTitleText }
                    .verticalScroll(rememberScrollState()),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(1.dp)
                        .background(colors.hairline),
                )
                Column(
                    modifier = Modifier.padding(
                        horizontal = PoracodeMetrics.pageInline,
                        vertical = 8.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (hasLaunchTarget) {
                        val project = checkNotNull(project)
                        HomeQuickComposeChipRow(
                            project = project,
                            projects = projects,
                            agentOptions = homeQuickComposeAgentOptions(agents, normalizedMode),
                            selectedAgentKind = selectedAgent?.kind,
                            defaultAgentKind = defaults?.agentKind.orEmpty(),
                            onProjectSelected = {
                                projectId = it
                                selectedAgentKind = ""
                                configurationSelectionKey = null
                                failed = false
                            },
                            onAgentSelected = {
                                selectedAgentKind = it
                                selectedRuntimeId = null
                                configurationSelectionKey = null
                                selectedSkill = null
                                queuedMentionSegments = queuedMentionSegments.filterNot { it is RichPromptSegment.Skill }
                            },
                            onDismiss = onDismiss,
                            runtimes = runtimeOptions,
                            selectedRuntime = selectedRuntime,
                            onRuntimeSelected = {
                                selectedRuntimeId = it.id
                                selectedPresentationWireValue = it.mode.wireValue
                            },
                        )

                        val skillReference = RichChatSkillReference.atCaret(
                            prompt, inputValue.selection.start, inputValue.selection.end,
                        )
                        val skillSuggestions = if (skillReference == null) emptyList() else slashCommands
                            .mapNotNull { command ->
                                command.skill?.takeIf { it.name.contains(skillReference.query, ignoreCase = true) }
                                    ?.let { skill ->
                                        RichChatSlashCommandOption(command.id, skill.name, command.label, command.description, command.argumentHint, skill)
                                    }
                            }.take(6)
                        val modelSummary = selectedCatalog?.let { catalog ->
                            buildList {
                                catalog.modelLabel(configuration.model)
                                    .takeIf { it.isNotBlank() }?.let(::add)
                                catalog.displayEffort(configuration)?.let { effort ->
                                    catalog.effortLabel(configuration.model, effort)
                                        .takeIf { it.isNotBlank() }?.let(::add)
                                }
                            }.joinToString(" · ")
                        }?.ifBlank { null }
                            ?: configuration.model.ifBlank { "default" }
                        HomeQuickComposeInputCard(
                            inputValue = inputValue,
                            onPromptEdit = {
                                editorValue = it
                                prompt = it.text
                                failed = false
                                selectedSkill = selectedSkill?.takeIf { skill ->
                                    it.text.contains(skill.invocation)
                                }
                            },
                            focusRequester = focusRequester,
                            skillSuggestions = skillSuggestions,
                            onSkillSelect = { option ->
                                val reference = skillReference ?: return@HomeQuickComposeInputCard
                                option.skill?.let { skill ->
                                    if (queuedMentionSegments.none { it == skill }) queuedMentionSegments += skill
                                }
                                prompt = reference.removingToken(prompt)
                                editorValue = TextFieldValue(prompt, TextRange(reference.start))
                            },
                            mentionSuggestions = mentionSuggestions,
                            onMentionSelect = { option ->
                                option.mcpConfigKey?.let {
                                    configuration = RichChatMentionCatalog.enableMcp(it, configuration)
                                }
                                if (queuedMentionSegments.none { it == option.segment }) {
                                    queuedMentionSegments = queuedMentionSegments + option.segment
                                }
                                prompt = RichChatMentionCatalog.consumeTrailingMention(prompt)
                            },
                            queuedMentionSegments = queuedMentionSegments,
                            onRemoveMentionSegment = {
                                queuedMentionSegments = queuedMentionSegments - it
                            },
                            attachments = attachments,
                            onRemoveAttachment = { attachments -= it },
                            selectedSkill = selectedSkill,
                            modelSummary = modelSummary,
                            providerLabel = selectedAgent?.let { homeQuickComposeAgentLabel(it, normalizedMode) }
                                ?: defaults?.agentKind.orEmpty(),
                            controlsEnabled = selectedCatalog != null && state.canSessionOperate,
                            onOpenControls = { showingControls = true },
                            canOperate = state.canSessionOperate,
                            busy = busy,
                            uploading = uploading,
                            canStart = (prompt.isNotBlank() || queuedMentionSegments.isNotEmpty() ||
                                attachments.isNotEmpty()) && !busy && !uploading &&
                                state.canSessionOperate && !unresolvedGrokRuntime,
                            onOpenAddMenu = { showingAddMenu = true },
                            onStart = {
                                launchHomeQuickCompose(
                                    scope = scope,
                                    runtime = runtime,
                                    project = project,
                                    threadId = threadId,
                                    defaults = defaults,
                                    selectedAgent = selectedAgent,
                                    catalog = selectedCatalog,
                                    configuration = configuration.copy(runtimeVariant = runtimeVariant),
                                    prompt = prompt,
                                    presentationMode = effectiveMode,
                                    worktree = selectedWorktree,
                                    skill = selectedSkill,
                                    mentionSegments = queuedMentionSegments,
                                    attachments = attachments,
                                    onFailure = { failed = true },
                                    onStarted = {
                                        onDismiss()
                                        onStarted(it)
                                    },
                                )
                            },
                        )
                        HomeQuickComposeBranchRow(
                            worktreeBranch = selectedWorktree?.branch,
                            showCommands = slashCommands.isNotEmpty(),
                            onPickWorktree = { showingWorktrees = true },
                            onOpenCommands = { showingCommands = true },
                        )
                        HomeQuickComposeErrors(
                            failed, attachmentError,
                            if (ThreadLifecycleUiLogic.runtimeSelectionUnsupported(controllerState.failure))
                                R.string.thread_lifecycle_runtime_unsupported else R.string.home_new_thread_failed,
                        )
                    } else {
                        Box(Modifier.padding(18.dp)) { HomeQuickComposeUnavailable(onDismiss) }
                    }
                }
            }
        }
    }

    HomeQuickComposeAddSheet(
        showing = showingAddMenu,
        canOperate = state.canSessionOperate,
        uploading = uploading,
        onDismiss = { showingAddMenu = false },
        onAttach = {
            showingAddMenu = false
            attachmentLauncher.launch(arrayOf("*/*"))
        },
        onCamera = {
            showingAddMenu = false
            captureFromCamera()
        },
    )

    HomeQuickComposeSheetHost(
        showControls = showingControls,
        showWorktrees = showingWorktrees,
        showCommands = showingCommands,
        catalog = selectedCatalog,
        configuration = configuration,
        availableModes = availableModes,
        selectedMode = effectiveMode,
        onModeSelected = {
            selectedRuntimeId = runtimeOptions.firstOrNull { option -> option.mode.wireValue == it }?.id
            selectedPresentationWireValue = it
            configurationSelectionKey = null
            selectedSkill = null
            queuedMentionSegments = queuedMentionSegments.filterNot { it is RichPromptSegment.Skill }
        },
        worktrees = (worktrees + listOfNotNull(createdWorktree)).distinctBy { it.path },
        currentBranch = currentBranch,
        selectedWorktree = selectedWorktree,
        project = project,
        connectionId = connectionId,
        projectRuntime = projectRuntime,
        slashCommands = slashCommands,
        enabled = state.canSessionOperate && !busy,
        onDismissControls = { showingControls = false },
        onDismissWorktrees = { showingWorktrees = false },
        onDismissCommands = { showingCommands = false },
        onSaveConfiguration = {
            configuration = it
            showingControls = false
        },
        onSelectWorktree = {
            selectedWorktreePath = it.path.orEmpty()
            showingWorktrees = false
        },
        onWorktreeFailure = { failed = true },
        onWorktreeCreated = {
            createdWorktree = it
            selectedWorktreePath = it.path.orEmpty()
        },
        onCommandSelected = { command ->
            prompt = if (prompt.isBlank()) {
                "${command.invocation} "
            } else {
                "${prompt.trimEnd()} ${command.invocation} "
            }
            selectedSkill = command.skill
            showingCommands = false
            failed = false
        },
    )
}

private fun String.toPresentationMode(): ThreadPresentationMode = when (this) {
    ThreadPresentationMode.Terminal.wireValue -> ThreadPresentationMode.Terminal
    else -> ThreadPresentationMode.Gui
}
