package com.poracode.app.ui.terminal

import kotlinx.coroutines.flow.conflate

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.utf16CodePoint
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.terminal.TerminalConnectionPhase
import com.poracode.app.model.terminal.TerminalProcessState
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.ui.theme.LocalTerminalFontFamily
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.remote.v3.generated.TerminalHardwareKey
import com.poracode.remote.v3.generated.terminalHardwareKeySequence
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun RichTerminalPane(
    runtime: RichChatSessionRuntime,
    canOperate: Boolean,
    projectLocation: ProjectLocation?,
    autoStartKey: String? = null,
    textSizeSp: Int = 13,
    modifier: Modifier = Modifier,
    applyNavigationBarsPadding: Boolean = true,
    showControls: Boolean = true,
    shellId: String? = null,
) {
    val state by runtime.terminal.state.collectAsStateWithLifecycle()
    val colors = PoracodeTheme.colors
    val terminalBackground = if (colors.isDark) colors.paneShell else colors.surface
    val terminalForeground = colors.foreground
    val cursor = state.cursor
    val transcript = cursor?.transcript.orEmpty()
    val transcriptFromCursor = ((cursor?.toCursor ?: 0L) - transcript.length).coerceAtLeast(0L)
    val columnChanges = cursor?.columnChanges.orEmpty()
    val generationBoundaries = cursor?.generationBoundaries.orEmpty()
    val generationBanner = stringResource(R.string.terminal_resync_banner)
    val buffer = remember(state.lease?.terminalId) { TerminalGenerationTextBuffer() }
    var document by remember(buffer) {
        mutableStateOf(TerminalRenderedDocument(emptyList(), emptyList(), 0L))
    }
    val latestProjectionInputs = androidx.compose.runtime.rememberUpdatedState(
        TerminalProjectionInputs(transcript, transcriptFromCursor, columnChanges, generationBoundaries, generationBanner),
    )
    LaunchedEffect(buffer) {
        androidx.compose.runtime.snapshotFlow { latestProjectionInputs.value }
            .conflate()
            .collect { inputs ->
                document = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
                    buffer.update(
                        inputs.transcript,
                        inputs.fromCursor,
                        inputs.columnChanges,
                        inputs.boundaries,
                        inputs.banner,
                    )
                }
            }
    }
    LaunchedEffect(runtime.terminal) {
        runtime.terminal.queryReplies.collect { reply ->
            runtime.terminal.write(reply)
        }
    }

    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val textMeasurer = rememberTextMeasurer()
    val terminalFontFamily = LocalTerminalFontFamily.current
    val terminalCellSize = remember(textSizeSp, terminalFontFamily, density.density, density.fontScale) {
        textMeasurer.measure(
            text = AnnotatedString("M"),
            style = TextStyle(
                fontFamily = terminalFontFamily,
                fontSize = textSizeSp.sp,
                lineHeight = (textSizeSp + 5).sp,
            ),
        ).size.let { it.width.coerceAtLeast(1) to it.height.coerceAtLeast(1) }
    }
    val outputDescription = stringResource(R.string.terminal_output_description)
    var measuredSize by remember { mutableStateOf(0 to 0) }
    var autoStartRequested by remember(projectLocation, autoStartKey) { mutableStateOf(false) }
    var showsCloseConfirmation by rememberSaveable(state.lease?.terminalId) { mutableStateOf(false) }
    val busy = state.activeOperations.isNotEmpty()
    val writable = canOperate && state.connection.phase == TerminalConnectionPhase.Live &&
        state.processState != TerminalProcessState.Exited

    var followOutput by remember(state.lease?.terminalId) { mutableStateOf(true) }
    var terminalDragActive by remember(state.lease?.terminalId) { mutableStateOf(false) }
    val isAtBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull() ?: return@derivedStateOf true
            last.index >= info.totalItemsCount - 2
        }
    }
    LaunchedEffect(listState, state.lease?.terminalId) {
        listState.interactionSource.interactions.collect { interaction ->
            when (interaction) {
                is DragInteraction.Start -> {
                    terminalDragActive = true
                    followOutput = false
                }
                is DragInteraction.Stop, is DragInteraction.Cancel -> {
                    terminalDragActive = false
                    if (isAtBottom) followOutput = true
                }
            }
        }
    }
    LaunchedEffect(isAtBottom, terminalDragActive) {
        if (isAtBottom && !terminalDragActive) followOutput = true
    }

    fun startProjectShell() {
        val location = projectLocation ?: return
        scope.launch {
            runtime.startTerminal(
                terminalStartInput(location, measuredSize, density, terminalCellSize, shellId = shellId),
            )
        }
    }

    LaunchedEffect(autoStartKey, projectLocation, canOperate, busy, state.lease?.terminalId) {
        val location = projectLocation
        if (shouldAutoStartProjectTerminal(
                autoStartKey = autoStartKey,
                autoStartRequested = autoStartRequested,
                canOperate = canOperate,
                busy = busy,
                hasTerminalLease = state.lease != null,
                hasProjectLocation = location != null,
            )
        ) {
            autoStartRequested = true
            startProjectShell()
        }
    }

    LaunchedEffect(document.revision, measuredSize.second) {
        if (document.lines.isNotEmpty() && followOutput) {
            listState.scrollToItem(document.lines.lastIndex)
        }
    }
    LaunchedEffect(measuredSize, canOperate, state.lease?.terminalId, state.connection.phase, terminalCellSize) {
        if (!canOperate || state.lease == null || state.connection.phase != TerminalConnectionPhase.Live) {
            return@LaunchedEffect
        }
        delay(150)
        val (columns, rows) = terminalDimensions(measuredSize, density, terminalCellSize) ?: return@LaunchedEffect
        runtime.terminal.resize(columns, rows)
    }

    val containerModifier = modifier
        .fillMaxSize()
        .then(if (applyNavigationBarsPadding && showControls) Modifier.navigationBarsPadding() else Modifier)
        .then(if (showControls) Modifier.imePadding() else Modifier)

    Column(containerModifier) {
        TerminalStatusRow(
            phase = state.connection.phase,
            failure = state.connection.failure,
            processState = state.processState,
            busy = busy,
            showRetry = shouldOfferTerminalStartRetry(
                hasStartFailure = state.failure != null,
                canOperate = canOperate,
                busy = busy,
                hasTerminalLease = state.lease != null,
                hasProjectLocation = projectLocation != null,
            ),
            startsNewTerminal = state.lease == null && projectLocation != null,
            onReconnect = {
                if (state.lease == null && projectLocation != null) startProjectShell()
                else runtime.reconnectTerminal()
            },
            canStartTerminal = canStartProjectTerminal(
                canOperate = canOperate,
                busy = busy,
                hasTerminalLease = state.lease != null,
                hasProjectLocation = projectLocation != null,
            ),
            onStartTerminal = ::startProjectShell,
            canCloseTerminal = canOperate && state.lease != null,
            onRequestCloseTerminal = { showsCloseConfirmation = true },
        )
        val horizontalScroll = rememberScrollState()
        SelectionContainer(Modifier.weight(1f)) {
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(terminalBackground)
                    .onSizeChanged { measuredSize = it.width to it.height }
                    .horizontalScroll(horizontalScroll)
                    .focusable()
                    .onPreviewKeyEvent { event ->
                        if (event.type != KeyEventType.KeyDown || !writable) return@onPreviewKeyEvent false
                        val hardwareKey = terminalHardwareKey(event.key) ?: return@onPreviewKeyEvent false
                        val character = if (hardwareKey == TerminalHardwareKey.Character) {
                            event.utf16CodePoint.takeIf { it > 0 }?.toChar()?.toString() ?: ""
                        } else {
                            ""
                        }
                        if (hardwareKey == TerminalHardwareKey.Character && character.isEmpty()) {
                            return@onPreviewKeyEvent false
                        }
                        scope.launch {
                            runtime.terminal.write(
                                terminalHardwareKeySequence(
                                    keyCode = hardwareKey,
                                    character = character,
                                    isCtrl = event.isCtrlPressed,
                                    isShift = event.isShiftPressed,
                                    isAlt = event.isAltPressed,
                                    isMeta = event.isMetaPressed,
                                ),
                            )
                        }
                        true
                    }
                    .semantics { contentDescription = outputDescription }
                    .padding(horizontal = 10.dp, vertical = 8.dp),
            ) {
                itemsIndexed(
                    items = document.styledLines,
                    key = { index, _ -> index },
                    contentType = { _, _ -> "terminal-line" },
                ) { index, runs ->
                    val plainLine = document.lines.getOrElse(index) { "" }
                    val styledText = remember(runs, plainLine, terminalForeground, terminalBackground, colors.isDark) {
                        terminalLineAnnotatedString(
                            runs = runs,
                            plainLine = plainLine,
                            defaultForeground = terminalForeground,
                            defaultBackground = terminalBackground,
                            isDark = colors.isDark,
                        )
                    }
                    Text(
                        text = styledText,
                        fontFamily = terminalFontFamily,
                        fontSize = textSizeSp.sp,
                        lineHeight = (textSizeSp + 5).sp,
                        softWrap = false,
                    )
                }
            }
        }
        if (showControls) {
            RichTerminalControlsDock(
                runtime = runtime,
                canOperate = canOperate,
                projectLocation = projectLocation,
                onStartTerminal = ::startProjectShell,
            )
        }
    }
    if (showsCloseConfirmation) {
        AlertDialog(
            onDismissRequest = { showsCloseConfirmation = false },
            title = { Text(stringResource(R.string.terminal_close_confirm_title)) },
            text = { Text(stringResource(R.string.terminal_close_confirm_message)) },
            confirmButton = {
                TextButton(onClick = {
                    showsCloseConfirmation = false
                    scope.launch { runtime.terminal.close() }
                }) { Text(stringResource(R.string.terminal_close), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { showsCloseConfirmation = false }) {
                    Text(stringResource(R.string.terminal_cancel))
                }
            },
        )
    }
}

