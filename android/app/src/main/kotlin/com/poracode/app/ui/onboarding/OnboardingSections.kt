package com.poracode.app.ui.onboarding

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.session.AppSession
import com.poracode.app.ui.components.PoracodeAccentButton
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Repair banners for phases that must not be bypassed. Built on [PoracodeStatusBanner]
 * so both Light and Dark themes maintain crisp WCAG contrast.
 */
@Composable
internal fun OnboardingRepairBanners(
    state: AppSession.UiState,
    protocolIncompatible: Boolean,
    localStoreInconsistent: Boolean,
) {
    if (localStoreInconsistent || state.phase == AppSession.Phase.LocalStoreInconsistent) {
        PoracodeStatusBanner(
            title = stringResource(R.string.local_store_inconsistent_title),
            message = stringResource(R.string.local_store_inconsistent_message),
            tone = PoracodeBannerTone.Danger,
            icon = PoracodeIcons.ErrorOutline,
        )
    }
    if (protocolIncompatible || state.phase == AppSession.Phase.ProtocolIncompatible) {
        PoracodeStatusBanner(
            title = stringResource(R.string.protocol_incompatible_title),
            message = stringResource(R.string.protocol_incompatible_message),
            tone = PoracodeBannerTone.Warning,
            icon = PoracodeIcons.WarningAmber,
        )
    }
    if (state.sessionExpired || state.phase == AppSession.Phase.SessionExpired) {
        PoracodeStatusBanner(
            title = stringResource(R.string.session_expired_title),
            message = stringResource(R.string.session_expired_message),
            tone = PoracodeBannerTone.Danger,
            icon = PoracodeIcons.Lock,
        )
    }
}

@Composable
internal fun OrDivider() {
    val colors = PoracodeTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        HorizontalDivider(modifier = Modifier.weight(1f), color = colors.hairline)
        Text(
            stringResource(R.string.or_divider),
            modifier = Modifier.padding(horizontal = 12.dp),
            style = MaterialTheme.typography.labelMedium,
            color = colors.muted,
        )
        HorizontalDivider(modifier = Modifier.weight(1f), color = colors.hairline)
    }
}

/** Inline warning shown when the resolved endpoint is cleartext LAN HTTP. */
@Composable
internal fun CleartextNotice() {
    val colors = PoracodeTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            PoracodeIcons.WarningAmber,
            contentDescription = null,
            modifier = Modifier.size(18.dp),
            tint = colors.warning,
        )
        Text(
            stringResource(R.string.pair_cleartext_warning),
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
        )
    }
}

@Composable
internal fun PairingErrorText(error: String) {
    val errorCd = stringResource(R.string.error_prefix, error)
    Text(
        error,
        color = PoracodeTheme.colors.danger,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.semantics {
            contentDescription = errorCd
            liveRegion = LiveRegionMode.Polite
        },
    )
}

@Composable
internal fun ConnectButton(
    isPairing: Boolean,
    onClick: () -> Unit,
) {
    val connectCd = stringResource(R.string.connect_button)
    PoracodeAccentButton(
        onClick = onClick,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .semantics { contentDescription = connectCd },
        enabled = !isPairing,
        shape = RoundedCornerShape(PoracodeRadius.control),
    ) {
        if (isPairing) {
            CircularProgressIndicator(
                modifier = Modifier.size(20.dp),
                strokeWidth = 2.dp,
                color = PoracodeTheme.colors.accentForeground,
            )
        } else {
            Text(stringResource(R.string.connect_button))
        }
    }
}

/** Forget/disconnect action kept outside the disclosure for recovery in repair phases. */
@Composable
internal fun DisconnectButton(
    forgetInsteadOfDisconnect: Boolean,
    enabled: Boolean,
    onUnpair: () -> Unit,
) {
    val label = if (forgetInsteadOfDisconnect) {
        stringResource(R.string.session_expired_forget)
    } else {
        stringResource(R.string.disconnect)
    }
    PoracodeActionButton(
        label = label,
        onClick = onUnpair,
        enabled = enabled,
        variant = PoracodeButtonVariant.DangerOutlined,
        modifier = Modifier
            .fillMaxWidth()
            .semantics { contentDescription = label },
    )
}
