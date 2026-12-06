package com.poracode.app

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.poracode.app.model.GitRemoteFetchProblem
import com.poracode.app.model.GitStatusResult
import com.poracode.app.ui.GIT_FETCH_PROBLEM_ICON_TAG
import com.poracode.app.ui.projects.workspace.GitAheadBehindLine
import com.poracode.app.ui.theme.PoracodeTheme
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The warning mark must stay visible inside a phone-width pane even when the
 * text before it is the long fetch-problem sentence.
 */
@RunWith(AndroidJUnit4::class)
class GitFetchProblemLineInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun iconStaysVisibleBesideTheLongSentenceAtZeroCounts() = assertIconWithinPane(ahead = 0)

    @Test
    fun iconStaysVisibleBesideShortCounts() = assertIconWithinPane(ahead = 1)

    private fun assertIconWithinPane(ahead: Long) {
        compose.setContent {
            PoracodeTheme {
                Box(Modifier.width(PANE_WIDTH)) {
                    GitAheadBehindLine(status(ahead))
                }
            }
        }
        val icon = compose.onNodeWithTag(GIT_FETCH_PROBLEM_ICON_TAG, useUnmergedTree = true)
        icon.assertIsDisplayed()
        val bounds = icon.getUnclippedBoundsInRoot()
        assertTrue("icon width ${bounds.width}", bounds.width > 0.dp)
        assertTrue("icon right edge ${bounds.right}", bounds.right <= PANE_WIDTH)
    }

    private fun status(ahead: Long) = GitStatusResult(
        isRepo = true,
        branch = "main",
        tracking = "origin/main",
        hasRemote = true,
        ahead = ahead,
        behind = 0,
        staged = emptyList(),
        unstaged = emptyList(),
        totalInsertions = 0,
        totalDeletions = 0,
        remoteFetchProblem = GitRemoteFetchProblem(
            remote = "origin",
            message = "fatal: unable to access remote",
            failedAt = "2026-12-06T10:00:00.000Z",
        ),
    )

    private companion object {
        val PANE_WIDTH = 360.dp
    }
}
