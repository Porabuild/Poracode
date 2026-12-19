package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.RemoteEnvironmentProjection
import com.poracode.app.session.environments.EnvironmentManagementController
import com.poracode.app.session.environments.EnvironmentManagementController.EnvironmentUiState
import com.poracode.app.session.environments.EnvironmentManagementController.LoadState
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons

/**
 * Host-owned environment management (C1). Every action is an explicit user
 * action; trust accept and owner upgrade open confirmation dialogs and are
 * never triggered automatically. Actions are hidden without the bound host's
 * capability and scopes, and the "host-owned environment" mode is named
 * explicitly so credentials and work locations are never ambiguous.
 */
@Composable
internal fun SettingsEnvironmentsPane(
    state: EnvironmentUiState,
    controller: EnvironmentManagementController,
    onUse: (ClientConnectionId) -> Unit,
    modifier: Modifier = Modifier,
) {
    var editor by remember { mutableStateOf<EnvironmentEditorTarget?>(null) }
    var deleting by remember { mutableStateOf<RemoteEnvironmentProjection?>(null) }
    var upgrading by remember { mutableStateOf<RemoteEnvironmentProjection?>(null) }
    var adopting by remember { mutableStateOf<RemoteEnvironmentProjection?>(null) }
    val busy = state.busy != null

    Column(
        modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        EnvironmentHeaderCard(
            state = state,
            onCreate = { editor = EnvironmentEditorTarget.Create },
            enabled = !busy,
        )
        state.actionError?.let { error ->
            EnvironmentMessageCard(text = environmentCallErrorText(error), isError = true)
        }
        state.actionNotice?.let { notice ->
            EnvironmentMessageCard(text = environmentNoticeText(notice), isError = false)
        }
        when {
            !state.capabilityAvailable -> EnvironmentMessageCard(
                text = stringResource(R.string.environments_capability_missing),
                isError = false,
            )
            !state.access.canRead -> EnvironmentMessageCard(
                text = stringResource(R.string.environments_no_read_access),
                isError = true,
            )
            state.loadState == LoadState.Loading && state.environments.isEmpty() -> {
                LoadingStateView(
                    message = stringResource(R.string.environments_loading),
                    modifier = Modifier.weight(1f),
                )
            }
            state.environments.isEmpty() -> {
                Column(
                    Modifier.fillMaxWidth().weight(1f),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    state.listError?.let {
                        EnvironmentMessageCard(text = environmentCallErrorText(it), isError = true)
                    }
                    EmptyStateView(
                        title = stringResource(R.string.environments_empty),
                        message = stringResource(R.string.environments_mode_explanation),
                        modifier = Modifier.weight(1f),
                    )
                    PoracodeActionButton(
                        label = stringResource(R.string.settings_retry),
                        icon = PoracodeIcons.Refresh,
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = !busy,
                        onClick = controller::refresh,
                    )
                }
            }
            else -> LazyColumn(
                Modifier.fillMaxWidth().weight(1f),
                contentPadding = PaddingValues(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                items(state.environments, key = { it.environmentId }) { environment ->
                    EnvironmentRowCard(
                        state = state,
                        environment = environment,
                        controller = controller,
                        busy = busy,
                        onEdit = { editor = EnvironmentEditorTarget.Edit(environment) },
                        onDelete = { deleting = environment },
                        onUpgrade = { upgrading = environment },
                        onAdopt = { adopting = environment },
                        onUse = onUse,
                    )
                }
            }
        }
    }

    state.pendingTrust?.let { pending ->
        TrustAcceptDialog(
            pending = pending,
            onAccept = controller::acceptPendingTrust,
            onDismiss = controller::dismissPendingTrust,
        )
    }
    editor?.let { target ->
        EnvironmentEditorDialog(
            target = target,
            onDismiss = { editor = null },
            onCreate = { request ->
                editor = null
                controller.create(request)
            },
            onUpdate = { environment, patch ->
                editor = null
                controller.update(environment.environmentId, environment.revision, patch)
            },
        )
    }
    deleting?.let { environment ->
        EnvironmentConfirmDialog(
            title = stringResource(R.string.environments_delete_title, environment.label),
            message = stringResource(R.string.environments_delete_message),
            confirmLabel = stringResource(R.string.environments_delete_confirm),
            onConfirm = {
                deleting = null
                controller.delete(environment.environmentId, environment.revision)
            },
            onDismiss = { deleting = null },
        )
    }
    upgrading?.let { environment ->
        EnvironmentConfirmDialog(
            title = stringResource(R.string.environments_upgrade_title),
            message = stringResource(R.string.environments_upgrade_message),
            confirmLabel = stringResource(R.string.environments_upgrade_confirm),
            onConfirm = {
                upgrading = null
                controller.upgrade(environment.environmentId, environment.revision)
            },
            onDismiss = { upgrading = null },
        )
    }
    adopting?.let { environment ->
        AdoptLegacyDialog(
            onConfirm = { legacyConnectionId ->
                adopting = null
                controller.adoptLegacy(
                    environment.environmentId,
                    environment.revision,
                    legacyConnectionId,
                )
            },
            onDismiss = { adopting = null },
        )
    }
}

internal sealed class EnvironmentEditorTarget {
    data object Create : EnvironmentEditorTarget()
    data class Edit(val environment: RemoteEnvironmentProjection) : EnvironmentEditorTarget()
}

@Composable
private fun EnvironmentHeaderCard(
    state: EnvironmentUiState,
    onCreate: () -> Unit,
    enabled: Boolean,
) {
    PoracodeCard(
        title = stringResource(R.string.environments_mode_host_owned),
        icon = PoracodeIcons.Dns,
    ) {
        state.hostLabel?.let {
            Text(
                stringResource(R.string.environments_header_host, it),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            stringResource(R.string.environments_mode_explanation),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (state.capabilityAvailable && state.access.canRead && state.access.canManage) {
            PoracodeActionButton(
                label = stringResource(R.string.environments_add),
                onClick = onCreate,
                icon = PoracodeIcons.Add,
                variant = PoracodeButtonVariant.Tonal,
                enabled = enabled,
                modifier = Modifier.testTag("environment_add"),
            )
        }
    }
}

@Composable
internal fun EnvironmentMessageCard(text: String, isError: Boolean) {
    PoracodeStatusBanner(
        message = text,
        tone = if (isError) PoracodeBannerTone.Danger else PoracodeBannerTone.Info,
    )
}

@Composable
internal fun environmentCallErrorText(
    error: EnvironmentManagementController.EnvironmentCallError,
): String = stringResource(
    when (error.code) {
        "environment_parent_needs_repair" -> R.string.environments_error_parent_repair
        "environment_parent_missing" -> R.string.environments_error_parent_missing
        "environment_authority_conflict" -> R.string.environments_error_authority_conflict
        "environment_nested_parent_unsupported" -> R.string.environments_error_nested_parent
        "missing_scope", "environment/not-authorized" -> R.string.environments_error_missing_scope
        "environment/identity-changed" -> R.string.environments_error_identity_changed
        "environment/trust-required" -> R.string.environments_error_trust_required
        "environment/trust-changed",
        "environment/trust-mismatch",
        "environment/hostkey-mismatch",
        -> R.string.environments_error_trust_changed
        "environment/credential-missing" -> R.string.environments_error_credential_missing
        "environment/not-connected" -> R.string.environments_error_not_connected
        "protocol_version_mismatch" -> R.string.environments_error_protocol
        "pairing_failed" -> R.string.environments_error_paired
        else -> R.string.environments_error_generic
    },
)

@Composable
internal fun environmentNoticeText(code: String): String = stringResource(
    when (code) {
        "environment_paired" -> R.string.environments_notice_paired
        else -> R.string.environments_notice_applied
    },
)
