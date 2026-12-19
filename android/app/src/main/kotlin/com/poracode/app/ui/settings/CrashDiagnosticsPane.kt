package com.poracode.app.ui.settings

import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.text.DateFormat
import java.util.Date

@Composable
internal fun DeviceDiagnosticsPane(modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val manager = (context.applicationContext as? PoracodeApplication)?.diagnostics
    if (manager == null) {
        EmptyStateView(
            title = stringResource(R.string.diagnostics_title),
            message = stringResource(R.string.diagnostics_unavailable),
            modifier = modifier,
        )
        return
    }
    val enabled by manager.enabled.collectAsStateWithLifecycle()
    val reports by manager.reports.collectAsStateWithLifecycle()
    val colors = PoracodeTheme.colors
    var confirmDeleteAll by remember { mutableStateOf(false) }

    LaunchedEffect(manager) { manager.reload() }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "toggle") {
            SettingsCard {
                SettingsSwitchRow(
                    label = stringResource(R.string.diagnostics_capture_toggle),
                    checked = enabled,
                    onChange = manager::setCaptureEnabled,
                    description = stringResource(R.string.diagnostics_capture_description),
                )
            }
        }
        if (reports.isNotEmpty()) {
            item(key = "actions") {
                val shareSubject = stringResource(R.string.diagnostics_share_subject)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PoracodeActionButton(
                        label = stringResource(R.string.diagnostics_share),
                        variant = PoracodeButtonVariant.Tonal,
                        onClick = {
                            val raw = manager.exportJson()
                            val bounded = if (raw.length > MAX_SHARE_CHARS) {
                                raw.take(MAX_SHARE_CHARS) + "\n…"
                            } else {
                                raw
                            }
                            val share = Intent(Intent.ACTION_SEND).apply {
                                type = "application/json"
                                putExtra(Intent.EXTRA_SUBJECT, shareSubject)
                                putExtra(Intent.EXTRA_TEXT, bounded)
                            }
                            runCatching {
                                context.startActivity(Intent.createChooser(share, null))
                            }
                        },
                        modifier = Modifier.weight(1f),
                    )
                    PoracodeActionButton(
                        label = stringResource(R.string.diagnostics_delete_all),
                        variant = PoracodeButtonVariant.DangerOutlined,
                        onClick = { confirmDeleteAll = true },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
        if (reports.isEmpty()) {
            item(key = "empty") {
                Text(
                    stringResource(R.string.diagnostics_empty),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
        } else {
            items(reports, key = { it.id }) { report ->
                PoracodeCard {
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            "${report.kind.uppercase()} · v${report.appVersion} (${report.appBuild})",
                            style = PoracodeTextStyles.rowTitle,
                            color = colors.foreground,
                        )
                        Text(
                            DateFormat.getDateTimeInstance().format(Date(report.timestampEpochMs)),
                            style = PoracodeTextStyles.rowMeta,
                            color = colors.muted,
                        )
                        report.exceptionClass?.let {
                            Text(it, style = PoracodeTextStyles.rowDescription, color = colors.muted)
                        }
                        report.exitReason?.let { reason ->
                            val reasonText = reason.toString()
                            val status = report.exitStatus
                            Text(
                                if (status != null) {
                                    stringResource(
                                        R.string.diagnostics_exit_summary,
                                        reasonText,
                                        status,
                                    )
                                } else {
                                    reasonText
                                },
                                style = PoracodeTextStyles.rowMeta,
                                color = colors.muted,
                            )
                        }
                    }
                }
            }
        }
    }

    if (confirmDeleteAll) {
        AlertDialog(
            onDismissRequest = { confirmDeleteAll = false },
            title = { Text(stringResource(R.string.diagnostics_delete_all_title)) },
            text = { Text(stringResource(R.string.diagnostics_delete_all_message)) },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.diagnostics_delete_all),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        confirmDeleteAll = false
                        manager.deleteAll()
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { confirmDeleteAll = false }) {
                    Text(stringResource(R.string.cancel_pair_button))
                }
            },
        )
    }
}

private const val MAX_SHARE_CHARS = 128 * 1024