internal fun shouldAutoStartProjectTerminal(
    autoStartKey: String?,
    autoStartRequested: Boolean,
    canOperate: Boolean,
    busy: Boolean,
    hasTerminalLease: Boolean,
    hasProjectLocation: Boolean,
): Boolean = autoStartKey != null && !autoStartRequested &&
    canStartProjectTerminal(canOperate, busy, hasTerminalLease, hasProjectLocation)

/** Retry after a start that failed without a lease: the same gate as Start. */
internal fun shouldOfferTerminalStartRetry(
    hasStartFailure: Boolean,
    canOperate: Boolean,
    busy: Boolean,
    hasTerminalLease: Boolean,
    hasProjectLocation: Boolean,
): Boolean = hasStartFailure &&
    canStartProjectTerminal(canOperate, busy, hasTerminalLease, hasProjectLocation)

internal fun canStartProjectTerminal(
    canOperate: Boolean,
    busy: Boolean,
    hasTerminalLease: Boolean,
    hasProjectLocation: Boolean,
): Boolean = canOperate && !busy && !hasTerminalLease && hasProjectLocation

private data class TerminalProjectionInputs(
    val transcript: String,
    val fromCursor: Long,
    val columnChanges: List<com.poracode.remote.v3.generated.TerminalCursorColumnChange>,
    val boundaries: List<com.poracode.remote.v3.generated.TerminalCursorGenerationBoundary>,
    val banner: String,
)
