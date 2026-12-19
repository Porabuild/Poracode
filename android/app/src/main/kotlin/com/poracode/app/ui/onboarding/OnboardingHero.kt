package com.poracode.app.ui.onboarding

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.BrandWordmark
import com.poracode.app.ui.theme.PoracodeTheme

private val MarkSize = 78.dp

/**
 * Centered hero: launcher artwork (swapping to a pairing progress indicator
 * while connecting, matching Desktop/PWA `TouchPairing.tsx`), Pora·code wordmark
 * heading, and instruction line styled with live Light/Dark `PoracodeTheme.colors`.
 */
@Composable
internal fun OnboardingHero(
    modifier: Modifier = Modifier,
    isPairing: Boolean = false,
) {
    val colors = PoracodeTheme.colors
    Column(
        modifier = modifier.fillMaxWidth().padding(bottom = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (isPairing) {
            Box(
                modifier = Modifier.size(MarkSize),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(44.dp),
                    strokeWidth = 3.dp,
                    color = colors.accent,
                    trackColor = colors.hairline,
                )
            }
        } else {
            AnimatedBrandMark(size = MarkSize)
        }
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            BrandWordmark(
                style = MaterialTheme.typography.headlineSmall,
                color = colors.foreground,
                dotColor = colors.accent,
                isHeading = true,
            )
            Text(
                stringResource(R.string.pair_instructions),
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth(0.82f),
            )
        }
    }
}
