package com.poracode.app.ui.richchat

import com.poracode.app.ui.thread.ThreadLifecycleUiLogic
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichHandoffSummary
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadCommandId
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.session.threads.ThreadOperationResult
import com.poracode.app.ui.components.LocalShowAllPermissionModes
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.home.HomeQuickComposeCatalog
import com.poracode.app.ui.home.homeQuickComposeRuntimes
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.UUID
import kotlinx.coroutines.launch

internal fun handoffRuntimes(thread: RemoteThread, agent: AgentStatusEntry) =
    homeQuickComposeRuntimes(agent).filter {
        it.id != handoffSourceRuntime(thread) || agent.kind != thread.agentKind
    }

private fun handoffSourceRuntime(thread: RemoteThread): String = when {
    thread.presentationMode == "terminal" -> "cli"
    thread.sessionRef?.providerSessionId?.startsWith("sdk:") == true -> "sdk"
    else -> thread.config.runtimeVariant ?: "acp"
}

internal fun isHandoffCandidate(thread: RemoteThread, agent: AgentStatusEntry): Boolean =
    agent.installed && when {
        agent.kind == thread.agentKind || agent.raw["runtimeVariants"] != null ->
            handoffRuntimes(thread, agent).isNotEmpty()
        else -> true
    }

/**
 * "Continue in another provider" sheet, mirroring iOS: pick Fork (both
 * threads grouped, source untouched) or Move (source marked done), choose the
 * target provider, and send the transferred transcript context plus the next
 * instruction as the new thread's first prompt.
 */
@Composable
internal fun RichChatHandoffSheet(
    thread: RemoteThread,
    agents: List<AgentStatusEntry>,
    summary: String?,
    controller: ThreadLifecycleController,
    onDismiss: () -> Unit,
    onOpenThread: (String) -> Unit,
) {
    val showAllPermissionModes = LocalShowAllPermissionModes.current
    val userHiddenModels = com.poracode.app.ui.components.LocalUserHiddenModels.current
    val colors = PoracodeTheme.colors
    val scope = rememberCoroutineScope()
    val candidates = agents.filter { isHandoffCandidate(thread, it) }
        .distinctBy { it.kind }
    var forkMode by rememberSaveable(thread.id) { mutableStateOf(true) }
    var selectedKind by rememberSaveable(thread.id) {
        mutableStateOf(candidates.firstOrNull()?.kind.orEmpty())
    }
    var runtimeId by rememberSaveable(thread.id, selectedKind) { mutableStateOf<String?>(null) }
    val sourceMode = if (thread.presentationMode == "terminal") ThreadPresentationMode.Terminal
        else ThreadPresentationMode.Gui
    val target = candidates.firstOrNull { it.kind == selectedKind }
    val runtimes = target?.let { handoffRuntimes(thread, it) }.orEmpty()
    val runtime = runtimes.firstOrNull { it.id == runtimeId }
        ?: runtimes.firstOrNull { it.mode == sourceMode }
        ?: runtimes.firstOrNull()
    val mode = runtime?.mode ?: sourceMode
    // Blank means "no note": the hint is a placeholder, and the host-hidden default is sent instead.
    var instruction by rememberSaveable(thread.id) { mutableStateOf("") }
    var busy by rememberSaveable(thread.id) { mutableStateOf(false) }
    var failureMessage by rememberSaveable(thread.id) { mutableStateOf<Int?>(null) }

    PoracodeSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        title = stringResource(R.string.thread_lifecycle_continue_in),
    ) {
        Column(
            Modifier
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            PoracodeSegmentedControl(
                options = listOf(
                    stringResource(R.string.rich_chat_handoff_fork),
                    stringResource(R.string.thread_lifecycle_move_confirm),
                ),
                selectedIndex = if (forkMode) 0 else 1,
                onSelect = { forkMode = it == 0 },
            )
            candidates.forEach { agent ->
                PoracodeListRow(
                    onClick = { selectedKind = agent.kind },
                    onClickLabel = agent.label,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                ) {
                    Text(
                        agent.label,
                        Modifier.weight(1f),
                        style = PoracodeTextStyles.rowTitle,
                        color = colors.foreground,
                        maxLines = 1,
                    )
                    if (agent.kind == selectedKind) {
                        Icon(
                            PoracodeIcons.Check,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                            tint = colors.foreground,
                        )
                    }
                }
            }
            if (runtimes.size > 1 && runtime != null) {
                PoracodeSegmentedControl(
                    options = runtimes.map { it.id.uppercase() },
                    selectedIndex = runtimes.indexOf(runtime),
                    onSelect = { runtimeId = runtimes[it].id },
                )
            }
            PoracodeTextField(
                value = instruction,
                onValueChange = { instruction = it },
                enabled = !busy,
                placeholder = { Text(stringResource(R.string.rich_chat_handoff_prompt)) },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp)
                    .height(96.dp),
            )
            failureMessage?.let { message ->
                PoracodeStatusBanner(
                    message = stringResource(message),
                    tone = PoracodeBannerTone.Danger,
                    modifier = Modifier.padding(vertical = 4.dp),
                )
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp, bottom = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onDismiss, enabled = !busy) {
                    Text(stringResource(R.string.rich_chat_cancel))
                }
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_handoff_switch),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = !busy && target != null &&
                        (runtimeId == null || runtime?.id == runtimeId),
                    onClick = {
                        busy = true
                        failureMessage = null
                        scope.launch {
                            val newThreadId = UUID.randomUUID().toString()
                            val groupId = if (forkMode) {
                                UUID.randomUUID().toString().lowercase()
                            } else {
                                null
                            }
                            val launchPrompt = RichHandoffSummary.launchPrompt(
                                thread.agentKind,
                                summary,
                                instruction,
                            )
                            val seed = ThreadConfig(runtimeVariant = runtime?.variant)
                            val config = if (target != null) {
                                HomeQuickComposeCatalog(
                                    target,
                                    mode,
                                    seed,
                                    userHiddenModels = userHiddenModels,
                                    showAllPermissionModes = showAllPermissionModes,
                                ).normalize(seed)
                            } else seed
                            val started = controller.execute(
                                ThreadLifecycleCommand.Start(
                                    threadId = newThreadId,
                                    projectId = thread.projectId,
                                    agentKind = selectedKind,
                                    config = config,
                                    prompt = launchPrompt.prompt,
                                    automaticPrompt = launchPrompt.automatic,
                                    commandId = ThreadCommandId(UUID.randomUUID().toString()),
                                    title = thread.title,
                                    presentationMode = mode,
                                    worktreePath = thread.worktreePath,
                                    worktreeBranch = thread.worktreeBranch,
                                    focus = true,
                                    groupId = groupId,
                                    groupName = if (forkMode) thread.title else null,
                                ),
                            )
                            if (started !is ThreadOperationResult.Success) {
                                busy = false
                                failureMessage = (started as? ThreadOperationResult.Failed)?.failure
                                    ?.let(ThreadLifecycleUiLogic::failureMessage)
                                    ?: R.string.thread_lifecycle_failure_generic
                                return@launch
                            }
                            if (forkMode) {
                                if (groupId != null) {
                                    controller.execute(
                                        ThreadLifecycleCommand.SetGroup(
                                            threadId = thread.id,
                                            groupId = groupId,
                                            groupName = thread.title,
                                        ),
                                    )
                                }
                            } else {
                                controller.execute(
                                    ThreadLifecycleCommand.SetDone(thread.id, done = true),
                                )
                            }
                            busy = false
                            onDismiss()
                            onOpenThread(newThreadId)
                        }
                    },
                )
            }
        }
    }
}
