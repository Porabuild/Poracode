package com.poracode.app.ui.hosts

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HostRecord
import com.poracode.app.session.HostUiCatalog
import com.poracode.app.transport.RemoteWebSocketClient
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeNavRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun HostList(
    catalog: HostUiCatalog,
    selectedDetail: ClientConnectionId?,
    inSplitSidebar: Boolean,
    selectedConnectionState: RemoteWebSocketClient.ConnectionState,
    onTapHost: (HostRecord) -> Unit,
    onLongPressHost: (HostRecord) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    if (catalog.hosts.isEmpty()) {
        EmptyStateView(
            title = stringResource(R.string.hosts_empty),
            message = stringResource(R.string.hosts_add_description),
            modifier = modifier,
        )
        return
    }
    LazyColumn(
        modifier = modifier.padding(
            horizontal = if (inSplitSidebar) PoracodeMetrics.paneInline else PoracodeMetrics.pageInline,
            vertical = 8.dp,
        ),
        contentPadding = PaddingValues(bottom = if (inSplitSidebar) 16.dp else 96.dp),
        verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
    ) {
        items(catalog.hosts, key = { it.connectionId.value }) { host ->
            val isActive = host.connectionId == catalog.selectedConnectionId
            val isDetailSelected = inSplitSidebar && (
                host.connectionId == selectedDetail ||
                    (selectedDetail == null && isActive)
                )
            val secondary = catalog.lru.firstOrNull { it != catalog.selectedConnectionId } ==
                host.connectionId
            val connectionState = if (isActive) {
                selectedConnectionState
            } else {
                catalog.connectionStates[host.connectionId]
            }
            val statusText = when {
                connectionState != null -> hostConnectionStateLabel(connectionState)
                isActive -> stringResource(R.string.hosts_selected)
                secondary -> stringResource(R.string.hosts_kept_ready)
                else -> stringResource(R.string.socket_idle)
            }
            val details = if (inSplitSidebar) {
                statusText
            } else {
                listOf(hostModeLabel(host), statusText, host.httpBaseUrl).joinToString(" · ")
            }
            PoracodeListRow(
                onClick = { onTapHost(host) },
                onLongClick = { onLongPressHost(host) },
                onLongClickLabel = stringResource(R.string.common_more_actions),
                selected = if (inSplitSidebar) isDetailSelected else isActive,
                containerColor = if (inSplitSidebar) Color.Transparent else null,
            ) {
                Icon(
                    PoracodeIcons.Laptop,
                    contentDescription = null,
                    modifier = Modifier.size(15.dp),
                    tint = if (isDetailSelected) colors.foreground else colors.muted,
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        host.label,
                        style = MaterialTheme.typography.labelLarge.copy(
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(
                                    if (connectionState == RemoteWebSocketClient.ConnectionState.Online) {
                                        colors.success
                                    } else {
                                        colors.muted
                                    },
                                ),
                        )
                        Text(
                            details,
                            style = PoracodeTextStyles.rowDescription,
                            color = colors.muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (isActive) {
                    Icon(
                        PoracodeIcons.Check,
                        contentDescription = stringResource(R.string.hosts_active_badge),
                        modifier = Modifier.size(16.dp),
                        tint = colors.foreground,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HostDetailPanel(
    host: HostRecord?,
    selected: Boolean,
    connectionState: RemoteWebSocketClient.ConnectionState?,
    actionsEnabled: Boolean,
    onSelect: (ClientConnectionId) -> Unit,
    onRename: (HostRecord) -> Unit,
    onOpenProjects: (ClientConnectionId) -> Unit,
    onOpenDesktopSettings: (ClientConnectionId) -> Unit,
    onRemove: (HostRecord) -> Unit,
    modifier: Modifier = Modifier,
    onOpenEnvironments: ((ClientConnectionId) -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    if (host == null) {
        EmptyStateView(
            title = stringResource(R.string.hosts_choose_detail),
            message = stringResource(R.string.hosts_add_description),
            modifier = modifier,
        )
        return
    }
    Column(
        modifier = modifier
            .verticalScroll(rememberScrollState())
            .padding(PoracodeMetrics.pageInlineExpanded),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        PoracodeCard {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    PoracodeIcons.Computer,
                    contentDescription = null,
                    modifier = Modifier.size(20.dp),
                    tint = colors.muted,
                )
                Text(
                    host.label,
                    style = MaterialTheme.typography.headlineSmall,
                    color = colors.foreground,
                    modifier = Modifier.weight(1f).semantics { heading() },
                )
                if (selected) {
                    PoracodeTagChip(text = stringResource(R.string.hosts_active_badge))
                }
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PoracodeTagChip(text = hostModeLabel(host))
                connectionState?.let {
                    PoracodeTagChip(text = hostConnectionStateLabel(it))
                }
            }
            Text(
                if (host.environment != null) {
                    host.environment?.childDesktopId?.let {
                        stringResource(R.string.environments_child_label, it)
                    } ?: stringResource(R.string.environments_child_unverified)
                } else {
                    host.desktopId
                },
                style = PoracodeTextStyles.monoMeta,
                color = colors.muted,
            )
            Text(
                host.httpBaseUrl,
                style = PoracodeTextStyles.rowDescription,
                color = colors.muted,
            )
        }
        PoracodeSectionLabel(stringResource(R.string.hosts_detail_actions))
        PoracodeCard(
            contentPadding = PaddingValues(0.dp),
            verticalSpacing = 0.dp,
        ) {
            PoracodeNavRow(
                title = stringResource(R.string.projects_manage_title),
                icon = PoracodeIcons.Folder,
                showIconTile = false,
                inGroupedCard = true,
                enabled = actionsEnabled,
                onClick = { onOpenProjects(host.connectionId) },
            )
            HorizontalDivider(color = colors.hairlineSoft)
            PoracodeNavRow(
                title = stringResource(R.string.hosts_desktop_settings),
                icon = PoracodeIcons.Settings,
                showIconTile = false,
                inGroupedCard = true,
                enabled = actionsEnabled,
                onClick = { onOpenDesktopSettings(host.connectionId) },
            )
            if (onOpenEnvironments != null && host.environment == null) {
                HorizontalDivider(color = colors.hairlineSoft)
                PoracodeNavRow(
                    title = stringResource(R.string.hosts_environments),
                    icon = PoracodeIcons.Dns,
                    showIconTile = false,
                    inGroupedCard = true,
                    enabled = actionsEnabled,
                    onClick = { onOpenEnvironments(host.connectionId) },
                )
            }
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (!selected) {
                PoracodeActionButton(
                    label = stringResource(R.string.hosts_switch),
                    icon = PoracodeIcons.Computer,
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = actionsEnabled,
                    onClick = { onSelect(host.connectionId) },
                )
            }
            PoracodeActionButton(
                label = stringResource(R.string.hosts_rename),
                icon = PoracodeIcons.Edit,
                variant = PoracodeButtonVariant.Outlined,
                enabled = actionsEnabled,
                onClick = { onRename(host) },
            )
            PoracodeActionButton(
                label = stringResource(R.string.hosts_remove),
                icon = PoracodeIcons.Delete,
                variant = PoracodeButtonVariant.DangerOutlined,
                enabled = actionsEnabled,
                onClick = { onRemove(host) },
            )
        }
    }
}
