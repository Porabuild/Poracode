package com.poracode.app.ui.remoteintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryScrollableTabRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.session.remoteintegrations.RemoteIntegrationsState
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeDrawerNavItem
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons

/** Adaptive, standalone surface. The app shell owns runtime creation and navigation. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RemoteIntegrationsScreen(
    composition: RemoteIntegrationsComposition,
    scheduleThreads: List<ScheduleRunThreadTarget>,
    completionAgentKinds: Set<String>,
    supportsAutomationOptions: Boolean,
    onOpenThread: (String) -> Unit,
    initialSection: RemoteIntegrationsSection = RemoteIntegrationsSection.Update,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val lease by composition.hostLease.collectAsStateWithLifecycle()
    val hostLabel by composition.hostLabel.collectAsStateWithLifecycle()
    val state by composition.controller.state.collectAsStateWithLifecycle()
    val access = RemoteIntegrationsAccess.from(lease)
    var sectionName by rememberSaveable(initialSection) { mutableStateOf(initialSection.name) }
    val section = RemoteIntegrationsSection.entries.firstOrNull { it.name == sectionName }
        ?: RemoteIntegrationsSection.Update

    LaunchedEffect(lease?.key, initialSection) { sectionName = initialSection.name }
    LaunchedEffect(section, lease?.key) {
        val allowed = when (section) {
            RemoteIntegrationsSection.Update -> access.canManageProjects
            RemoteIntegrationsSection.Schedules -> false // The pane refreshes on resume and host changes.
            RemoteIntegrationsSection.PrWatches -> access.canRead && state.prKey != null
        }
        if (allowed) composition.refresh(section)
    }
    DisposableEffect(composition) {
        onDispose(composition::cancelTransientWork)
    }
    val backModifier = rememberPredictiveBackModifier(onBack = onBack)

    Scaffold(
        modifier = modifier.then(backModifier),
        topBar = {
            PoracodeTopAppBar(
                title = {
                    Column {
                        Text(stringResource(R.string.remote_integrations_title))
                        hostLabel?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            PoracodeIcons.ArrowBack,
                            stringResource(R.string.remote_integrations_back),
                        )
                    }
                },
                actions = {
                    IconButton(
                        onClick = { composition.refresh(section) },
                        enabled = sectionCanRefresh(section, access, state.prKey != null),
                    ) {
                        Icon(
                            PoracodeIcons.Refresh,
                            stringResource(R.string.remote_integrations_refresh),
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding)) {
            RemoteIntegrationsAccessBanner(access, section)
            PoracodeTwoPanePage(
                modifier = Modifier.weight(1f),
                splitBreakpointDp = 840.dp,
                defaultSidebarWidthDp = 240.dp,
                minSidebarWidthDp = 200.dp,
                centerDetailMaxWidth = 840.dp,
                compactContent = {
                    Column(Modifier.fillMaxSize()) {
                        IntegrationTabs(section) { sectionName = it.name }
                        PoracodeCenteredDetail(
                            modifier = Modifier.weight(1f),
                            maxWidth = 840.dp,
                        ) {
                            SectionContent(
                                section, access, state, composition, scheduleThreads,
                                completionAgentKinds, supportsAutomationOptions, onOpenThread, Modifier.fillMaxSize(),
                            )
                        }
                    }
                },
                sidebar = { sidebarModifier ->
                    Column(
                        sidebarModifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        RemoteIntegrationsSection.entries.forEach { entry ->
                            PoracodeDrawerNavItem(
                                label = sectionLabel(entry),
                                icon = sectionIcon(entry),
                                selected = entry == section,
                                onClick = { sectionName = entry.name },
                            )
                        }
                    }
                },
                detail = {
                    SectionContent(
                        section, access, state, composition, scheduleThreads,
                        completionAgentKinds, supportsAutomationOptions, onOpenThread, Modifier.fillMaxSize(),
                    )
                },
            )
        }
    }
}

@Composable
private fun SectionContent(
    section: RemoteIntegrationsSection,
    access: RemoteIntegrationsAccess,
    state: RemoteIntegrationsState,
    composition: RemoteIntegrationsComposition,
    scheduleThreads: List<ScheduleRunThreadTarget>,
    completionAgentKinds: Set<String>,
    supportsAutomationOptions: Boolean,
    onOpenThread: (String) -> Unit,
    modifier: Modifier,
) {
    when (section) {
        RemoteIntegrationsSection.Update -> RemoteUpdatePane(state, access, composition, modifier)
        RemoteIntegrationsSection.Schedules -> RemoteSchedulesPane(
            state,
            access,
            composition,
            scheduleThreads,
            completionAgentKinds,
            supportsAutomationOptions,
            onOpenThread,
            modifier,
        )
        RemoteIntegrationsSection.PrWatches -> RemotePrWatchesPane(state, access, composition, modifier)
    }
}

@Composable
private fun IntegrationTabs(
    selected: RemoteIntegrationsSection,
    onSelect: (RemoteIntegrationsSection) -> Unit,
) {
    PrimaryScrollableTabRow(selectedTabIndex = selected.ordinal) {
        RemoteIntegrationsSection.entries.forEach { section ->
            Tab(
                selected = section == selected,
                onClick = { onSelect(section) },
                text = { Text(sectionLabel(section)) },
                icon = { Icon(sectionIcon(section), contentDescription = null) },
            )
        }
    }
}

@Composable
private fun sectionLabel(section: RemoteIntegrationsSection): String = stringResource(
    when (section) {
        RemoteIntegrationsSection.Update -> R.string.remote_integrations_update
        RemoteIntegrationsSection.Schedules -> R.string.remote_integrations_schedules
        RemoteIntegrationsSection.PrWatches -> R.string.remote_integrations_pr_watches
    },
)

private fun sectionIcon(section: RemoteIntegrationsSection): ImageVector = when (section) {
    RemoteIntegrationsSection.Update -> PoracodeIcons.SystemUpdate
    RemoteIntegrationsSection.Schedules -> PoracodeIcons.Schedule
    RemoteIntegrationsSection.PrWatches -> PoracodeIcons.Visibility
}

private fun sectionCanRefresh(
    section: RemoteIntegrationsSection,
    access: RemoteIntegrationsAccess,
    hasPrKey: Boolean,
) = when (section) {
    RemoteIntegrationsSection.Update -> access.canManageProjects
    RemoteIntegrationsSection.Schedules -> access.canRead
    RemoteIntegrationsSection.PrWatches -> access.canRead && hasPrKey
}
