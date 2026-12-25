package com.poracode.app.ui.remoteintegrations

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.remoteintegrations.ScheduleRun
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeTextField
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun ScheduleActionChoice(action: String, onChange: (String) -> Unit) {
    AutomationChoice(
        R.string.automations_action,
        action,
        listOf(
            "agent" to stringResource(R.string.remote_integrations_agent),
            "shell" to stringResource(R.string.automations_shell_command),
        ),
        onChange,
    )
}

@Composable
internal fun ScheduleCommandField(command: String, onChange: (String) -> Unit) {
    PoracodeTextField(
        value = command,
        onValueChange = onChange,
        label = { Text(stringResource(R.string.automations_command)) },
        modifier = Modifier.fillMaxWidth(),
        minLines = 3,
        singleLine = false,
        textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.None,
            autoCorrectEnabled = false,
        ),
    )
    Text(
        stringResource(R.string.automations_command_note),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** Terminal output as it was printed, scrolling sideways instead of wrapping columns. */
@Composable
internal fun ScheduleCommandOutput(run: ScheduleRun) {
    val output = run.summary?.trimEnd().orEmpty()
    if (output.isEmpty()) {
        if (run.completedAt != null) Text(stringResource(R.string.automations_command_no_output))
        return
    }
    Text(
        output,
        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
        softWrap = false,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ScheduleEndField(endsAt: String?, onChange: (String?) -> Unit) {
    var showPicker by remember { mutableStateOf(false) }
    val end = endsAt?.let(::scheduleEndDay)
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(stringResource(R.string.automations_ends))
        PoracodeActionButton(
            label = endsAt?.let { scheduleEndLabel(it) } ?: stringResource(R.string.automations_never),
            variant = PoracodeButtonVariant.Outlined,
            onClick = { showPicker = true },
        )
    }
    if (!showPicker) return
    val initial = end ?: LocalDate.now().plusDays(DEFAULT_END_DAYS)
    val state = rememberDatePickerState(
        // The picker works in UTC days.
        initialSelectedDateMillis = initial.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
    )
    DatePickerDialog(
        onDismissRequest = { showPicker = false },
        confirmButton = {
            TextButton(onClick = {
                val day = state.selectedDateMillis?.let {
                    Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate()
                }
                // An agent can save an exact time; keep it unless the day was changed.
                if (day != null && day != end) onChange(scheduleEndOfDay(day))
                showPicker = false
            }) { Text(stringResource(R.string.remote_integrations_save)) }
        },
        dismissButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = {
                    onChange(null)
                    showPicker = false
                }) { Text(stringResource(R.string.automations_never)) }
                TextButton(onClick = { showPicker = false }) {
                    Text(stringResource(R.string.remote_integrations_cancel))
                }
            }
        },
    ) { DatePicker(state = state) }
}

private const val DEFAULT_END_DAYS = 30L

/** The last moment of a local day, in the contract's UTC format. */
internal fun scheduleEndOfDay(day: LocalDate, zone: ZoneId = ZoneId.systemDefault()): String =
    DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
        .format(day.atTime(LocalTime.of(23, 59, 59, 999_000_000)).atZone(zone))

internal fun scheduleEndDay(endsAt: String, zone: ZoneId = ZoneId.systemDefault()): LocalDate? =
    runCatching { Instant.parse(endsAt).atZone(zone).toLocalDate() }.getOrNull()

@Composable
internal fun scheduleEndLabel(endsAt: String): String =
    scheduleEndDay(endsAt)?.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)) ?: endsAt
