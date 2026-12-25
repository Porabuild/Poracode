package com.poracode.app.ui.hosts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HostRecord
import com.poracode.app.protocol.LocalNetworkAccess
import com.poracode.app.protocol.PairingUrl
import com.poracode.app.session.AppSession
import com.poracode.app.ui.components.PoracodeAccentButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeSheetDivider
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.onboarding.CleartextNotice
import com.poracode.app.ui.onboarding.NearbyHostsSection
import com.poracode.app.ui.onboarding.OrDivider
import com.poracode.app.ui.onboarding.PoracodeServiceRecords
import com.poracode.app.ui.onboarding.rememberPoracodeDiscovery
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun AddHostPanel(
    onPair: (AppSession.PairingInput) -> Unit,
    onScan: () -> Unit,
    pairingBusy: Boolean,
    modifier: Modifier = Modifier,
    pairingError: String? = null,
    onDismissError: () -> Unit = {},
    savedNotice: String? = null,
    onDismissSavedNotice: () -> Unit = {},
) {
    // Pairing link and one-time token stay in-memory (not saved to instance state);
    // base URL is non-secret and survives rotation/fold.
    var link by remember { mutableStateOf("") }
    var endpoint by rememberSaveable { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    val discovery = rememberPoracodeDiscovery()
    val cleartextLan = remember(link, endpoint, token) {
        LocalNetworkAccess.pairingEndpoint(link, endpoint, token)
            ?.let(PairingUrl::isCleartextLanUrl) == true
    }

    Column(
        modifier
            .fillMaxSize()
            .navigationBarsPadding()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(PoracodeMetrics.pageInlineExpanded),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            stringResource(R.string.hosts_add),
            style = MaterialTheme.typography.headlineSmall,
            color = PoracodeTheme.colors.foreground,
            modifier = Modifier.semantics { heading() },
        )
        Text(
            stringResource(R.string.hosts_add_description),
            style = MaterialTheme.typography.bodyMedium,
            color = PoracodeTheme.colors.muted,
        )
        pairingError?.let { message ->
            PoracodeStatusBanner(
                message = message,
                tone = PoracodeBannerTone.Danger,
                icon = PoracodeIcons.ErrorOutline,
                actionLabel = stringResource(R.string.thread_lifecycle_close),
                onAction = onDismissError,
            )
        }
        savedNotice?.let { notice ->
            PoracodeStatusBanner(
                message = notice,
                tone = PoracodeBannerTone.Info,
                icon = PoracodeIcons.CheckCircle,
                actionLabel = stringResource(R.string.thread_lifecycle_close),
                onAction = onDismissSavedNotice,
            )
        }
        PoracodeAccentButton(
            onClick = onScan,
            enabled = !pairingBusy,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Icon(PoracodeIcons.QrCodeScanner, contentDescription = null)
            Text(stringResource(R.string.pair_scan_card_title), Modifier.padding(start = 8.dp))
        }
        PoracodeTextField(
            link,
            { link = it },
            label = { Text(stringResource(R.string.pairing_link_label)) },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            enabled = !pairingBusy,
            modifier = Modifier.fillMaxWidth(),
        )
        if (discovery != null) {
            OrDivider()
            val discoveredHosts by discovery.hosts.collectAsStateWithLifecycle()
            val scanning by discovery.scanning.collectAsStateWithLifecycle()
            NearbyHostsSection(
                hosts = discoveredHosts,
                scanning = scanning,
                enabled = !pairingBusy,
                onToggleScan = {
                    if (scanning) discovery.stop() else discovery.start()
                },
                onSelect = { discovered ->
                    PoracodeServiceRecords.endpoint(discovered.host, discovered.port)
                        ?.let { endpoint = it }
                },
            )
            OrDivider()
        }
        PoracodeTextField(
            endpoint,
            { endpoint = it },
            label = { Text(stringResource(R.string.server_base_url)) },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            enabled = !pairingBusy,
            modifier = Modifier.fillMaxWidth(),
        )
        PoracodeTextField(
            token,
            { token = it },
            label = { Text(stringResource(R.string.one_time_pairing_token)) },
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            enabled = !pairingBusy,
            modifier = Modifier.fillMaxWidth(),
        )
        if (cleartextLan) {
            CleartextNotice()
        }
        PoracodeAccentButton(
            onClick = { onPair(AppSession.PairingInput(link, endpoint, token)) },
            enabled = !pairingBusy && (
                link.isNotBlank() || (endpoint.isNotBlank() && token.isNotBlank())
                ),
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.hosts_add_action)) }
    }
}

@Composable
internal fun HostActionsSheet(
    host: HostRecord,
    selected: Boolean,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onSelect: (ClientConnectionId) -> Unit,
    onRename: (HostRecord) -> Unit,
    onOpenProjects: (ClientConnectionId) -> Unit,
    onOpenDesktopSettings: (ClientConnectionId) -> Unit,
    onOpenEnvironments: ((ClientConnectionId) -> Unit)? = null,
    onRemove: (HostRecord) -> Unit,
) {
    PoracodeSheet(onDismissRequest = onDismiss, title = host.label) {
        if (!selected) {
            PoracodeSheetAction(
                label = stringResource(R.string.hosts_switch),
                icon = PoracodeIcons.Computer,
                enabled = enabled,
                onClick = { onSelect(host.connectionId) },
            )
        }
        PoracodeSheetAction(
            label = stringResource(R.string.hosts_rename),
            icon = PoracodeIcons.Edit,
            enabled = enabled,
            onClick = { onRename(host) },
        )
        PoracodeSheetAction(
            label = stringResource(R.string.projects_manage_title),
            icon = PoracodeIcons.Folder,
            enabled = enabled,
            onClick = { onOpenProjects(host.connectionId) },
        )
        PoracodeSheetAction(
            label = stringResource(R.string.hosts_desktop_settings),
            icon = PoracodeIcons.Settings,
            enabled = enabled,
            onClick = { onOpenDesktopSettings(host.connectionId) },
        )
        if (onOpenEnvironments != null && host.environment == null) {
            PoracodeSheetAction(
                label = stringResource(R.string.hosts_environments),
                icon = PoracodeIcons.Dns,
                enabled = enabled,
                onClick = { onOpenEnvironments(host.connectionId) },
            )
        }
        PoracodeSheetDivider()
        PoracodeSheetAction(
            label = stringResource(R.string.hosts_remove),
            icon = PoracodeIcons.Delete,
            tone = PoracodeTone.Danger,
            enabled = enabled,
            onClick = { onRemove(host) },
        )
    }
}
