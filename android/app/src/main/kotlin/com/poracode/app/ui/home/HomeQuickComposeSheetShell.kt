package com.poracode.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

/** Scrim, back handling, and the bottom-sheet or centered-modal surface that hosts the quick-compose form. */
@Composable
internal fun HomeQuickComposeSheetShell(
    centeredModal: Boolean,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val backModifier = rememberPredictiveBackModifier(onBack = onDismiss)
    val scrimInteraction = remember { MutableInteractionSource() }
    val colors = PoracodeTheme.colors
    val dismissLabel = stringResource(R.string.thread_lifecycle_close)
    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier
                .fillMaxSize()
                .background(colors.scrim)
                .clickable(
                    interactionSource = scrimInteraction,
                    indication = null,
                    onClickLabel = dismissLabel,
                    onClick = onDismiss,
                ),
        )
        val paneTitleText = stringResource(R.string.home_new_thread)
        val sheetShape = if (centeredModal) {
            RoundedCornerShape(PoracodeRadius.sheet)
        } else {
            RoundedCornerShape(topStart = PoracodeRadius.sheet, topEnd = PoracodeRadius.sheet)
        }
        val surfaceModifier = if (centeredModal) {
            Modifier
                .align(Alignment.Center)
                .then(backModifier)
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 24.dp, vertical = 16.dp)
                .widthIn(max = 640.dp)
                .fillMaxWidth()
        } else {
            Modifier
                .align(Alignment.BottomCenter)
                .then(backModifier)
                .statusBarsPadding()
                .fillMaxWidth()
        }
        Surface(
            modifier = surfaceModifier,
            shape = sheetShape,
            color = colors.surface,
            shadowElevation = if (centeredModal) 8.dp else 12.dp,
        ) {
            Column(
                modifier = Modifier
                    .semantics { paneTitle = paneTitleText }
                    .then(
                        if (centeredModal) {
                            Modifier
                        } else {
                            Modifier.navigationBarsPadding().imePadding()
                        },
                    )
                    .verticalScroll(rememberScrollState()),
            ) {
                if (!centeredModal) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .padding(top = 10.dp, bottom = 2.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            Modifier
                                .size(width = 36.dp, height = 4.dp)
                                .clip(CircleShape)
                                .background(colors.hairline),
                        )
                    }
                }
                Column(
                    modifier = Modifier.padding(
                        horizontal = PoracodeMetrics.pageInline,
                        vertical = 8.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    content()
                }
            }
        }
    }
}
