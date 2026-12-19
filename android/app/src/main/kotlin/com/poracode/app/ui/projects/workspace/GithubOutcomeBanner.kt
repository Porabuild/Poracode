package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.GithubMutationOutcome
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner

@Composable
internal fun GithubOutcomeBanner(outcome: GithubMutationOutcome?) {
    val reconciliation = outcome as? GithubMutationOutcome.Reconciled ?: return
    PoracodeStatusBanner(
        message = stringResource(
            if (reconciliation.authoritativeResult == null) {
                R.string.git_change_unknown
            } else {
                R.string.github_change_reconciled
            },
        ),
        tone = if (reconciliation.authoritativeResult == null) {
            PoracodeBannerTone.Warning
        } else {
            PoracodeBannerTone.Info
        },
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
    )
}
