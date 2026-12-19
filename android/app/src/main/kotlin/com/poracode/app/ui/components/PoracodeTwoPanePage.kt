package com.poracode.app.ui.components

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.ui.home.HomeAdaptiveLayoutPolicy

/**
 * Canonical two-pane Material 3 page wrapper shared by Settings, Projects, Hosts,
 * Workspace, Remote Integrations, Settings Integrations, Browser Mirror, and Advanced
 * Operations. Automatically combines:
 * - Live container width (`BoxWithConstraints`)
 * - Book-posture vertical hinge alignment (`rememberBookHingeSplit`)
 * - Large-font accessibility fallback (`fontScale < 1.5f`)
 * - Rounded full-height `PoracodeAdaptiveSplitShell` + optional `PoracodeCenteredDetail`
 */
@Composable
fun PoracodeTwoPanePage(
    modifier: Modifier = Modifier,
    splitBreakpointDp: Dp = 720.dp,
    defaultSidebarWidthDp: Dp = 280.dp,
    wideSidebarBreakpointDp: Dp = 900.dp,
    wideSidebarWidthDp: Dp = defaultSidebarWidthDp,
    minSidebarWidthDp: Dp = 240.dp,
    minTrailingWidthDp: Dp = HomeAdaptiveLayoutPolicy.MINIMUM_DETAIL_WIDTH_DP.dp,
    centerDetailMaxWidth: Dp? = 720.dp,
    detailHorizontalPadding: Dp = 0.dp,
    wrapDetailInPane: Boolean = true,
    applyDetailWindowInsets: Boolean = true,
    compactContent: @Composable () -> Unit,
    sidebar: @Composable (Modifier) -> Unit,
    detail: @Composable () -> Unit,
) {
    BoxWithConstraints(modifier.fillMaxSize()) {
        val fontScale = LocalDensity.current.fontScale
        val resolvedDefaultWidth = if (maxWidth >= wideSidebarBreakpointDp) {
            wideSidebarWidthDp
        } else {
            defaultSidebarWidthDp
        }
        val bookHinge = rememberBookHingeSplit(
            containerWidthDp = maxWidth,
            defaultSidebarWidthDp = resolvedDefaultWidth,
            minSidebarWidthDp = minSidebarWidthDp,
            minTrailingWidthDp = minTrailingWidthDp,
        )
        val useSplit = (maxWidth >= splitBreakpointDp || bookHinge.isBookPosture) && fontScale < 1.5f
        if (useSplit) {
            PoracodeAdaptiveSplitShell(
                dockedSidebarVisible = true,
                sidebarWidthDp = bookHinge.sidebarWidthDp,
                hingeGapDp = bookHinge.hingeGapDp,
                wrapDetailInPane = wrapDetailInPane,
                applyDetailWindowInsets = applyDetailWindowInsets,
                sidebar = sidebar,
                detail = {
                    if (centerDetailMaxWidth != null) {
                        PoracodeCenteredDetail(
                            maxWidth = centerDetailMaxWidth,
                            horizontalPadding = detailHorizontalPadding,
                        ) { detail() }
                    } else {
                        detail()
                    }
                },
            )
        } else {
            compactContent()
        }
    }
}
