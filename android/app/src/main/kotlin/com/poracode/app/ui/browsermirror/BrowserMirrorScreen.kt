package com.poracode.app.ui.browsermirror

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.session.browsermirror.BrowserMirrorController
import com.poracode.app.ui.components.PoracodeTopAppBar
import com.poracode.app.ui.components.PoracodeTwoPanePage
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeIcons

internal enum class BrowserViewportMode { Fit, ActualSize }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BrowserMirrorScreen(
    controller: BrowserMirrorController,
    onBack: () -> Unit,
    embeddedInInspector: Boolean = false,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    var address by rememberSaveable { mutableStateOf("") }
    var manuallyPaused by rememberSaveable { mutableStateOf(false) }
    var viewportMode by rememberSaveable { mutableStateOf(BrowserViewportMode.Fit) }
    val backModifier = rememberPredictiveBackModifier(enabled = !embeddedInInspector, onBack = onBack)

    LaunchedEffect(controller) {
        if (!manuallyPaused) controller.requestWatch()
        controller.refreshNow()
    }
    DisposableEffect(lifecycleOwner, controller) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_STOP -> controller.stopWatch()
                Lifecycle.Event.ON_START -> if (!manuallyPaused) controller.requestWatch()
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            controller.stopWatch()
        }
    }
    LaunchedEffect(state.browser.activeTabId, state.browser.activeTab?.url) {
        address = state.browser.activeTab?.url.orEmpty()
    }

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
                    title = { Text(stringResource(R.string.browser_mirror_title)) },
                    navigationIcon = {
                        IconButton(onClick = onBack) {
                            Icon(
                                PoracodeIcons.ArrowBack,
                                contentDescription = stringResource(R.string.browser_mirror_back_nav),
                            )
                        }
                    },
                    actions = {
                        IconButton(onClick = {
                            viewportMode = if (viewportMode == BrowserViewportMode.Fit) {
                                BrowserViewportMode.ActualSize
                            } else {
                                BrowserViewportMode.Fit
                            }
                        }) {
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
                        IconButton(onClick = {
                            if (state.watching) {
                                manuallyPaused = true
                                controller.stopWatch()
                            } else {
                                manuallyPaused = false
                                controller.requestWatch()
                            }
                        }) {
                            Icon(
                                if (state.watching) PoracodeIcons.Stop else PoracodeIcons.PlayArrow,
                                contentDescription = stringResource(
                                    if (state.watching) {
                                        R.string.browser_mirror_stop
                                    } else {
                                        R.string.browser_mirror_start
                                    },
                                ),
                            )
                        }
                        IconButton(
                            onClick = {
                                controller.launchCommand(
                                    BrowserMirrorUiAction.Create(null).toCommand(),
                                )
                            },
                        ) {
                            Icon(
                                PoracodeIcons.Add,
                                contentDescription = stringResource(R.string.browser_mirror_create_tab),
                            )
                        }
                    },
                )
            }
        },
    ) { padding ->
        PoracodeTwoPanePage(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .consumeWindowInsets(padding),
            splitBreakpointDp = 840.dp,
            defaultSidebarWidthDp = 280.dp,
            centerDetailMaxWidth = null,
            compactContent = {
                Column(Modifier.fillMaxSize()) {
                    BrowserTabList(
                        state = state,
                        controller = controller,
                        modifier = Modifier.fillMaxWidth(),
                        vertical = false,
                    )
                    BrowserContent(
                        state,
                        address,
                        { address = it },
                        controller,
                        Modifier.weight(1f),
                        viewportMode = viewportMode,
                        onToggleViewportMode = {
                            viewportMode = if (viewportMode == BrowserViewportMode.Fit) {
                                BrowserViewportMode.ActualSize
                            } else {
                                BrowserViewportMode.Fit
                            }
                        },
                    )
                }
            },
            sidebar = { sidebarModifier ->
                BrowserTabList(
                    state = state,
                    controller = controller,
                    modifier = sidebarModifier,
                    vertical = true,
                )
            },
            detail = {
                BrowserContent(
                    state,
                    address,
                    { address = it },
                    controller,
                    Modifier.fillMaxSize(),
                    viewportMode = viewportMode,
                    onToggleViewportMode = {
                        viewportMode = if (viewportMode == BrowserViewportMode.Fit) {
                            BrowserViewportMode.ActualSize
                        } else {
                            BrowserViewportMode.Fit
                        }
                    },
                )
            },
        )
    }
}
