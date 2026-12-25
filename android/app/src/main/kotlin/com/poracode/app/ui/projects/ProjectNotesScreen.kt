package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.RemoteProject
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectSessionRuntime
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProjectNotesScreen(
    runtime: ProjectSessionRuntime,
    lease: ProjectHostLease,
    project: RemoteProject,
    identity: ProjectIdentity,
    access: ProjectUiAccess,
    onBack: () -> Unit,
    onStartThreadFromTodo: ((String) -> Unit)? = null,
    embeddedInInspector: Boolean = false,
) {
    val backModifier = rememberPredictiveBackModifier(enabled = !embeddedInInspector, onBack = onBack)
    Scaffold(
        modifier = backModifier,
        contentWindowInsets = if (embeddedInInspector) {
            androidx.compose.foundation.layout.WindowInsets(0, 0, 0, 0)
        } else {
            androidx.compose.material3.ScaffoldDefaults.contentWindowInsets
        },
        topBar = {
            if (!embeddedInInspector) {
                PoracodeTopAppBar(
                    title = { Text(stringResource(R.string.projects_notes)) },
                    navigationIcon = {
                        PoracodeIconButton(
                            icon = PoracodeIcons.ArrowBack,
                            contentDescription = stringResource(R.string.back),
                            onClick = onBack,
                        )
                    },
                )
            }
        },
    ) { padding ->
        PoracodeCenteredDetail(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .consumeWindowInsets(padding)
                .imePadding(),
            maxWidth = 720.dp,
        ) {
            LazyColumn(Modifier.fillMaxSize()) {
                item("access") { ProjectAccessBanner(lease, access) }
                item("project") {
                    Text(
                        project.name,
                        style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
                item("notes-${identity.connectionId.value}:${identity.projectId}") {
                    Box(Modifier.padding(horizontal = 16.dp)) {
                        ProjectNotesSection(
                            runtime = runtime,
                            identity = identity,
                            access = access,
                            onStartThreadFromTodo = onStartThreadFromTodo,
                        )
                    }
                }
                item("bottom-space") {
                    androidx.compose.foundation.layout.Spacer(Modifier.height(24.dp))
                }
            }
        }
    }
}
