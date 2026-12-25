package com.poracode.app.ui.terminal

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.terminal.TerminalConnectionPhase
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons
import java.util.UUID
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectTerminalScreen(
    runtime: RichChatSessionRuntime,
    canOperate: Boolean,
    projectName: String?,
    projectLocation: ProjectLocation?,
    activationKey: String?,
    initialCommand: String? = null,
    terminalTextSizeSp: Int = 13,
    onBack: () -> Unit,
    embeddedInInspector: Boolean = false,
) {
    val scope = rememberCoroutineScope()
    var tabState by rememberSaveable(activationKey, stateSaver = TerminalMultiTabState.Saver) {
        mutableStateOf(TerminalMultiTabState.initial(firstId = UUID.randomUUID().toString()))
    }
    var switchingTab by remember { mutableStateOf(false) }
    val activeTab = tabState.activeTab
    val activeAlreadyStarted = activeTab.id in tabState.startedTabIds
    val tabActivationKey = if (activeAlreadyStarted) null else activationKey?.let { "$it:${activeTab.id}" }

    val initialTerminalLease = remember(tabActivationKey, initialCommand) {
        runtime.terminal.state.value.lease
    }
    val terminalState by runtime.terminal.state.collectAsStateWithLifecycle()
    LaunchedEffect(terminalState.lease?.terminalId) {
        val id = terminalState.lease?.terminalId ?: return@LaunchedEffect
        if (id !in tabState.startedTabIds) {
            tabState = tabState.markStarted(id)
        }
    }
    var initialCommandSent by remember(activationKey, initialCommand) { mutableStateOf(false) }
    LaunchedEffect(
        tabActivationKey,
        initialCommand,
        terminalState.lease,
        terminalState.connection.phase,
    ) {
        val command = initialCommand ?: return@LaunchedEffect
        if (shouldSendProjectInitialCommand(
                command = command,
                sent = initialCommandSent,
                hasLease = terminalState.lease != null,
                freshLease = terminalState.lease != initialTerminalLease,
                phase = terminalState.connection.phase,
            )
        ) {
            initialCommandSent = true
            runtime.terminal.write("${command.trimEnd()}\n")
        }
    }
    val backModifier = rememberPredictiveBackModifier(enabled = !embeddedInInspector, onBack = onBack)
    DisposableEffect(runtime) {
        runtime.presentProjectTerminalSurface()
        onDispose(runtime::dismissProjectTerminalSurface)
    }
    Scaffold(
        modifier = backModifier,
        contentWindowInsets = if (embeddedInInspector) {
            WindowInsets(0, 0, 0, 0)
        } else {
            ScaffoldDefaults.contentWindowInsets
        },
        topBar = {
            if (!embeddedInInspector) {
                PoracodeTopAppBar(
                    title = { Text(projectName ?: stringResource(R.string.terminal_title)) },
                    navigationIcon = {
                        IconButton(onClick = onBack) {
                            Icon(
                                PoracodeIcons.ArrowBack,
                                contentDescription = stringResource(R.string.back),
                            )
                        }
                    },
                )
            }
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .consumeWindowInsets(padding),
        ) {
            TerminalMultiTabBar(
                tabs = tabState.tabs,
                activeTabId = tabState.activeTabId,
                canOperate = canOperate && !switchingTab,
                onSelect = { tabId ->
                    // Concurrent multi-tab parity: detach watch without destroying the running PTY,
                    // then re-watch an already-started tab or let RichTerminalPane spawn a new one.
                    if (tabId != tabState.activeTabId && !switchingTab) {
                        switchingTab = true
                        scope.launch {
                            try {
                                runtime.terminal.unwatch()
                                val nextState = tabState.select(tabId)
                                tabState = nextState
                                if (tabId in nextState.startedTabIds) {
                                    runtime.presentTerminal(tabId)
                                }
                            } finally {
                                switchingTab = false
                            }
                        }
                    }
                },
                onAdd = {
                    if (!switchingTab) {
                        val newId = UUID.randomUUID().toString()
                        switchingTab = true
                        scope.launch {
                            try {
                                // Keep existing tab PTYs alive on the host; unwatch and spawn new shell.
                                runtime.terminal.unwatch()
                                tabState = tabState.addTab(newId)
                            } finally {
                                switchingTab = false
                            }
                        }
                    }
                },
                onClose = { tabId ->
                    if (tabState.tabs.size > 1 && !switchingTab) {
                        if (tabId != tabState.activeTabId) {
                            tabState = tabState.closeTab(tabId)
                        } else {
                            switchingTab = true
                            scope.launch {
                                try {
                                    if (runtime.terminal.state.value.lease != null) {
                                        runtime.terminal.close()
                                    }
                                    val nextState = tabState.closeTab(tabId)
                                    tabState = nextState
                                    if (nextState.activeTabId in nextState.startedTabIds) {
                                        runtime.presentTerminal(nextState.activeTabId)
                                    }
                                } finally {
                                    switchingTab = false
                                }
                            }
                        }
                    }
                },
            )
            RichTerminalPane(
                runtime = runtime,
                canOperate = canOperate,
                projectLocation = projectLocation,
                autoStartKey = tabActivationKey,
                textSizeSp = terminalTextSizeSp,
                applyNavigationBarsPadding = false,
                shellId = activeTab.id,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        }
    }
}

internal fun shouldSendProjectInitialCommand(
    command: String,
    sent: Boolean,
    hasLease: Boolean,
    freshLease: Boolean,
    phase: TerminalConnectionPhase,
): Boolean = command.isNotBlank() && !sent && hasLease && freshLease &&
    phase == TerminalConnectionPhase.Live
