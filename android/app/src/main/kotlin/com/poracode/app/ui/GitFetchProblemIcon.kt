package com.poracode.app.ui

import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

const val GIT_FETCH_PROBLEM_ICON_TAG = "git-fetch-problem-icon"

/**
 * Decorative warning mark shown next to an ahead/behind count when the host's
 * last `git fetch` failed. Callers carry the spoken text through the
 * surrounding semantics (see [GitSummaryFormatter.fetchProblemDescription]).
 */
@Composable
fun GitFetchProblemIcon(modifier: Modifier = Modifier) {
    Icon(
        PoracodeIcons.WarningAmber,
        contentDescription = null,
        tint = PoracodeTheme.colors.warning,
        modifier = modifier.testTag(GIT_FETCH_PROBLEM_ICON_TAG),
    )
}
