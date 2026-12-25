package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

/** Bottom clearance so compact pane content scrolls clear of the floating workspace bar. */
internal val WorkspaceBottomBarClearance = 96.dp

@Composable
internal fun ProjectWorkspaceAccessBanner(
    lease: ProjectHostLease?,
    access: ProjectWorkspaceAccess,
) {
    val message = when {
        lease == null -> stringResource(R.string.workspace_no_session)
        !access.exactHost -> stringResource(R.string.workspace_wrong_desktop)
        !access.online -> stringResource(R.string.workspace_offline)
        !access.ready -> stringResource(R.string.workspace_not_ready)
        !access.canRead -> stringResource(R.string.workspace_read_denied)
        else -> null
    } ?: return
    PoracodeStatusBanner(
        message = message,
        tone = if (!access.online) PoracodeBannerTone.Warning else PoracodeBannerTone.Info,
        icon = if (!access.online) PoracodeIcons.CloudOff else PoracodeIcons.Lock,
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

@Composable
internal fun ProjectWorkspaceFailureCard(
    failure: ProjectOperationFailure?,
    saving: Boolean = false,
    mutationUncertain: Boolean = false,
    modifier: Modifier = Modifier,
) {
    if (failure == null) return
    val message = if (saving) {
        if (failure.isAmbiguousSaveFailure()) {
            stringResource(R.string.workspace_save_uncertain)
        } else {
            stringResource(R.string.workspace_save_failed)
        }
    } else if (mutationUncertain) {
        stringResource(R.string.workspace_mutation_uncertain)
    } else {
        workspaceFailureText(failure)
    }
    PoracodeStatusBanner(
        message = message,
        tone = if (mutationUncertain) PoracodeBannerTone.Warning else PoracodeBannerTone.Danger,
        modifier = modifier.padding(horizontal = 12.dp, vertical = 4.dp),
    )
}

@Composable
internal fun workspaceFailureText(failure: ProjectOperationFailure): String = when (failure) {
    ProjectOperationFailure.NoSession -> stringResource(R.string.workspace_no_session)
    ProjectOperationFailure.Offline -> stringResource(R.string.workspace_offline)
    ProjectOperationFailure.SessionNotReady -> stringResource(R.string.workspace_not_ready)
    ProjectOperationFailure.AuthenticationRequired ->
        stringResource(R.string.workspace_authentication_required)
    is ProjectOperationFailure.AuthorizationDenied ->
        stringResource(R.string.workspace_permission_denied)
    ProjectOperationFailure.InvalidProjectIdentity ->
        stringResource(R.string.workspace_project_changed)
    ProjectOperationFailure.InvalidResponse ->
        stringResource(R.string.workspace_invalid_response)
    is ProjectOperationFailure.Remote ->
        failure.hostMessage ?: stringResource(R.string.workspace_request_failed)
}

@Composable
internal fun WorkspaceMetadata(
    primary: String,
    secondary: String? = null,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    Column(modifier) {
        Text(
            primary,
            style = MaterialTheme.typography.labelLarge,
            color = colors.foreground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (secondary != null) {
            Text(
                secondary,
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
