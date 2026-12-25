package com.poracode.app.ui.home

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.chat.RichPromptSegment
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostPresentation
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.threads.ThreadSessionRuntime
import com.poracode.app.ui.components.LocalShowAllPermissionModes
import com.poracode.app.ui.components.rememberCameraCapture
import com.poracode.app.ui.richchat.AttachmentUiError
import com.poracode.app.ui.richchat.RichChatMentionCatalog
import com.poracode.app.ui.richchat.UploadedAttachment
import com.poracode.app.ui.richchat.attachmentSaver
import com.poracode.app.ui.richchat.promptSegmentsSaver
import com.poracode.app.ui.richchat.uploadAttachmentForThread
import com.poracode.app.ui.thread.ThreadLifecycleUiLogic
import com.poracode.app.ui.voice.VoiceDictationSheet
import java.util.UUID
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

@Composable
internal fun HomeQuickComposeOverlay(
    state: AppSession.UiState,
    userHiddenModels: JsonObject? = null,
    threads: List<HostPresentation.UnifiedThreadItem>,
    runtime: ThreadSessionRuntime,
    richChat: RichChatSessionRuntime,
    projectRuntime: ProjectSessionRuntime,
    excludedProjectIds: Map<String, Set<String>>,
    initialProjectId: String? = null,
    initialWorktreePath: String? = null,
    initialPrompt: String = "",
    autoSubmitOnOpen: Boolean = false,
    onPromptDraftChange: (String) -> Unit = {},
    availableMcpServers: List<Pair<String, Boolean>> = emptyList(),
    voiceLanguageTag: String? = null,
    centeredModal: Boolean = false,
    onDismiss: () -> Unit,
    onStarted: (String) -> Unit,
) {
    val showAllPermissionModes = LocalShowAllPermissionModes.current
    val connectionId = state.hostCatalog.selectedConnectionId
    val currentItems = remember(threads, connectionId) {
        threads.filter { it.connectionId == connectionId }
    }
    val projects = remember(
        state.snapshot?.projects, connectionId, currentItems, excludedProjectIds, state.hostReplay,
    ) {
        val excluded = excludedProjectIds[connectionId?.value].orEmpty()
        state.snapshot?.projects.orEmpty()
            .filter { it.disabled != true && it.id !in excluded }
            .filter { project ->
                HomeThreadListPresentation.launchDefaults(project, currentItems) != null ||
                    homeQuickComposeStatuses(project.location, state.hostReplay).any { it.installed }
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
    var lastSyncedProjectId by rememberSaveable { mutableStateOf<String?>(null) }
    val threadId = rememberSaveable { UUID.randomUUID().toString().lowercase() }
    var prompt by rememberSaveable { mutableStateOf(initialPrompt) }
    var editorValue by remember { mutableStateOf(TextFieldValue(initialPrompt, TextRange(initialPrompt.length))) }
    val inputValue = if (editorValue.text == prompt) editorValue else TextFieldValue(prompt, TextRange(prompt.length))
    var selectedAgentKind by rememberSaveable { mutableStateOf("") }
    var selectedRuntimeId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedPresentationWireValue by rememberSaveable { mutableStateOf(ThreadPresentationMode.Gui.wireValue) }
    var selectedWorktreePath by rememberSaveable(initialWorktreePath) { mutableStateOf(initialWorktreePath.orEmpty()) }
    var configuration by rememberSaveable(stateSaver = ThreadConfigSaver) { mutableStateOf(ThreadConfig()) }
    var configurationSelectionKey by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedSkill by remember { mutableStateOf<RichPromptSegment.Skill?>(null) }
    var queuedMentionSegments by rememberSaveable(stateSaver = promptSegmentsSaver) { mutableStateOf(emptyList<RichPromptSegment>()) }
    var showingControls by rememberSaveable { mutableStateOf(false) }
    var showingAddMenu by rememberSaveable { mutableStateOf(false) }
    var showingVoice by rememberSaveable { mutableStateOf(false) }
    var showingWorktrees by rememberSaveable { mutableStateOf(false) }
    var showingCommands by rememberSaveable { mutableStateOf(false) }
    var autoSubmitted by rememberSaveable { mutableStateOf(false) }
    var createdWorktree by remember { mutableStateOf<HomeQuickComposeWorktree?>(null) }
    var failed by rememberSaveable { mutableStateOf(false) }
    var attachments by rememberSaveable(stateSaver = attachmentSaver) { mutableStateOf(emptyList<UploadedAttachment>()) }
    var pendingUploads by remember { mutableIntStateOf(0) }
    val uploading = pendingUploads > 0
    var attachmentError by rememberSaveable { mutableStateOf<AttachmentUiError?>(null) }
    val controllerState by runtime.controller.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val focusRequester = remember { FocusRequester() }
    val keyboardController = LocalSoftwareKeyboardController.current
    val context = LocalContext.current
    val uploadUri: (android.net.Uri) -> Unit = { uri ->
        uploadAttachmentForThread(
            uri = uri, context = context, runtime = richChat, threadId = threadId, scope = scope,
            onStart = { pendingUploads += 1; attachmentError = null },
            onFinish = { pendingUploads -= 1 },
            onFailure = { attachmentError = it },
            onSuccess = { attachments += it },
        )
    }
    val attachmentLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { it?.let(uploadUri) }
    val photoLauncher = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { it?.let(uploadUri) }
    val captureFromCamera = rememberCameraCapture(
        onCaptured = uploadUri,
        onUnavailable = { attachmentError = AttachmentUiError.CameraUnavailable },
    )
    val project = projects.firstOrNull { it.id == projectId } ?: projects.firstOrNull()
    val defaults = project?.let { HomeThreadListPresentation.launchDefaults(it, currentItems) }
    val availableModes = project?.let { homeQuickComposePresentationModes(it.location, state.hostReplay) }.orEmpty()
    val selectedMode = selectedPresentationWireValue.toPresentationMode()
    val normalizedMode = selectedMode.takeIf { it in availableModes } ?: availableModes.firstOrNull() ?: selectedMode
    val agents = project?.let {
        homeQuickComposeStatuses(it.location, state.hostReplay)
            .filter { status -> status.installed && (supportsPresentation(status, normalizedMode) || homeQuickComposeRuntimes(status).isNotEmpty()) }
            .distinctBy { status -> status.kind }
            .sortedBy { status -> status.label.lowercase() }
    }.orEmpty()
    val canonicalSelectedKind = canonicalHomeQuickComposeKind(selectedAgentKind, agents)
    val canonicalDefaultKind = defaults?.agentKind?.let { canonicalHomeQuickComposeKind(it, agents) }
    val selectedAgent = agents.firstOrNull { it.kind == canonicalSelectedKind }
        ?: agents.firstOrNull { it.kind == canonicalDefaultKind }
        ?: agents.firstOrNull()
    val runtimeOptions = selectedAgent?.let(::homeQuickComposeRuntimes).orEmpty()
    val preferredRuntime = selectedRuntimeId
        ?: "sdk".takeIf { canonicalSelectedKind != selectedAgentKind }
        ?: defaults?.takeIf { canonicalDefaultKind == selectedAgent?.kind }?.config?.runtimeVariant
    val selectedRuntime = runtimeOptions.firstOrNull { it.id == preferredRuntime }
        ?: runtimeOptions.firstOrNull { it.mode == normalizedMode }
        ?: runtimeOptions.firstOrNull()
    val effectiveMode = selectedRuntime?.mode ?: normalizedMode
    val runtimeVariant = if (runtimeOptions.isNotEmpty()) selectedRuntime?.variant
    else defaults?.takeIf { canonicalDefaultKind == selectedAgent?.kind }?.config?.runtimeVariant
    val selectedCatalog = selectedAgent?.let { status ->
        remember(status, effectiveMode, configuration.model, runtimeVariant, userHiddenModels, showAllPermissionModes) {
            HomeQuickComposeCatalog(status, effectiveMode, configuration.copy(runtimeVariant = runtimeVariant), userHiddenModels, showAllPermissionModes)
        }
    }
    val worktrees = project?.let { homeQuickComposeWorktrees(it.id, currentItems) }.orEmpty()
    val selectedWorktree = worktrees.firstOrNull { it.path == selectedWorktreePath }
        ?: createdWorktree?.takeIf { it.path == selectedWorktreePath }
    val currentBranch = currentItems.asSequence().filter { it.project.id == project?.id }
        .maxByOrNull { it.thread.updatedAt }?.thread?.worktreeBranch
    val slashCommands = selectedCatalog?.slashCommands.orEmpty()
    val repositories = rememberHomeComposerRepositories(connectionId, project?.id, project?.worktreeBaseBranch)
    val busy = controllerState.active != null || repositories.state.isPreparing
    // Closing the composer now would leave new worktrees without a thread.
    val dismiss = { if (!repositories.state.isPreparing) onDismiss() }
    val unresolvedRuntime = selectedRuntimeId != null && runtimeOptions.none { it.id == selectedRuntimeId }
    val hasLaunchTarget = project != null && (selectedAgent != null || (defaults != null && runtimeOptions.isEmpty()))
    val mentionThreadsForSuggestions = remember(currentItems) { currentItems.map { it.thread } }
    val mentionSuggestions = rememberHomeQuickComposeMentionSuggestions(
        prompt = prompt, projectRuntime = projectRuntime, connectionId = connectionId,
        project = project, mentionThreads = mentionThreadsForSuggestions,
    )

    LaunchedEffect(project?.id, availableModes) {
        if (availableModes.isNotEmpty() && selectedPresentationWireValue !in availableModes.map { it.wireValue }) {
            selectedPresentationWireValue = availableModes.first().wireValue
        }
    }
    LaunchedEffect(project?.id) {
        val currentId = project?.id
        if (currentId != lastSyncedProjectId) {
            lastSyncedProjectId = currentId
            selectedAgentKind = defaults?.agentKind.orEmpty()
            selectedRuntimeId = null
            if (initialWorktreePath.isNullOrBlank()) selectedWorktreePath = ""
            createdWorktree = null
            selectedSkill = null
            queuedMentionSegments = queuedMentionSegments.filterNot { it is RichPromptSegment.Skill }
        }
    }
    LaunchedEffect(project?.id, selectedAgent?.kind, effectiveMode, runtimeVariant) {
        val key = listOf(project?.id, selectedAgent?.kind ?: defaults?.agentKind, effectiveMode, runtimeVariant).joinToString("|")
        if (configurationSelectionKey == key) return@LaunchedEffect
        val modelSeed = configuration.model
        val base = if (selectedAgent?.kind == canonicalDefaultKind && defaults != null && defaults.config.runtimeVariant == runtimeVariant) {
            defaults.config
        } else {
            ThreadConfig(
                model = selectedCatalog?.models?.firstOrNull { it.id != modelSeed }?.id ?: modelSeed.ifBlank { "default" },
                crew = configuration.crew,
            )
        }
        configuration = selectedAgent?.let {
            val runtimeConfig = base.copy(runtimeVariant = runtimeVariant)
            HomeQuickComposeCatalog(it, effectiveMode, runtimeConfig, userHiddenModels, showAllPermissionModes).withDefaults(runtimeConfig)
        } ?: base
        configurationSelectionKey = key
    }
    LaunchedEffect(prompt) { onPromptDraftChange(prompt) }
    val canStartNow = (prompt.isNotBlank() || queuedMentionSegments.isNotEmpty() || attachments.isNotEmpty()) &&
        !busy && !uploading && state.canSessionOperate && !unresolvedRuntime
    val start: (RemoteProject) -> Unit = { target ->
        failed = false
        scope.launch {
            repositories.prepare(selectedWorktree) { worktree ->
                launchHomeQuickCompose(
                    scope = scope, runtime = runtime, project = target, threadId = threadId,
                    defaults = defaults, selectedAgent = selectedAgent, catalog = selectedCatalog,
                    configuration = configuration.copy(runtimeVariant = runtimeVariant), prompt = prompt,
                    presentationMode = effectiveMode, worktree = worktree, skill = selectedSkill,
                    mentionSegments = queuedMentionSegments, attachments = attachments,
                    onFailure = { failed = true },
                    onStarted = {
                        repositories.reset()
                        onPromptDraftChange("")
                        onDismiss()
                        onStarted(it)
                    },
                )
            }
        }
    }
    LaunchedEffect(autoSubmitOnOpen, hasLaunchTarget, canStartNow) {
        if (autoSubmitOnOpen && !autoSubmitted && hasLaunchTarget && canStartNow && project != null) {
            autoSubmitted = true
            start(project)
        }
    }
    LaunchedEffect(project?.id) {
        if (project != null && !autoSubmitOnOpen) {
            focusRequester.requestFocus()
            keyboardController?.show()
        }
    }

    HomeQuickComposeSheetShell(centeredModal = centeredModal, onDismiss = dismiss) {
        if (hasLaunchTarget) {
            val activeProject = checkNotNull(project)
            HomeQuickComposeChipRow(
                project = activeProject, projects = projects,
                agentOptions = homeQuickComposeAgentOptions(agents, normalizedMode),
                selectedAgentKind = selectedAgent?.kind, defaultAgentKind = defaults?.agentKind.orEmpty(),
                onProjectSelected = { projectId = it; selectedAgentKind = ""; configurationSelectionKey = null; failed = false },
                onAgentSelected = {
                    selectedAgentKind = it; selectedRuntimeId = null; configurationSelectionKey = null
                    selectedSkill = null; queuedMentionSegments = queuedMentionSegments.filterNot { seg -> seg is RichPromptSegment.Skill }
                },
                onDismiss = dismiss, runtimes = runtimeOptions, selectedRuntime = selectedRuntime,
                onRuntimeSelected = { selectedRuntimeId = it.id; selectedPresentationWireValue = it.mode.wireValue },
            )
            val (skillReference, skillSuggestions) = resolveQuickComposeSkillSuggestions(
                prompt, inputValue.selection.start, inputValue.selection.end, slashCommands,
            )
            HomeQuickComposeInputCard(
                inputValue = inputValue,
                onPromptEdit = {
                    editorValue = it; prompt = it.text; failed = false
                    selectedSkill = selectedSkill?.takeIf { skill -> it.text.contains(skill.invocation) }
                },
                focusRequester = focusRequester, skillSuggestions = skillSuggestions,
                onSkillSelect = { option ->
                    val reference = skillReference ?: return@HomeQuickComposeInputCard
                    option.skill?.let { skill -> if (queuedMentionSegments.none { it == skill }) queuedMentionSegments += skill }
                    prompt = reference.removingToken(prompt)
                    editorValue = TextFieldValue(prompt, TextRange(reference.start))
                },
                mentionSuggestions = mentionSuggestions,
                onMentionSelect = { option ->
                    option.mcpConfigKey?.let { configuration = RichChatMentionCatalog.enableMcp(it, configuration) }
                    if (queuedMentionSegments.none { it == option.segment }) queuedMentionSegments = queuedMentionSegments + option.segment
                    prompt = RichChatMentionCatalog.consumeTrailingMention(prompt)
                },
                queuedMentionSegments = queuedMentionSegments,
                onRemoveMentionSegment = { queuedMentionSegments = queuedMentionSegments - it },
                attachments = attachments, onRemoveAttachment = { attachments -= it },
                selectedSkill = selectedSkill,
                onClearSelectedSkill = {
                    selectedSkill?.let { skill ->
                        val cleaned = prompt
                            .replace(skill.invocation, "")
                            .replace(Regex("\\s{2,}"), " ")
                            .trimStart()
                        prompt = cleaned
                        editorValue = TextFieldValue(cleaned, TextRange(cleaned.length))
                    }
                    selectedSkill = null
                },
                modelSummary = resolveQuickComposeModelSummary(selectedCatalog, configuration),
                providerLabel = selectedAgent?.let { homeQuickComposeAgentLabel(it, normalizedMode) } ?: defaults?.agentKind.orEmpty(),
                controlsEnabled = selectedCatalog != null && state.canSessionOperate,
                onOpenControls = { showingControls = true }, canOperate = state.canSessionOperate,
                busy = busy, uploading = uploading,
                canStart = canStartNow,
                onOpenAddMenu = { showingAddMenu = true },
                onOpenVoice = { showingVoice = true },
                onStart = {
                    start(activeProject)
                },
            )
            val showsRepositories = repositories.offersRepositories && selectedWorktree?.path == null
            if (selectedWorktree?.path == null) {
                HomeQuickComposeRepositoryRow(
                    repositories = repositories, canStart = canStartNow,
                    onPickMode = { showingWorktrees = true }, onRetry = { start(activeProject) },
                )
            }
            HomeQuickComposeBranchRow(
                worktreeBranch = selectedWorktree?.branch, showCommands = slashCommands.isNotEmpty(),
                showBranch = !showsRepositories,
                onPickWorktree = { showingWorktrees = true }, onOpenCommands = { showingCommands = true },
            )
            HomeQuickComposeErrors(
                failed, attachmentError,
                if (ThreadLifecycleUiLogic.runtimeSelectionUnsupported(controllerState.failure)) {
                    R.string.thread_lifecycle_runtime_unsupported
                } else {
                    R.string.home_new_thread_failed
                },
            )
        } else {
            Box(Modifier.padding(18.dp)) { HomeQuickComposeUnavailable(onDismiss) }
        }
    }

    HomeQuickComposeAddSheet(
        showing = showingAddMenu,
        canOperate = state.canSessionOperate,
        onDismiss = { showingAddMenu = false },
        onPhoto = { showingAddMenu = false; photoLauncher.launch("image/*") },
        onAttach = { showingAddMenu = false; attachmentLauncher.launch(arrayOf("*/*")) },
        onCamera = { showingAddMenu = false; captureFromCamera() },
        showSkills = slashCommands.isNotEmpty(),
        onOpenSkills = { showingAddMenu = false; showingCommands = true },
        worktreeLabel = selectedWorktree?.branch ?: currentBranch,
        onOpenWorktree = { showingAddMenu = false; showingWorktrees = true },
        modeLabel = if (availableModes.size > 1) {
            androidx.compose.ui.res.stringResource(
                if (effectiveMode == ThreadPresentationMode.Terminal) {
                    R.string.home_quick_compose_terminal
                } else {
                    R.string.home_quick_compose_chat
                },
            )
        } else {
            null
        },
        onToggleMode = if (availableModes.size > 1) {
            {
                showingAddMenu = false
                val nextMode = if (effectiveMode == ThreadPresentationMode.Terminal) {
                    ThreadPresentationMode.Gui
                } else {
                    ThreadPresentationMode.Terminal
                }
                selectedRuntimeId = runtimeOptions.firstOrNull { option -> option.mode == nextMode }?.id
                selectedPresentationWireValue = nextMode.wireValue
                configurationSelectionKey = null
                selectedSkill = null
                queuedMentionSegments = queuedMentionSegments.filterNot { seg -> seg is RichPromptSegment.Skill }
            }
        } else {
            null
        },
    )
    if (showingVoice) {
        VoiceDictationSheet(
            languageTag = voiceLanguageTag,
            onInsertTranscript = { spoken ->
                val cleaned = spoken.trim()
                if (cleaned.isNotEmpty()) {
                    val next = if (prompt.isBlank()) cleaned else "${prompt.trimEnd()} $cleaned"
                    prompt = next
                    editorValue = TextFieldValue(next, TextRange(next.length))
                    failed = false
                }
            },
            onDismiss = { showingVoice = false },
        )
    }
    if (showingWorktrees && repositories.offersRepositories) {
        HomeQuickComposeModeSheet(
            repositories = repositories, worktrees = worktrees, selected = selectedWorktree,
            onSelectMode = {
                repositories.setMode(it)
                selectedWorktreePath = ""
                showingWorktrees = false
            },
            onSelectWorktree = { selectedWorktreePath = it.path.orEmpty(); showingWorktrees = false },
            onDismiss = { showingWorktrees = false },
        )
    }
    HomeQuickComposeSheetHost(
        showControls = showingControls, showWorktrees = showingWorktrees && !repositories.offersRepositories, showCommands = showingCommands,
        catalog = selectedCatalog, configuration = configuration, availableModes = availableModes,
        selectedMode = effectiveMode,
        availableMcpServers = availableMcpServers,
        onModeSelected = {
            selectedRuntimeId = runtimeOptions.firstOrNull { option -> option.mode.wireValue == it }?.id
            selectedPresentationWireValue = it; configurationSelectionKey = null
            selectedSkill = null; queuedMentionSegments = queuedMentionSegments.filterNot { seg -> seg is RichPromptSegment.Skill }
        },
        worktrees = (worktrees + listOfNotNull(createdWorktree)).distinctBy { it.path },
        currentBranch = currentBranch, selectedWorktree = selectedWorktree, project = project,
        connectionId = connectionId, projectRuntime = projectRuntime, slashCommands = slashCommands,
        enabled = state.canSessionOperate && !busy,
        onDismissControls = { showingControls = false }, onDismissWorktrees = { showingWorktrees = false },
        onDismissCommands = { showingCommands = false },
        onSaveConfiguration = { configuration = it; showingControls = false },
        onSelectWorktree = { selectedWorktreePath = it.path.orEmpty(); showingWorktrees = false },
        onWorktreeFailure = { failed = true },
        onWorktreeCreated = { createdWorktree = it; selectedWorktreePath = it.path.orEmpty() },
        onCommandSelected = { command ->
            prompt = if (prompt.isBlank()) "${command.invocation} " else "${prompt.trimEnd()} ${command.invocation} "
            selectedSkill = command.skill; showingCommands = false; failed = false
        },
        allowsWorktreeCreation = repositories::allowsSingleWorktree,
    )
}
