package com.poracode.app.ui.ports

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ports.ActivePortForward
import com.poracode.app.model.ports.DetectedPort
import com.poracode.app.model.ports.DetectedPortProtocol
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun DetectedPortRow(
    port: DetectedPort,
    enabled: Boolean,
    onForward: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeListRow(
        onClick = onForward,
        enabled = enabled,
        onClickLabel = stringResource(R.string.ports_forward_port),
    ) {
        Icon(
            PoracodeIcons.SettingsEthernet,
            contentDescription = null,
            modifier = Modifier.size(15.dp),
            tint = colors.muted,
        )
        Column(Modifier.weight(1f)) {
            Text(
                "localhost:${port.port}",
                style = MaterialTheme.typography.labelLarge,
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                port.label ?: stringResource(
                    if (port.protocol == DetectedPortProtocol.Http) {
                        R.string.ports_protocol_http
                    } else {
                        R.string.ports_protocol_unknown
                    },
                ),
                style = PoracodeTextStyles.rowDescription,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Icon(
            PoracodeIcons.NorthEast,
            contentDescription = null,
            modifier = Modifier.size(14.dp),
            tint = colors.muted,
        )
    }
}

@Composable
internal fun ActiveForwardRow(
    forward: ActivePortForward,
    busy: Boolean,
    onOpen: () -> Unit,
    onStop: () -> Unit,
    onShowActions: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val stopLabel = stringResource(R.string.ports_stop)
    PoracodeListRow(
        onClick = onOpen,
        onLongClick = onShowActions,
        onClickLabel = stringResource(R.string.ports_open),
        onLongClickLabel = stringResource(R.string.ports_row_actions_label, forward.listenPort),
        enabled = !busy,
    ) {
        Icon(
            PoracodeIcons.SettingsEthernet,
            contentDescription = null,
            modifier = Modifier.size(15.dp),
            tint = colors.muted,
        )
        Column(Modifier.weight(1f)) {
            Text(
                stringResource(R.string.ports_port_title, forward.targetPort),
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                stringResource(R.string.ports_desktop_subtitle, forward.targetPort, forward.listenPort),
                style = PoracodeTextStyles.rowDescription,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        PoracodeIconButton(
            icon = PoracodeIcons.NorthEast,
            contentDescription = stringResource(R.string.ports_open),
            onClick = onOpen,
            enabled = !busy,
            tint = colors.muted,
        )
        if (busy) {
            Box(
                Modifier
                    .size(PoracodeMetrics.tapTarget)
                    .semantics {
                        contentDescription = stopLabel
                    },
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 2.dp,
                    color = colors.muted,
                )
            }
        } else {
            PoracodeIconButton(
                icon = PoracodeIcons.Close,
                contentDescription = stopLabel,
                onClick = onStop,
                enabled = !busy,
                tint = colors.muted,
            )
        }
    }
}
