package com.poracode.app.ui.hosts

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.AppSession
import com.poracode.app.session.HostUiCatalog
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.ui.components.PoracodeHazeHost
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.onboarding.PairingScanScreen
import com.poracode.app.ui.theme.PoracodeIcons

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HostSwitcherScreen(
    catalog: HostUiCatalog,
    onBack: () -> Unit,
    onSelect: (ClientConnectionId) -> Unit,
    onRemove: (ClientConnectionId) -> Unit,
    onRename: (ClientConnectionId, String) -> Unit,
    onOpenProjects: (ClientConnectionId) -> Unit,
    onOpenDesktopSettings: (ClientConnectionId) -> Unit,
    onPair: (AppSession.PairingInput) -> Unit,
    selectedConnectionState: RemoteWebSocketClient.ConnectionState,
    pairingBusy: Boolean,
    navigationBusy: Boolean,
    onOpenEnvironments: ((ClientConnectionId) -> Unit)? = null,
    pairingError: String? = null,
    onDismissPairingError: () -> Unit = {},
) {
    var selectedDetailValue by rememberSaveable(catalog.selectedConnectionId?.value) {
        mutableStateOf(catalog.selectedConnectionId?.value)
    }
    var showAdd by rememberSaveable { mutableStateOf(false) }
    var showScanner by rememberSaveable { mutableStateOf(false) }
    var pendingRemovalId by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingRenameId by rememberSaveable { mutableStateOf<String?>(null) }
    var actionSheetHostId by rememberSaveable { mutableStateOf<String?>(null) }
    var switchingTo by rememberSaveable { mutableStateOf<String?>(null) }
    var hostCountAtAdd by rememberSaveable { mutableIntStateOf(catalog.hosts.size) }
    var savedSecondaryNotice by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(catalog.hosts.size, showAdd) {
        if (showAdd && catalog.hosts.size > hostCountAtAdd) {
            savedSecondaryNotice = true
            hostCountAtAdd = catalog.hosts.size
        }
    }

    LaunchedEffect(catalog.selectedConnectionId, catalog.hosts, switchingTo) {
        val target = switchingTo ?: return@LaunchedEffect
        if (catalog.selectedConnectionId?.value == target ||
            catalog.hosts.none { it.connectionId.value == target }
        ) {
            switchingTo = null
        }
    }

    val selectedDetail = selectedDetailValue?.let(::ClientConnectionId)
    val actionsEnabled = !pairingBusy && !navigationBusy && switchingTo == null
    val selectHost: (ClientConnectionId) -> Unit = { id ->
        if (actionsEnabled) {
            switchingTo = id.value
            onSelect(id)
        }
    }

    if (showScanner) {
        PairingScanScreen(
            onDismiss = { showScanner = false },
            onUseLinkInstead = {
                showScanner = false
                showAdd = true
            },
            onPairingLinkScanned = { link ->
                showScanner = false
                if (!pairingBusy) onPair(AppSession.PairingInput(link, "", ""))
            },
        )
        return
    }

    val handleBack: () -> Unit = {
        if (showAdd) showAdd = false else onBack()
    }

    PoracodeTwoPanePage(
        splitBreakpointDp = 720.dp,
        defaultSidebarWidthDp = 280.dp,
        wideSidebarBreakpointDp = 900.dp,
        wideSidebarWidthDp = 340.dp,
        centerDetailMaxWidth = 640.dp,
        compactContent = {
            val compactBackModifier = rememberPredictiveBackModifier(onBack = handleBack)
            Scaffold(
                modifier = compactBackModifier,
                topBar = {
                    PoracodeTopAppBar(
                        title = {
                            Text(
                                stringResource(
                                    if (showAdd) R.string.hosts_add else R.string.home_connections,
                                ),
                            )
                        },
                        navigationIcon = {
                            IconButton(onClick = handleBack) {
                                Icon(
                                    PoracodeIcons.ArrowBack,
                                    contentDescription = stringResource(R.string.back),
                                )
                            }
                        },
                        actions = {
                            if (!showAdd) {
                                PoracodeIconButton(
                                    icon = PoracodeIcons.Add,
                                    contentDescription = stringResource(R.string.hosts_add),
                                    onClick = {
                                        hostCountAtAdd = catalog.hosts.size
                                        savedSecondaryNotice = false
                                        showAdd = true
                                    },
                                    enabled = actionsEnabled,
                                )
                            }
                        },
                    )
                },
            ) { padding ->
                PoracodeHazeHost { backdrop ->
                    Box(Modifier.fillMaxSize().padding(padding)) {
                        if (showAdd) {
                            AddHostPanel(
                                onPair = { input ->
                                    savedSecondaryNotice = false
                                    onPair(input)
                                },
                                onScan = { showScanner = true },
                                pairingBusy = pairingBusy,
                                pairingError = pairingError,
                                onDismissError = onDismissPairingError,
                                savedNotice = if (savedSecondaryNotice) {
                                    stringResource(R.string.hosts_saved_secondary_notice)
                                } else {
                                    null
                                },
                                onDismissSavedNotice = {
                                    savedSecondaryNotice = false
                                    showAdd = false
                                },
                                modifier = Modifier.fillMaxSize(),
                            )
                        } else {
                            HostList(
                                catalog = catalog,
                                selectedDetail = selectedDetail,
                                inSplitSidebar = false,
                                selectedConnectionState = selectedConnectionState,
                                onTapHost = { host ->
                                    if (host.connectionId != catalog.selectedConnectionId) {
                                        selectHost(host.connectionId)
                                    } else {
                                        actionSheetHostId = host.connectionId.value
                                    }
                                },
                                onLongPressHost = { host ->
                                    actionSheetHostId = host.connectionId.value
                                },
                                modifier = Modifier.fillMaxSize().then(backdrop),
                            )
                        }
                    }
                }
            }
        },
        sidebar = { sidebarModifier ->
            val splitBackModifier = rememberPredictiveBackModifier(onBack = handleBack)
            Column(
                modifier = sidebarModifier
                    .then(splitBackModifier)
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                PoracodePaneHeader(
                    title = stringResource(R.string.home_connections),
                    horizontalPadding = 6.dp,
                    leading = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.ArrowBack,
                            contentDescription = stringResource(R.string.back),
                            onClick = handleBack,
                        )
                    },
                    trailing = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.Add,
                            contentDescription = stringResource(R.string.hosts_add),
                            onClick = { showAdd = true },
                            enabled = actionsEnabled && !showAdd,
                        )
                    },
                )
                HostList(
                    catalog = catalog,
                    selectedDetail = selectedDetail,
                    inSplitSidebar = true,
                    selectedConnectionState = selectedConnectionState,
                    onTapHost = { host ->
                        showAdd = false
                        selectedDetailValue = host.connectionId.value
                    },
                    onLongPressHost = { host ->
                        actionSheetHostId = host.connectionId.value
                    },
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }
        },
        detail = {
            if (showAdd) {
                AddHostPanel(
                    onPair = { input ->
                        savedSecondaryNotice = false
                        onPair(input)
                    },
                    onScan = { showScanner = true },
                    pairingBusy = pairingBusy,
                    pairingError = pairingError,
                    onDismissError = onDismissPairingError,
                    savedNotice = if (savedSecondaryNotice) {
                        stringResource(R.string.hosts_saved_secondary_notice)
                    } else {
                        null
                    },
                    onDismissSavedNotice = {
                        savedSecondaryNotice = false
                        showAdd = false
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                val host = catalog.hosts.firstOrNull { it.connectionId == selectedDetail }
                    ?: catalog.hosts.firstOrNull { it.connectionId == catalog.selectedConnectionId }
                    ?: catalog.hosts.firstOrNull()
                val isSelectedHost = host?.connectionId == catalog.selectedConnectionId
                val detailState = if (isSelectedHost) {
                    selectedConnectionState
                } else {
                    host?.let { catalog.connectionStates[it.connectionId] }
                }
                HostDetailPanel(
                    host = host,
                    selected = isSelectedHost,
                    connectionState = detailState,
                    actionsEnabled = actionsEnabled,
                    onSelect = selectHost,
                    onRename = { pendingRenameId = it.connectionId.value },
                    onOpenProjects = onOpenProjects,
                    onOpenDesktopSettings = onOpenDesktopSettings,
                    onOpenEnvironments = onOpenEnvironments,
                    onRemove = { pendingRemovalId = it.connectionId.value },
                    modifier = Modifier.fillMaxSize(),
                )
            }
        },
    )

    val actionSheetHost = catalog.hosts.firstOrNull { it.connectionId.value == actionSheetHostId }
    if (actionSheetHost != null) {
        HostActionsSheet(
            host = actionSheetHost,
            selected = actionSheetHost.connectionId == catalog.selectedConnectionId,
            enabled = actionsEnabled,
            onDismiss = { actionSheetHostId = null },
            onSelect = { id -> actionSheetHostId = null; selectHost(id) },
            onRename = { host -> actionSheetHostId = null; pendingRenameId = host.connectionId.value },
            onOpenProjects = { id -> actionSheetHostId = null; onOpenProjects(id) },
            onOpenDesktopSettings = { id -> actionSheetHostId = null; onOpenDesktopSettings(id) },
            onOpenEnvironments = onOpenEnvironments?.let { openEnv ->
                { id -> actionSheetHostId = null; openEnv(id) }
            },
            onRemove = { host -> actionSheetHostId = null; pendingRemovalId = host.connectionId.value },
        )
    }

    val pendingRemoval = catalog.hosts.firstOrNull { it.connectionId.value == pendingRemovalId }
    if (pendingRemoval != null) {
        val dependents = if (pendingRemoval.environment == null) {
            catalog.hosts.count { it.environment?.parentConnectionId == pendingRemoval.connectionId }
        } else {
            0
        }
        HostRemovalDialog(
            host = pendingRemoval,
            dependents = dependents,
            onConfirm = {
                pendingRemovalId = null
                onRemove(pendingRemoval.connectionId)
            },
            onDismiss = { pendingRemovalId = null },
        )
    }

    val pendingRename = catalog.hosts.firstOrNull { it.connectionId.value == pendingRenameId }
    if (pendingRename != null) {
        RenameHostDialog(
            host = pendingRename,
            onDismiss = { pendingRenameId = null },
            onRename = { label ->
                pendingRenameId = null
                onRename(pendingRename.connectionId, label)
            },
        )
    }
}
