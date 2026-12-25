package com.poracode.app.ui.home

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/** Space between the pinned threads at the top of a list and the rest. */
@Composable
internal fun PinnedThreadsGap() {
    Spacer(Modifier.height(16.dp))
}
