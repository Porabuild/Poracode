package com.poracode.app.ui.terminal

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.terminal.TerminalConnectionPhase
import com.poracode.app.model.terminal.TerminalProcessState
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.launch

/**
 * Reusable terminal composer + full virtual key accessory, shared by
 * the inline [RichTerminalPane] dock and Tabletop posture's bottom control surface.
 */
@Composable
internal fun RichTerminalControlsDock(
    runtime: RichChatSessionRuntime,
    canOperate: Boolean,
    projectLocation: ProjectLocation?,
    modifier: Modifier = Modifier,
    onStartTerminal: (() -> Unit)? = null,
    applyNavigationBarsPadding: Boolean = false,
    applyImePadding: Boolean = false,
) {
    val state by runtime.terminal.state.collectAsStateWithLifecycle()
    val cursor = state.cursor
    val scope = rememberCoroutineScope()
    val colors = PoracodeTheme.colors
    val keyboardController = LocalSoftwareKeyboardController.current
    val leaseKey = state.lease?.terminalId ?: "none"
    var input by rememberSaveable(leaseKey) { mutableStateOf("") }
    var ctrlModifierActive by rememberSaveable(leaseKey) { mutableStateOf(false) }
    var shiftModifierActive by rememberSaveable(leaseKey) { mutableStateOf(false) }
    var altModifierActive by rememberSaveable(leaseKey) { mutableStateOf(false) }
    var keyboardShown by rememberSaveable(leaseKey) { mutableStateOf(false) }
    LaunchedEffect(cursor?.generation) { input = "" }
    LaunchedEffect(state.streamBoundaryRevision) { input = "" }

    val writable = canOperate && state.connection.phase == TerminalConnectionPhase.Live &&
        state.processState != TerminalProcessState.Exited

    Column(
        modifier = modifier
            .fillMaxWidth()
            .then(if (applyNavigationBarsPadding) Modifier.navigationBarsPadding() else Modifier)
            .then(if (applyImePadding) Modifier.imePadding() else Modifier),
    ) {
        HorizontalDivider(color = colors.hairlineSoft)
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val inputLabel = stringResource(R.string.terminal_input_label)
            PoracodeTextField(
                value = input,
                onValueChange = { input = it.take(MAX_INPUT_UTF16_UNITS) },
                enabled = writable,
                placeholder = { Text(stringResource(R.string.terminal_input_placeholder)) },
                singleLine = true,
                shape = RoundedCornerShape(PoracodeRadius.field),
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.None,
                    autoCorrectEnabled = false,
                    imeAction = ImeAction.Send,
                ),
                keyboardActions = KeyboardActions(onSend = {
                    sendInput(runtime, input, scope) { input = "" }
                }),
                modifier = Modifier
                    .weight(1f)
                    .semantics { contentDescription = inputLabel }
                    .testTag("terminal_input")
                    .onPreviewKeyEvent { event ->
                        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                        val sequence = when (event.key) {
                            Key.DirectionUp -> "\u001b[A"
                            Key.DirectionDown -> "\u001b[B"
                            Key.DirectionRight -> "\u001b[C"
                            Key.DirectionLeft -> "\u001b[D"
                            else -> return@onPreviewKeyEvent false
                        }
                        scope.launch { runtime.terminal.write(sequence) }
                        true
                    },
            )
            PoracodeActionButton(
                label = stringResource(R.string.terminal_control_c),
                variant = PoracodeButtonVariant.Outlined,
                enabled = writable,
                onClick = { scope.launch { runtime.terminal.write("\u0003") } },
            )
            PoracodeActionButton(
                label = stringResource(R.string.terminal_send),
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = writable && input.isNotEmpty(),
                onClick = { sendInput(runtime, input, scope) { input = "" } },
                modifier = Modifier.testTag("terminal_send"),
            )
        }
        TerminalKeyAccessory(
            isEnabled = writable,
            ctrlActive = ctrlModifierActive,
            onCtrlToggle = { ctrlModifierActive = !ctrlModifierActive },
            shiftActive = shiftModifierActive,
            onShiftToggle = { shiftModifierActive = !shiftModifierActive },
            altActive = altModifierActive,
            onAltToggle = { altModifierActive = !altModifierActive },
            onToggleKeyboard = {
                if (keyboardShown) keyboardController?.hide() else keyboardController?.show()
                keyboardShown = !keyboardShown
            },
            onKey = { key ->
                val sequence = terminalVirtualKeySequence(
                    key = key,
                    ctrlActive = ctrlModifierActive,
                    shiftActive = shiftModifierActive,
                    altActive = altModifierActive,
                )
                ctrlModifierActive = false
                shiftModifierActive = false
                altModifierActive = false
                scope.launch { runtime.terminal.write(sequence) }
            },
            modifier = Modifier.padding(start = 8.dp, end = 8.dp, top = 2.dp, bottom = 6.dp),
        )
    }
}
