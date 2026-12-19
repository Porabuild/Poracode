package com.poracode.app.ui.settings

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.RemoteEnvironmentProjection
import com.poracode.app.session.environments.EnvironmentManagementController
import com.poracode.app.session.environments.EnvironmentManagementController.EnvironmentUiState
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.theme.PoracodeIcons

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun EnvironmentRowCard(
    state: EnvironmentUiState,
    environment: RemoteEnvironmentProjection,
    controller: EnvironmentManagementController,
    busy: Boolean,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
    onUpgrade: () -> Unit,
    onAdopt: () -> Unit,
    onUse: (ClientConnectionId) -> Unit,
) {
    var sheetOpen by remember { mutableStateOf(false) }
    val moreLabel = stringResource(R.string.environments_action_more, environment.label)
    val localConnectionId = state.localRecordFor(environment.environmentId)
    val hasActions = state.access.canUse || localConnectionId != null || state.access.canManage

    PoracodeCard(
        modifier = Modifier
            .testTag("environment_row_${environment.environmentId}")
            .combinedClickable(
                enabled = !busy && hasActions,
                onClickLabel = moreLabel,
                onLongClickLabel = moreLabel,
                onClick = { sheetOpen = true },
                onLongClick = { sheetOpen = true },
            ),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(environment.label, style = MaterialTheme.typography.titleMedium)
                Text(
                    environment.target + (environment.port?.let { ":$it" } ?: ""),
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    stringResource(R.string.environments_mode_host_owned) + " · " +
                        environmentStateText(environment) + " · " + trustStateText(environment),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                val child = environment.childIdentity?.desktopId
                Text(
                    if (child != null) {
                        stringResource(R.string.environments_child_label, child)
                    } else {
                        stringResource(R.string.environments_child_unverified)
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (hasActions) {
                PoracodeIconButton(
                    icon = PoracodeIcons.MoreVert,
                    contentDescription = moreLabel,
                    onClick = { sheetOpen = true },
                    enabled = !busy,
                )
            }
        }
    }

    if (sheetOpen) {
        PoracodeSheet(
            onDismissRequest = { sheetOpen = false },
            title = environment.label,
        ) {
            if (state.access.canUse) {
                if (environment.connected) {
                    PoracodeSheetAction(
                        label = stringResource(R.string.environments_action_disconnect),
                        icon = PoracodeIcons.LinkOff,
                        enabled = !busy,
                        onClick = {
                            sheetOpen = false
                            controller.disconnect(environment.environmentId)
                        },
                    )
                } else {
                    PoracodeSheetAction(
                        label = stringResource(R.string.environments_action_connect),
                        icon = PoracodeIcons.Link,
                        enabled = !busy,
                        onClick = {
                            sheetOpen = false
                            controller.connect(environment.environmentId)
                        },
                    )
                }
                if (localConnectionId == null && state.directParent) {
                    PoracodeSheetAction(
                        label = stringResource(R.string.environments_action_pair),
                        icon = PoracodeIcons.QrCode2,
                        enabled = !busy,
                        onClick = {
                            sheetOpen = false
                            controller.pairDevice(environment)
                        },
                    )
                }
            }
            if (localConnectionId != null) {
                PoracodeSheetAction(
                    label = stringResource(R.string.environments_action_use),
                    icon = PoracodeIcons.OpenInBrowser,
                    enabled = !busy,
                    onClick = {
                        sheetOpen = false
                        onUse(localConnectionId)
                    },
                )
            }
            if (state.access.canManage) {
                if (state.access.canUse || localConnectionId != null) {
                    PoracodeSheetDivider()
                }
                PoracodeSheetAction(
                    label = stringResource(R.string.environments_action_edit),
                    icon = PoracodeIcons.Edit,
                    enabled = !busy,
                    onClick = { sheetOpen = false; onEdit() },
                )
                PoracodeSheetAction(
                    label = stringResource(R.string.environments_action_trust),
                    icon = PoracodeIcons.VerifiedUser,
                    enabled = !busy,
                    onClick = {
                        sheetOpen = false
                        controller.probeTrust(environment.environmentId)
                    },
                )
                PoracodeSheetAction(
                    label = stringResource(R.string.environments_action_adopt),
                    icon = PoracodeIcons.SwapHoriz,
                    enabled = !busy,
                    onClick = { sheetOpen = false; onAdopt() },
                )
                PoracodeSheetAction(
                    label = stringResource(R.string.environments_action_upgrade),
                    icon = PoracodeIcons.SystemUpdate,
                    enabled = !busy,
                    onClick = { sheetOpen = false; onUpgrade() },
                )
                PoracodeSheetDivider()
                PoracodeSheetAction(
                    label = stringResource(R.string.environments_action_delete),
                    icon = PoracodeIcons.Delete,
                    tone = PoracodeTone.Danger,
                    enabled = !busy,
                    onClick = { sheetOpen = false; onDelete() },
                )
            }
        }
    }
}

@Composable
private fun environmentStateText(environment: RemoteEnvironmentProjection): String =
    stringResource(
        when (environment.state) {
            "connecting" -> R.string.environments_state_connecting
            "connected" -> R.string.environments_state_connected
            "error" -> R.string.environments_state_error
            "credential-missing" -> R.string.environments_state_credential_missing
            "owner-unverified" -> R.string.environments_state_owner_unverified
            "identity-changed" -> R.string.environments_state_identity_changed
            "hostkey-mismatch" -> R.string.environments_state_hostkey_mismatch
            "needs-repair" -> R.string.environments_state_needs_repair
            "trust-required" -> R.string.environments_state_trust_required
            else -> R.string.environments_state_disconnected
        },
    )

@Composable
private fun trustStateText(environment: RemoteEnvironmentProjection): String =
    stringResource(
        when (environment.trust.state) {
            "pinned" -> R.string.environments_trust_pinned
            "observed" -> R.string.environments_trust_observed
            else -> R.string.environments_trust_unknown
        },
    )
