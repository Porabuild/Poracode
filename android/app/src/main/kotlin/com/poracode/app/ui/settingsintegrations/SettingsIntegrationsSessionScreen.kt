package com.poracode.app.ui.settingsintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.protocol.ProtocolConstants
import com.poracode.app.protocol.settingsintegrations.SkillOwner
import com.poracode.app.protocol.settingsintegrations.McpDiscoveryRequest
import com.poracode.app.protocol.settingsintegrations.McpDiscoveryScope
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsIntegrationsSessionScreen(
    composition: SettingsIntegrationsComposition,
    onBack: () -> Unit,
    onImportMcp: (
        SkillOwner,
        com.poracode.app.protocol.settingsintegrations.McpServer,
    ) -> Unit,
    initialProjectIdentity: ProjectIdentity? = null,
    initialPage: SettingsIntegrationsPage = SettingsIntegrationsPage.Skills,
    modifier: Modifier = Modifier,
) {
    val lease by composition.lease.collectAsStateWithLifecycle()
    val projects by composition.projects.collectAsStateWithLifecycle()
    val selectedProjectId by composition.selectedProjectId.collectAsStateWithLifecycle()
    val state by composition.controller.state.collectAsStateWithLifecycle()
    val owner = lease?.selectedProject ?: SkillOwner.Global
    var projectMenuExpanded by rememberSaveable { mutableStateOf(false) }
    val callbacks = remember(composition, onImportMcp) {
        SettingsIntegrationsCallbacks(
            onRefreshSkills = { composition.refreshSkills(it) },
            onSetSkillEnabled = { owner, skill, enabled ->
                composition.setSkillEnabled(owner, skill, enabled)
            },
            onDeleteSkill = { owner, skill -> composition.deleteSkill(owner, skill) },
            onImportSkill = { composition.importSkill(it) },
            onMarketplaceSearch = { composition.searchMarketplace(it) },
            onInstallSkill = { composition.installMarketplaceSkill(it) },
            onDiscoverMcp = { composition.discoverMcp(it) },
            onImportMcp = onImportMcp,
            onProbeMcp = { owner, server -> composition.probeMcp(owner, server) },
            onBeginOauth = { owner, server -> composition.beginOauth(owner, server) },
            onLaunchOauth = composition::launchOauth,
            onClearOauth = { owner, url -> composition.clearOauth(owner, url) },
            onRefreshOauth = { composition.refreshOauth(it) },
        )
    }
    val access = SettingsIntegrationsAccess(
        hostSelected = lease != null,
        protocolCompatible = lease?.protocolVersion == ProtocolConstants.REMOTE_PROTOCOL_VERSION,
        ready = lease?.ready == true,
        online = lease?.online == true,
        canRead = "session:read" in lease?.scopes.orEmpty(),
        canOperate = "session:operate" in lease?.scopes.orEmpty(),
    )

    LaunchedEffect(lease?.key, owner) {
        if (access.canRead && access.online && access.ready) {
            composition.refreshInitial(owner)
            if (initialPage == SettingsIntegrationsPage.Mcp && !owner.isGlobal) {
                composition.discoverMcp(McpDiscoveryRequest(McpDiscoveryScope.Workspace, owner))
            }
        }
    }
    LaunchedEffect(lease?.connectionId, initialProjectIdentity, projects.map { it.id }) {
        composition.selectProject(
            initialSettingsIntegrationsProjectId(
                lease?.connectionId,
                initialProjectIdentity,
                projects.map { it.id },
            ),
        )
    }
    DisposableEffect(composition) { onDispose(composition::onBackground) }
    val backModifier = rememberPredictiveBackModifier(onBack = onBack)

    Scaffold(
        modifier = modifier.then(backModifier),
        topBar = {
            PoracodeTopAppBar(
                title = {
                    Text(
                        stringResource(
                            if (initialProjectIdentity != null &&
                                initialPage == SettingsIntegrationsPage.Mcp
                            ) {
                                R.string.settings_global_mcp_title
                            } else {
                                R.string.settings_title
                            },
                        ),
                    )
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            PoracodeIcons.ArrowBack,
                            stringResource(R.string.settings_back),
                        )
                    }
                },
                actions = {
                    if (projects.isNotEmpty() && initialProjectIdentity == null) {
                        val selectedName = projects.firstOrNull { it.id == selectedProjectId }?.name
                        TextButton(
                            onClick = { projectMenuExpanded = true },
                            modifier = Modifier.widthIn(max = 160.dp),
                        ) {
                            Text(
                                selectedName
                                    ?: stringResource(R.string.settings_integrations_global),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding)) {
            SettingsIntegrationsScreen(
                state = state,
                access = access,
                globalOwner = SkillOwner.Global,
                projectOwner = lease?.selectedProject,
                callbacks = callbacks,
                initialPage = initialPage,
                lockProjectOwner = initialProjectIdentity != null &&
                    initialPage == SettingsIntegrationsPage.Mcp,
                modifier = Modifier.weight(1f),
            )
        }
    }
    if (projectMenuExpanded && projects.isNotEmpty() && initialProjectIdentity == null) {
        PoracodeSheet(
            onDismissRequest = { projectMenuExpanded = false },
            title = stringResource(R.string.settings_integrations_project),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                item(key = "__global__") {
                    PoracodeSheetAction(
                        label = stringResource(R.string.settings_integrations_global),
                        icon = PoracodeIcons.Public,
                        selected = selectedProjectId == null,
                        onClick = {
                            projectMenuExpanded = false
                            composition.selectProject(null)
                        },
                    )
                }
                items(projects, key = { it.id }) { project ->
                    PoracodeSheetAction(
                        label = project.name,
                        icon = PoracodeIcons.Folder,
                        selected = selectedProjectId == project.id,
                        onClick = {
                            projectMenuExpanded = false
                            composition.selectProject(project.id)
                        },
                    )
                }
            }
        }
    }
}

internal fun initialSettingsIntegrationsProjectId(
    connectionId: com.poracode.app.model.ClientConnectionId?,
    identity: ProjectIdentity?,
    availableProjectIds: List<String>,
): String? = identity?.projectId?.takeIf {
    connectionId == identity.connectionId && it in availableProjectIds
}
