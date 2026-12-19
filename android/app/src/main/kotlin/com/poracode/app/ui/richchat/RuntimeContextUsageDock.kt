package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichContextUsage
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons

@Composable
fun RuntimeContextUsageDock(
    contextKey: String,
    usage: RichContextUsage?,
    modifier: Modifier = Modifier,
    controls: @Composable () -> Unit,
) {
    val summary = RuntimeContextUsageLogic.summarize(usage)
    if (summary == null) {
        controls()
        return
    }
    var expanded by rememberSaveable(contextKey) { mutableStateOf(false) }
    val percentLabel = summary.percent?.let {
        stringResource(R.string.runtime_context_percent, it)
    } ?: stringResource(R.string.runtime_context_label)
    val headline = summary.percent?.let {
        stringResource(R.string.runtime_context_percent_full, it)
    } ?: stringResource(R.string.runtime_context_label)
    val usedLabel = summary.usedTokens?.let { localizedCompactTokenCount(it) }
        ?: stringResource(R.string.runtime_context_unknown)
    val maxLabel = localizedCompactTokenCount(summary.maxTokens)
    val detail = stringResource(R.string.runtime_context_used_and_limit, usedLabel, maxLabel)
    val toggleLabel = stringResource(
        if (expanded) R.string.runtime_context_hide_details
        else R.string.runtime_context_show_details,
    )
    val summaryDescription = stringResource(
        R.string.runtime_context_summary,
        headline,
        detail,
    )

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PoracodeTagChip(
                text = percentLabel,
                icon = PoracodeIcons.DataUsage,
                selected = expanded,
                onClick = { expanded = !expanded },
                modifier = Modifier.semantics {
                    contentDescription = toggleLabel
                    stateDescription = summaryDescription
                },
            )
            controls()
        }
        if (expanded) {
            RichChatContextWindowCardContent(
                summary = summary,
                onDismiss = { expanded = false },
                showUsedLimitFooter = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
