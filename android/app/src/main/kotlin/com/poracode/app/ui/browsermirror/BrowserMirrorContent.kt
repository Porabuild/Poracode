package com.poracode.app.ui.browsermirror

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.browsermirror.BrowserMirrorAvailability
import com.poracode.app.session.browsermirror.BrowserMirrorController
import com.poracode.app.session.browsermirror.BrowserMirrorFailure
import com.poracode.app.session.browsermirror.BrowserMirrorUiState
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeIcons

@Composable
internal fun BrowserContent(
    state: BrowserMirrorUiState,
    address: String,
    setAddress: (String) -> Unit,
    controller: BrowserMirrorController,
    modifier: Modifier,
    viewportMode: BrowserViewportMode = BrowserViewportMode.Fit,
    onToggleViewportMode: () -> Unit = {},
) {
    Column(modifier.imePadding().padding(horizontal = 8.dp)) {
        BrowserToolbar(state, address, setAddress, controller, viewportMode, onToggleViewportMode)
        BrowserStatus(state, controller)
        BrowserFrameSurface(
            frame = state.frame,
            controller = controller,
            viewportMode = viewportMode,
            modifier = Modifier.fillMaxWidth().weight(1f).heightIn(min = 180.dp),
        )
        BrowserInputProxy(controller)
        Text(
            stringResource(R.string.browser_mirror_privacy_notice),
            style = MaterialTheme.typography.bodySmall,
            color = com.poracode.app.ui.theme.PoracodeTheme.colors.muted,
            modifier = Modifier.padding(top = 4.dp, bottom = 4.dp),
        )
    }
}

@Composable
private fun BrowserToolbar(
    state: BrowserMirrorUiState,
    address: String,
    setAddress: (String) -> Unit,
    controller: BrowserMirrorController,
    viewportMode: BrowserViewportMode,
    onToggleViewportMode: () -> Unit,
) {
    val tab = state.browser.activeTab
    val fontScale = LocalDensity.current.fontScale
    var navMenuOpen by remember { mutableStateOf(false) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val compactNav = maxWidth < 420.dp || fontScale >= 1.3f
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (compactNav) {
                Box {
                    IconButton(onClick = { navMenuOpen = true }, enabled = tab != null) {
                        Icon(PoracodeIcons.MoreVert, contentDescription = stringResource(R.string.home_more))
                    }
                    DropdownMenu(
                        expanded = navMenuOpen,
                        onDismissRequest = { navMenuOpen = false },
                    ) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.browser_mirror_back)) },
                            enabled = tab?.canGoBack == true,
                            onClick = {
                                navMenuOpen = false
                                tab?.let { controller.launchCommand(BrowserMirrorUiAction.Back(it.tabId).toCommand()) }
                            },
                        )
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.browser_mirror_forward)) },
                            enabled = tab?.canGoForward == true,
                            onClick = {
                                navMenuOpen = false
                                tab?.let { controller.launchCommand(BrowserMirrorUiAction.Forward(it.tabId).toCommand()) }
                            },
                        )
                    }
                }
            } else {
                IconButton(
                    onClick = { tab?.let { controller.launchCommand(BrowserMirrorUiAction.Back(it.tabId).toCommand()) } },
                    enabled = tab?.canGoBack == true,
                ) {
                    Icon(PoracodeIcons.ArrowBack, contentDescription = stringResource(R.string.browser_mirror_back))
                }
                IconButton(
                    onClick = { tab?.let { controller.launchCommand(BrowserMirrorUiAction.Forward(it.tabId).toCommand()) } },
                    enabled = tab?.canGoForward == true,
                ) {
                    Icon(PoracodeIcons.ArrowForward, contentDescription = stringResource(R.string.browser_mirror_forward))
                }
            }
            IconButton(
                onClick = { tab?.let { controller.launchCommand(BrowserMirrorUiAction.Reload(it.tabId).toCommand()) } },
                enabled = tab != null,
            ) {
                Icon(PoracodeIcons.Refresh, contentDescription = stringResource(R.string.browser_mirror_reload))
            }
            PoracodeTextField(
                value = address,
                onValueChange = setAddress,
                label = { Text(stringResource(R.string.browser_mirror_address)) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                keyboardActions = KeyboardActions(
                    onGo = {
                        tab?.takeIf { address.isNotBlank() }?.let {
                            controller.launchCommand(BrowserMirrorUiAction.Navigate(it.tabId, address).toCommand())
                        }
                    },
                ),
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onToggleViewportMode, enabled = tab != null) {
                Icon(
                    if (viewportMode == BrowserViewportMode.Fit) PoracodeIcons.Maximize2 else PoracodeIcons.WrapText,
                    contentDescription = stringResource(
                        if (viewportMode == BrowserViewportMode.Fit) {
                            R.string.browser_mirror_viewport_actual
                        } else {
                            R.string.browser_mirror_viewport_fit
                        },
                    ),
                )
            }
        }
    }
}

@Composable
private fun BrowserStatus(state: BrowserMirrorUiState, controller: BrowserMirrorController) {
    val tabsEmpty = state.browser.tabs.isEmpty()
    val text = when {
        state.loading -> stringResource(R.string.browser_mirror_loading)
        state.failure == BrowserMirrorFailure.NoSession ->
            stringResource(R.string.browser_mirror_no_session)
        state.failure == BrowserMirrorFailure.Offline ->
            stringResource(R.string.browser_mirror_offline)
        state.failure == BrowserMirrorFailure.NotReady ->
            stringResource(R.string.browser_mirror_not_ready)
        state.failure == BrowserMirrorFailure.ReadDenied ||
            state.failure == BrowserMirrorFailure.OperateDenied ->
            stringResource(R.string.browser_mirror_permission_denied)
        state.failure == BrowserMirrorFailure.AmbiguousCommand ->
            stringResource(R.string.browser_mirror_refreshing_after_command)
        state.failure == BrowserMirrorFailure.Remote ->
            stringResource(R.string.browser_mirror_remote_error)
        tabsEmpty -> stringResource(R.string.browser_mirror_empty)
        !state.watching -> stringResource(R.string.browser_mirror_stopped)
        state.mirrorStatus?.availability == BrowserMirrorAvailability.Starting ->
            stringResource(R.string.browser_mirror_starting)
        state.mirrorStatus?.availability == BrowserMirrorAvailability.Unavailable ->
            stringResource(R.string.browser_mirror_unavailable)
        state.frame == null -> stringResource(R.string.browser_mirror_waiting_frame)
        else -> null
    } ?: return

    if (state.loading) {
        Row(
            Modifier.fillMaxWidth().padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            Text(
                text,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(start = 8.dp).weight(1f),
            )
        }
    } else {
        val recoverable = state.failure != null ||
            state.mirrorStatus?.availability == BrowserMirrorAvailability.Unavailable ||
            tabsEmpty ||
            !state.watching
        val tone = when {
            state.failure != null -> PoracodeBannerTone.Danger
            state.mirrorStatus?.availability == BrowserMirrorAvailability.Unavailable ->
                PoracodeBannerTone.Warning
            else -> PoracodeBannerTone.Info
        }
        PoracodeStatusBanner(
            message = text,
            tone = tone,
            actionLabel = if (recoverable) stringResource(R.string.browser_mirror_retry) else null,
            onAction = if (recoverable) {
                {
                    if (!state.watching) controller.requestWatch()
                    controller.launchRefresh()
                }
            } else {
                null
            },
            modifier = Modifier.padding(vertical = 4.dp),
        )
    }
}
