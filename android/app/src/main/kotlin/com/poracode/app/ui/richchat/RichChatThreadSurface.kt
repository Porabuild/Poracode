package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import com.poracode.app.R
import com.poracode.app.chat.RichContextUsage
import com.poracode.app.model.RemoteGitSummary
import com.poracode.app.ui.components.ModalOverlaySide
import com.poracode.app.ui.components.PanelResizeSide
import com.poracode.app.ui.components.PoracodeHazeHost
import com.poracode.app.ui.components.PoracodeModalSideOverlay
import com.poracode.app.ui.components.PoracodePaneContainer
import com.poracode.app.ui.components.PoracodePanelResizeHandle
import com.poracode.app.ui.theme.PoracodeTheme

internal data class RichChatThreadLayout(
    val compact: Boolean,
    val backdrop: Modifier,
    val composerClearance: Dp,
    val inspectorOpen: Boolean = false,
)

/**
 * Adaptive conversation surface:
 * - Phone portrait (`!inSplitShell`): full-bleed canvas with status-bar top bar and
 *   composer clearing the gesture nav bar and IME exactly once.
 * - Foldable Medium (`overlaysInspector`): edge-to-edge trailing modal side-sheet
 *   flush to the right screen edge with full-screen scrim and system-bar insets.
 * - Tablet / Expanded (`docksInspector`): Chat Pane and Inspector side by side with a
 *   resizable divider handle and 840dp capped reading measure.
 * - Foldable Tabletop (`tabletopTopHeightDp > 0`): transcript/terminal output above the
 *   horizontal hinge crease and composer or terminal controls below.
 */
