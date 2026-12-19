package com.poracode.app.ui.projects

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectOperationFailure
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ProjectAccessBanner(lease: ProjectHostLease?, access: ProjectUiAccess) {
    val message = when {
        lease == null -> stringResource(R.string.projects_no_session)
        !access.online -> stringResource(R.string.projects_offline)
        !access.ready -> stringResource(R.string.projects_session_not_ready)
        !access.canManage -> stringResource(R.string.projects_manage_denied)
        else -> null
    } ?: return
    PoracodeStatusBanner(
        message = message,
        tone = if (!access.online) PoracodeBannerTone.Warning else PoracodeBannerTone.Info,
        icon = if (!access.online) PoracodeIcons.CloudOff else PoracodeIcons.Lock,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}

@Composable
internal fun ProjectFailureText(
    failure: ProjectOperationFailure?,
    modifier: Modifier = Modifier,
) {
    if (failure == null) return
    PoracodeStatusBanner(
        message = projectFailureMessage(failure),
        tone = PoracodeBannerTone.Danger,
        modifier = modifier,
    )
}

@Composable
internal fun ProjectSection(
    title: String,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    PoracodeCard(
        modifier = modifier,
        title = title,
        verticalSpacing = 12.dp,
        content = content,
    )
}

@Composable
internal fun SavingStatus(pending: Boolean, saving: Boolean, failed: Boolean) {
    val colors = PoracodeTheme.colors
    val text = when {
        failed -> stringResource(R.string.projects_save_failed)
        saving -> stringResource(R.string.projects_saving)
        pending -> stringResource(R.string.projects_changes_pending)
        else -> stringResource(R.string.projects_saved)
    }
    Row(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (pending || saving) {
            Icon(PoracodeIcons.Sync, contentDescription = null, tint = colors.muted)
        }
        Text(
            text,
            style = MaterialTheme.typography.labelMedium,
            color = if (failed) colors.danger else colors.muted,
        )
    }
}

@Composable
internal fun projectFailureMessage(failure: ProjectOperationFailure): String = when (failure) {
    ProjectOperationFailure.NoSession -> stringResource(R.string.projects_no_session)
    ProjectOperationFailure.Offline -> stringResource(R.string.projects_offline)
    ProjectOperationFailure.SessionNotReady ->
        stringResource(R.string.projects_session_not_ready)
    ProjectOperationFailure.AuthenticationRequired ->
        stringResource(R.string.projects_authentication_required)
    is ProjectOperationFailure.AuthorizationDenied ->
        stringResource(R.string.projects_permission_denied)
    ProjectOperationFailure.InvalidProjectIdentity ->
        stringResource(R.string.projects_project_changed)
    ProjectOperationFailure.InvalidResponse ->
        stringResource(R.string.projects_invalid_response)
    is ProjectOperationFailure.Remote -> if (failure.requestMayHaveCommitted) {
        stringResource(R.string.projects_request_uncertain)
    } else {
        stringResource(R.string.projects_request_failed)
    }
}
