package com.poracode.app.ui

import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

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
        modifier = modifier,
    )
}
