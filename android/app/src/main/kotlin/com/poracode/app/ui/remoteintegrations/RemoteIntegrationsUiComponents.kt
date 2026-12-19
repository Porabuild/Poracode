package com.poracode.app.ui.remoteintegrations

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.remoteintegrations.IntegrationFailure
import com.poracode.app.session.remoteintegrations.IntegrationMutationOutcome
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons

@Composable
internal fun RemoteIntegrationsAccessBanner(
    access: RemoteIntegrationsAccess,
    section: RemoteIntegrationsSection,
) {
    val missingScope = when (section) {
        RemoteIntegrationsSection.Update -> !access.canManageProjects
        RemoteIntegrationsSection.Schedules, RemoteIntegrationsSection.PrWatches -> !access.canRead
    }
    val (messageRes, tone) = when {
        !access.hasHost -> R.string.remote_integrations_no_host to PoracodeBannerTone.Info
        !access.compatible ->
            R.string.remote_integrations_protocol_mismatch to PoracodeBannerTone.Warning
        !access.ready -> R.string.remote_integrations_not_ready to PoracodeBannerTone.Info
        !access.online -> R.string.remote_integrations_offline to PoracodeBannerTone.Warning
        missingScope -> R.string.remote_integrations_missing_scope to PoracodeBannerTone.Danger
        else -> return
    }
    PoracodeStatusBanner(
        message = stringResource(messageRes),
        tone = tone,
        icon = if (!access.online) PoracodeIcons.CloudOff else PoracodeIcons.Lock,
        modifier = Modifier
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
    )
}

@Composable
internal fun IntegrationSectionCard(
    title: String,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    PoracodeCard(
        modifier = modifier,
        title = title,
        content = content,
    )
}

@Composable
internal fun IntegrationLoading() {
    Row(
        Modifier.fillMaxWidth().padding(16.dp).semantics(mergeDescendants = true) {
            liveRegion = LiveRegionMode.Polite
        },
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
        Text(stringResource(R.string.remote_integrations_loading))
    }
}

@Composable
internal fun IntegrationFailureView(
    failure: IntegrationFailure?,
    onRetry: (() -> Unit)? = null,
) {
    if (failure == null) return
    PoracodeStatusBanner(
        message = integrationFailureMessage(failure),
        tone = PoracodeBannerTone.Danger,
        actionLabel = if (onRetry != null) stringResource(R.string.remote_integrations_retry) else null,
        onAction = onRetry,
        modifier = Modifier
            .padding(vertical = 4.dp)
            .semantics { liveRegion = LiveRegionMode.Assertive },
    )
}

@Composable
internal fun IntegrationMutationMessage(outcome: IntegrationMutationOutcome?) {
    if (outcome == null) return
    val error = !outcome.applied
    val message = when {
        outcome.applied -> stringResource(R.string.remote_integrations_change_applied)
        outcome.uncertain && outcome.refreshedAfterAmbiguity ->
            stringResource(R.string.remote_integrations_change_uncertain_refreshed)
        outcome.uncertain -> stringResource(R.string.remote_integrations_change_uncertain)
        else -> stringResource(R.string.remote_integrations_request_failed)
    }
    PoracodeStatusBanner(
        message = message,
        tone = if (error) PoracodeBannerTone.Danger else PoracodeBannerTone.Success,
        modifier = Modifier
            .padding(vertical = 4.dp)
            .semantics {
                liveRegion = if (error) LiveRegionMode.Assertive else LiveRegionMode.Polite
            },
    )
}

@Composable
private fun integrationFailureMessage(failure: IntegrationFailure): String = when (failure) {
    IntegrationFailure.NoHost -> stringResource(R.string.remote_integrations_no_host)
    IntegrationFailure.Offline -> stringResource(R.string.remote_integrations_offline)
    IntegrationFailure.NotReady -> stringResource(R.string.remote_integrations_not_ready)
    IntegrationFailure.ProtocolMismatch ->
        stringResource(R.string.remote_integrations_protocol_mismatch)
    IntegrationFailure.AuthenticationRequired ->
        stringResource(R.string.remote_integrations_authentication_required)
    is IntegrationFailure.PermissionDenied ->
        stringResource(R.string.remote_integrations_missing_scope)
    is IntegrationFailure.Remote -> when (failure.code) {
        "host_update_unavailable" -> stringResource(R.string.remote_integrations_update_unavailable)
        "host_update_not_ready" -> stringResource(R.string.remote_integrations_update_not_ready)
        "schedules_unavailable" -> stringResource(R.string.remote_integrations_schedules_unavailable)
        "pr_watches_unavailable" -> stringResource(R.string.remote_integrations_pr_unavailable)
        else -> stringResource(R.string.remote_integrations_request_failed)
    }
}
