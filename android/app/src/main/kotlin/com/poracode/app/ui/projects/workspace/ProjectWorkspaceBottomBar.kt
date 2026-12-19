package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeBottomBar
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.poracodeFloatingSurface

/**
 * Floating workspace mode switcher for compact Phone layouts: renders ONLY the centered
 * Files / Git / GitHub pill capsule (`pillShape = true`) so Back and Refresh live once
 * in [ProjectWorkspaceTopBar] without duplicated bottom chrome.
 */
@Composable
internal fun ProjectWorkspaceBottomBar(
    section: ProjectWorkspaceSection,
    onSelectSection: (ProjectWorkspaceSection) -> Unit,
    modifier: Modifier = Modifier,
) {
    PoracodeBottomBar(
        modifier = modifier,
        center = {
            Box(
                modifier = Modifier.fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    Modifier
                        .widthIn(max = 360.dp)
                        .fillMaxWidth()
                        .poracodeFloatingSurface(shape = CircleShape),
                ) {
                    PoracodeSegmentedControl(
                        options = ProjectWorkspaceSection.entries.map { candidate ->
                            stringResource(
                                when (candidate) {
                                    ProjectWorkspaceSection.Files -> R.string.workspace_files
                                    ProjectWorkspaceSection.Git -> R.string.workspace_git
                                    ProjectWorkspaceSection.Github -> R.string.workspace_github
                                },
                            )
                        },
                        selectedIndex = section.ordinal,
                        onSelect = { index ->
                            onSelectSection(ProjectWorkspaceSection.entries[index])
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("workspace_mode_switch"),
                        containerColor = Color.Transparent,
                        pillShape = true,
                        segmentTestTags = listOf(
                            "workspace_files",
                            "workspace_git",
                            "workspace_github",
                        ),
                    )
                }
            }
        },
    )
}
