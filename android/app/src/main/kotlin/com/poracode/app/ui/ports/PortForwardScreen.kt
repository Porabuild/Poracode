package com.poracode.app.ui.ports

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ports.ActivePortForward
import com.poracode.app.model.ports.PortForwardFailure
import com.poracode.app.session.ports.PortForwardController
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeBottomBar
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeCircleButton
import com.poracode.app.ui.components.PoracodeHazeHost
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.PoracodeTone
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PortForwardScreen(
    controller: PortForwardController,
    onBack: () -> Unit,
    openBrowser: (String) -> Unit,
    embeddedInInspector: Boolean = false,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var portText by rememberSaveable { mutableStateOf("") }
    var showStart by rememberSaveable { mutableStateOf(false) }
    var actionsForward by remember { mutableStateOf<ActivePortForward?>(null) }
    var confirmingStop by remember { mutableStateOf<ActivePortForward?>(null) }
    var copiedNotice by remember { mutableStateOf(false) }
    val port = portText.toIntOrNull()
    val colors = PoracodeTheme.colors
    val backModifier = rememberPredictiveBackModifier(enabled = !embeddedInInspector, onBack = onBack)
    val activeTargetPorts = remember(state.forwards) {
        state.forwards.mapTo(hashSetOf()) { it.targetPort }
    }
    val visibleDetected = remember(state.detected, activeTargetPorts) {
        state.detected.filterNot { it.port in activeTargetPorts }
    }

    fun copyToClipboard(text: String) {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        clipboard?.setPrimaryClip(ClipData.newPlainText("Poracode Port Forward", text))
        copiedNotice = true
    }

    LaunchedEffect(controller) { controller.refresh() }

    Scaffold(
        modifier = backModifier,
        contentWindowInsets = if (embeddedInInspector) {
            WindowInsets(0, 0, 0, 0)
        } else {
            ScaffoldDefaults.contentWindowInsets
        },
        topBar = {
            if (!embeddedInInspector) {
                PoracodeTopAppBar(
                    title = { Text(stringResource(R.string.ports_title)) },
                    navigationIcon = {
                        IconButton(onClick = onBack) {
                            Icon(
                                PoracodeIcons.ArrowBack,
                                contentDescription = stringResource(R.string.ports_back),
                            )
                        }
                    },
                )
            }
        },
    ) { padding ->
        val fontScale = LocalDensity.current.fontScale
        BoxWithConstraints(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .consumeWindowInsets(padding),
        ) {
            val isExpanded = maxWidth >= 840.dp && fontScale < 1.5f
            PoracodeHazeHost(enabled = !isExpanded) { backdrop ->
                PoracodeCenteredDetail(maxWidth = 720.dp) {
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = if (isExpanded) 24.dp else PoracodeMetrics.pageInline)
                            .then(backdrop),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (isExpanded) {
                            item("tablet-actions") {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                                ) {
                                    PoracodeActionButton(
                                        label = stringResource(R.string.ports_refresh),
                                        icon = PoracodeIcons.Refresh,
                                        variant = PoracodeButtonVariant.Tonal,
                                        enabled = !state.loading,
                                        onClick = controller::refresh,
                                    )
                                    PoracodeActionButton(
                                        label = stringResource(R.string.ports_forward_port),
                                        icon = PoracodeIcons.Add,
                                        variant = PoracodeButtonVariant.PrimaryNeutral,
                                        onClick = { showStart = true },
                                    )
                                }
                            }
                        }
                        item {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                stringResource(R.string.ports_intro),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.muted,
                            )
                        }

                        if (copiedNotice) {
                            item("copied-notice") {
                                PoracodeStatusBanner(
                                    message = stringResource(R.string.ports_copied_notice),
                                    tone = PoracodeBannerTone.Info,
                                    onDismiss = { copiedNotice = false },
                                    dismissContentDescription = stringResource(R.string.ports_dismiss),
                                )
                            }
                        }

                        state.failure?.let { failure ->
                            item {
                                PoracodeStatusBanner(
                                    message = failureLabel(failure),
                                    tone = PoracodeBannerTone.Danger,
                                    actionLabel = stringResource(R.string.ports_dismiss),
                                    onAction = controller::clearFailure,
                                )
                            }
                        }

                        item {
                            PoracodeSectionLabel(
                                stringResource(R.string.ports_active),
                                Modifier.padding(top = 6.dp),
                            )
                        }
                        if (state.forwards.isEmpty()) {
                            item { EmptyText(stringResource(R.string.ports_no_active)) }
                        } else {
                            items(
                                items = state.forwards,
                                key = ActivePortForward::id,
                                contentType = { "active-forward" },
                            ) { forward ->
                                ActiveForwardRow(
                                    forward = forward,
                                    busy = forward.id in state.busyForwardIds,
                                    onOpen = { controller.open(forward.id, openBrowser) },
                                    onStop = { confirmingStop = forward },
                                    onShowActions = { actionsForward = forward },
                                )
                            }
                        }

                        item {
                            PoracodeSectionLabel(
                                stringResource(R.string.ports_detected),
                                Modifier.padding(top = 6.dp),
                            )
                        }
                        if (visibleDetected.isEmpty()) {
                            item { EmptyText(stringResource(R.string.ports_no_detected)) }
                        } else {
                            items(
                                items = visibleDetected,
                                key = { "detected-${it.port}" },
                                contentType = { "detected-port" },
                            ) { detected ->
                                DetectedPortRow(
                                    port = detected,
                                    enabled = !state.starting,
                                    onForward = { controller.start(detected.port, openBrowser) },
                                )
                            }
                        }
                        item { Spacer(Modifier.height(if (isExpanded) 24.dp else 96.dp)) }
                    }
                }
                if (!isExpanded) {
                    PoracodeBottomBar(
                        Modifier.align(Alignment.BottomCenter),
                        leading = {
                            PoracodeCircleButton(
                                icon = PoracodeIcons.Refresh,
                                contentDescription = stringResource(R.string.ports_refresh),
                                onClick = controller::refresh,
                                enabled = !state.loading,
                            )
                        },
                        trailing = {
                            PoracodeCircleButton(
                                icon = PoracodeIcons.Add,
                                contentDescription = stringResource(R.string.ports_forward_port),
                                onClick = { showStart = true },
                            )
                        },
                    )
                }
            }
            if (showStart) {
                    PoracodeSheet(
                        onDismissRequest = { showStart = false },
                        title = stringResource(R.string.ports_forward_a_port),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .imePadding(),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            PoracodeTextField(
                                value = portText,
                                onValueChange = { value ->
                                    portText = value.filter(Char::isDigit).take(5)
                                },
                                label = { Text(stringResource(R.string.ports_target_port)) },
                                singleLine = true,
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            PoracodeActionButton(
                                label = stringResource(R.string.ports_start_open),
                                variant = PoracodeButtonVariant.PrimaryNeutral,
                                enabled = port in 1..65_535 && !state.starting,
                                onClick = {
                                    port?.let { controller.start(it, openBrowser) }
                                    showStart = false
                                },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
        }
    }

    actionsForward?.let { forward ->
        val busy = forward.id in state.busyForwardIds
        PoracodeSheet(
            onDismissRequest = { actionsForward = null },
            title = stringResource(R.string.ports_actions_title),
        ) {
            PoracodeSheetAction(
                label = stringResource(R.string.ports_open),
                icon = PoracodeIcons.NorthEast,
                enabled = !busy,
                onClick = {
                    actionsForward = null
                    controller.open(forward.id, openBrowser)
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.ports_copy_link),
                icon = PoracodeIcons.ContentCopy,
                enabled = !busy,
                onClick = {
                    actionsForward = null
                    controller.open(forward.id) { url -> copyToClipboard(url) }
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.ports_copy_raw_address),
                icon = PoracodeIcons.Link,
                enabled = !busy,
                onClick = {
                    actionsForward = null
                    copyToClipboard("http://localhost:${forward.listenPort}")
                },
            )
            PoracodeSheetAction(
                label = stringResource(R.string.ports_stop),
                icon = PoracodeIcons.Close,
                tone = PoracodeTone.Danger,
                enabled = !busy,
                onClick = {
                    actionsForward = null
                    confirmingStop = forward
                },
            )
        }
    }

    confirmingStop?.let { forward ->
        AlertDialog(
            onDismissRequest = { confirmingStop = null },
            title = { Text(stringResource(R.string.ports_stop_confirm_title)) },
            text = {
                Text(
                    stringResource(
                        R.string.ports_stop_confirm_message,
                        forward.listenPort,
                        forward.targetPort,
                    ),
                )
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.ports_stop),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        confirmingStop = null
                        controller.stop(forward.id)
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { confirmingStop = null }) {
                    Text(stringResource(R.string.settings_global_mcp_cancel))
                }
            },
        )
    }
}

@Composable
private fun EmptyText(value: String) = Text(
    value,
    style = MaterialTheme.typography.bodySmall,
    color = PoracodeTheme.colors.muted,
)

@Composable
private fun failureLabel(failure: PortForwardFailure): String = stringResource(
    when (failure) {
        PortForwardFailure.Offline -> R.string.ports_failure_offline
        PortForwardFailure.MissingScope -> R.string.ports_failure_scope
        PortForwardFailure.Unauthorized -> R.string.ports_failure_auth
        PortForwardFailure.NotFound -> R.string.ports_failure_not_found
        PortForwardFailure.InvalidInput -> R.string.ports_failure_input
        PortForwardFailure.InvalidResponse -> R.string.ports_failure_response
        PortForwardFailure.BrowserUnavailable -> R.string.ports_failure_browser_unavailable
        PortForwardFailure.AmbiguousDelivery -> R.string.ports_failure_ambiguous
        PortForwardFailure.Unavailable -> R.string.ports_failure_unavailable
    },
)