@Composable
internal fun RichChatThreadSurface(
    modifier: Modifier,
    containerColor: Color,
    snackbarHost: @Composable () -> Unit,
    topBar: @Composable (capability: RichChatInspectorCapability) -> Unit,
    bottomBar: @Composable () -> Unit,
    hasComposer: Boolean,
    gitSummary: RemoteGitSummary?,
    contextUsage: RichContextUsage?,
    onOpenWorkspaceGit: () -> Unit,
    providerUsageControl: @Composable () -> Unit,
    auxiliaryControls: @Composable () -> Unit,
    inSplitShell: Boolean = false,
    tabletopTopHeightDp: Float = 0f,
    tabletopHingeHeightDp: Float = 0f,
    inspectorOpen: Boolean = false,
    inspectorShowsInfo: Boolean = true,
    urgentControls: (@Composable () -> Unit)? = null,
    tabletopBottomControls: (@Composable () -> Unit)? = null,
    threadKey: String = "",
    onCloseInspector: () -> Unit = {},
    preferredInspectorWidthDp: Int = 0,
    onCommitInspectorWidthDp: (Int) -> Unit = {},
    onResetInspectorWidth: () -> Unit = {},
    inspectorContent: (@Composable (panelWidthDp: Float) -> Unit)? = null,
    content: @Composable (PaddingValues, RichChatThreadLayout) -> Unit,
) {
    val density = LocalDensity.current
    var dragInspectorWidthDp by remember { mutableStateOf<Float?>(null) }

    BoxWithConstraints(modifier) {
        val isTabletopSplit = tabletopTopHeightDp > 0f
        val localTabletopTopDp = (tabletopTopHeightDp - if (inSplitShell) 8f else 0f)
            .coerceIn(160f, (maxHeight.value - tabletopHingeHeightDp - 120f).coerceAtLeast(160f))
        val capability = RichChatInspectorCapability.resolve(
            widthDp = maxWidth.value,
            heightDp = maxHeight.value,
            fontScale = density.fontScale,
        )
        val showsInspector = !isTabletopSplit && capability.supportsInspector && inspectorOpen && inspectorContent != null
        val docksInspector = showsInspector && capability.docksInspector
        val overlaysInspector = showsInspector && !capability.docksInspector
        val range = RichChatInspectorGeometry.widthRangeDp(maxWidth.value, docked = capability.docksInspector)
        val defaultWidth = RichChatInspectorGeometry.defaultWidthDp(maxWidth.value)
        val resolvedInspectorWidth = (
            dragInspectorWidthDp
                ?: preferredInspectorWidthDp.takeIf { it > 0 }?.toFloat()
                ?: defaultWidth
            ).coerceIn(range.start, range.endInclusive)

        val compact = !capability.supportsInspector
        val floating = hasComposer
        var footerHeight by remember { mutableStateOf(0.dp) }

        val chatPaneBody: @Composable () -> Unit = {
            PoracodeHazeHost { backdrop ->
                if (isTabletopSplit) {
                    Column(Modifier.fillMaxSize().background(containerColor)) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(localTabletopTopDp.dp),
                        ) {
                            topBar(capability)
                            Box(
                                modifier = Modifier.weight(1f).fillMaxWidth(),
                                contentAlignment = Alignment.TopCenter,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxHeight()
                                        .widthIn(max = RichChatInspectorGeometry.MAX_READING_MEASURE_DP.dp)
                                        .fillMaxWidth(),
                                ) {
                                    content(
                                        PaddingValues(0.dp),
                                        RichChatThreadLayout(
                                            compact = compact,
                                            backdrop = backdrop,
                                            composerClearance = 12.dp,
                                            inspectorOpen = false,
                                        ),
                                    )
                                }
                            }
                        }
                        Spacer(Modifier.height(tabletopHingeHeightDp.dp))
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth()
                                .then(if (!inSplitShell) Modifier.navigationBarsPadding() else Modifier)
                                .imePadding(),
                            contentAlignment = Alignment.BottomCenter,
                        ) {
                            when {
                                floating -> Column(
                                    modifier = Modifier
                                        .widthIn(max = RichChatInspectorGeometry.MAX_READING_MEASURE_DP.dp)
                                        .fillMaxWidth()
                                        .onSizeChanged {
                                            footerHeight = with(density) { it.height.toDp() }
                                        },
                                ) {
                                    Box(
                                        Modifier
                                            .weight(1f, fill = false)
                                            .verticalScroll(rememberScrollState()),
                                    ) {
                                        auxiliaryControls()
                                    }
                                    bottomBar()
                                }
                                tabletopBottomControls != null -> Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .onSizeChanged {
                                            footerHeight = with(density) { it.height.toDp() }
                                        },
                                ) {
                                    tabletopBottomControls()
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .padding(bottom = if (floating || tabletopBottomControls != null) footerHeight else 0.dp),
                            ) {
                                snackbarHost()
                            }
                        }
                    }
                } else {
                    Column(Modifier.fillMaxSize().background(containerColor)) {
                        topBar(capability)
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            Box(
                                modifier = Modifier.fillMaxSize(),
                                contentAlignment = Alignment.TopCenter,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxHeight()
                                        .widthIn(max = RichChatInspectorGeometry.MAX_READING_MEASURE_DP.dp)
                                        .fillMaxWidth(),
                                ) {
                                    content(
                                        PaddingValues(0.dp),
                                        RichChatThreadLayout(
                                            compact = compact,
                                            backdrop = backdrop,
                                            composerClearance = if (floating) footerHeight else 0.dp,
                                            inspectorOpen = showsInspector,
                                        ),
                                    )
                                }
                            }
                            if (floating) {
                                Box(
                                    modifier = Modifier.fillMaxSize(),
                                    contentAlignment = Alignment.BottomCenter,
                                ) {
                                    Column(
                                        modifier = Modifier
                                            .widthIn(max = RichChatInspectorGeometry.MAX_READING_MEASURE_DP.dp)
                                            .fillMaxWidth()
                                            .then(if (!inSplitShell) Modifier.navigationBarsPadding() else Modifier)
                                            .imePadding()
                                            .onSizeChanged {
                                                footerHeight = with(density) { it.height.toDp() }
                                            },
                                    ) {
                                        if (!showsInspector) {
                                            Box(
                                                Modifier
                                                    .weight(1f, fill = false)
                                                    .verticalScroll(rememberScrollState()),
                                            ) {
                                                auxiliaryControls()
                                            }
                                        } else if (!inspectorShowsInfo && urgentControls != null) {
                                            // Keep blocking approvals, open questions, and pending steer
                                            // reachable even while the inspector shows Files/Git/Terminal/etc.
                                            Box(
                                                Modifier
                                                    .weight(1f, fill = false)
                                                    .verticalScroll(rememberScrollState()),
                                            ) {
                                                urgentControls()
                                            }
                                        }
                                        bottomBar()
                                    }
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .padding(bottom = if (floating) footerHeight else 0.dp),
                            ) {
                                snackbarHost()
                            }
                        }
                    }
                }
            }
        }

        Box(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).fillMaxHeight()) {
                    if (inSplitShell) {
                        PoracodePaneContainer(containerColor = containerColor) {
                            chatPaneBody()
                        }
                    } else {
                        chatPaneBody()
                    }
                }

                if (docksInspector) {
                    PoracodePanelResizeHandle(
                        side = PanelResizeSide.LeadingOfTrailingPanel,
                        label = stringResource(R.string.inspector_resize),
                        currentWidthDp = resolvedInspectorWidth,
                        defaultWidthDp = defaultWidth,
                        allowedRangeDp = range,
                        enabled = range.endInclusive > range.start,
                        onLiveResize = { dragInspectorWidthDp = it },
                        onCommit = { committed ->
                            dragInspectorWidthDp = null
                            onCommitInspectorWidthDp(committed.toInt())
                        },
                        onReset = {
                            dragInspectorWidthDp = null
                            onResetInspectorWidth()
                        },
                    )
                    Box(
                        modifier = Modifier
                            .width(resolvedInspectorWidth.dp)
                            .fillMaxHeight(),
                    ) {
                        if (inSplitShell) {
                            PoracodePaneContainer(containerColor = containerColor) {
                                inspectorContent.invoke(resolvedInspectorWidth)
                            }
                        } else {
                            inspectorContent.invoke(resolvedInspectorWidth)
                        }
                    }
                }
            }

            if (overlaysInspector && inspectorContent != null) {
                val colors = PoracodeTheme.colors
                // Edge-to-edge dialog keeps the Foldable Medium trailing side sheet flush to
                // the physical right screen edge without the split shell's 8dp pane gutter.
                Dialog(
                    onDismissRequest = onCloseInspector,
                    properties = DialogProperties(
                        usePlatformDefaultWidth = false,
                        decorFitsSystemWindows = false,
                    ),
                ) {
                    val dialogView = LocalView.current
                    val dialogWindow = (dialogView.parent as? DialogWindowProvider)?.window
                    SideEffect {
                        if (dialogWindow != null) {
                            dialogWindow.setDimAmount(0f)
                            dialogWindow.setBackgroundDrawableResource(android.R.color.transparent)
                            dialogWindow.isNavigationBarContrastEnforced = false
                            WindowCompat.getInsetsController(dialogWindow, dialogView).apply {
                                isAppearanceLightStatusBars = !colors.isDark
                                isAppearanceLightNavigationBars = !colors.isDark
                            }
                        }
                    }
                    PoracodeModalSideOverlay(
                        visible = true,
                        side = ModalOverlaySide.Trailing,
                        widthDp = resolvedInspectorWidth.dp,
                        onDismiss = onCloseInspector,
                    ) {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .statusBarsPadding()
                                .navigationBarsPadding(),
                        ) {
                            inspectorContent.invoke(resolvedInspectorWidth)
                        }
                    }
                }
            }
        }
    }
}
