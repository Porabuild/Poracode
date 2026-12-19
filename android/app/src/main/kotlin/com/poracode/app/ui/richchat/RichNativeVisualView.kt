package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlin.math.abs
import kotlin.math.max

/**
 * Native Jetpack Compose renderer for [NativeVisualDocument] interactive data visuals
 * (charts, tables, outputs, calculators, checklists, tabs, text, diagrams).
 */
@Composable
internal fun RichNativeVisualView(
    document: NativeVisualDocument,
    rawLanguage: String,
    rawSource: String,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val inputValues = remember(document) {
        mutableStateMapOf<String, Double>().apply {
            document.inputs.forEach { put(it.id, it.defaultValue) }
        }
    }
    val checkedState = remember(document) { mutableStateMapOf<String, Boolean>() }
    var showSource by remember(document) { mutableStateOf(false) }

    PoracodeCard(modifier = modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                document.title.ifBlank { rawLanguage },
                style = PoracodeTextStyles.sheetTitle,
                color = colors.foreground,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = { showSource = !showSource }) {
                Text(
                    stringResource(
                        if (showSource) R.string.rich_chat_native_visual_view
                        else R.string.rich_chat_native_visual_json,
                    ),
                )
            }
        }
        document.description?.takeIf(String::isNotBlank)?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
        if (showSource) {
            MarkdownCodeBlock(RichMarkdownBlock.Code(rawLanguage, rawSource))
        } else {
            document.inputs.forEach { input ->
                val current = inputValues[input.id] ?: input.defaultValue
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(input.label, style = PoracodeTextStyles.rowDescription, color = colors.muted)
                        Text("%.2f".format(current).trimEnd('0').trimEnd('.'), style = PoracodeTextStyles.rowTitle, color = colors.foreground)
                    }
                    Slider(
                        value = current.toFloat().coerceIn(input.min.toFloat(), input.max.toFloat()),
                        onValueChange = { inputValues[input.id] = it.toDouble() },
                        valueRange = input.min.toFloat()..input.max.toFloat(),
                    )
                }
            }
            document.blocks.forEach { block ->
                RenderNativeVisualBlock(block, inputValues, checkedState)
            }
        }
    }
}

@Composable
private fun RenderNativeVisualBlock(
    block: NativeVisualDocument.Block,
    inputs: Map<String, Double>,
    checkedState: MutableMap<String, Boolean>,
) {
    val colors = PoracodeTheme.colors
    when (block) {
        is NativeVisualDocument.Block.Outputs -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                block.items.forEach { item ->
                    val v = item.value.evaluate(inputs)
                    val formatted = item.format?.format(v) ?: "%.2f".format(v).trimEnd('0').trimEnd('.')
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.surfaceSecondary)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(item.label, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                        Text(formatted, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = colors.foreground)
                    }
                }
            }
        }
        is NativeVisualDocument.Block.Table -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(vertical = 4.dp)) {
                    block.columns.forEach { (label, _) ->
                        Text(label, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = colors.foreground, modifier = Modifier.widthIn(min = 84.dp))
                    }
                }
                HorizontalDivider(color = colors.separator)
                block.rows.forEach { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(vertical = 4.dp)) {
                        block.columns.forEachIndexed { idx, (_, fmt) ->
                            val cellText = when (val cell = row.getOrNull(idx)) {
                                is NativeVisualDocument.CellValue.TextCell -> cell.text
                                is NativeVisualDocument.CellValue.FormulaCell -> {
                                    val v = cell.formula.evaluate(inputs)
                                    fmt?.format(v) ?: "%.2f".format(v).trimEnd('0').trimEnd('.')
                                }
                                null -> ""
                            }
                            Text(cellText, style = MaterialTheme.typography.bodySmall, color = colors.foreground, modifier = Modifier.widthIn(min = 84.dp))
                        }
                    }
                }
            }
        }
        is NativeVisualDocument.Block.Chart -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            val maxVal = max(block.series.flatMap { s -> s.values.map { abs(it.evaluate(inputs)) } }.maxOrNull() ?: 1.0, 0.0001)
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                block.series.forEach { series ->
                    Text(series.label, style = PoracodeTextStyles.rowDescription, color = colors.muted)
                    series.values.forEachIndexed { idx, formula ->
                        val v = formula.evaluate(inputs)
                        val fraction = (abs(v) / maxVal).toFloat().coerceIn(0.02f, 1f)
                        val label = block.labels.getOrNull(idx) ?: "#${idx + 1}"
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(label, style = PoracodeTextStyles.rowMeta, color = colors.foreground)
                                Text(block.format?.format(v) ?: "%.2f".format(v).trimEnd('0').trimEnd('.'), style = PoracodeTextStyles.rowMeta, color = colors.muted)
                            }
                            Box(
                                Modifier
                                    .fillMaxWidth(fraction)
                                    .height(8.dp)
                                    .clip(RoundedCornerShape(4.dp))
                                    .background(colors.accent),
                            )
                        }
                    }
                }
            }
        }
        is NativeVisualDocument.Block.TextBlock -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            Text(block.body, style = MaterialTheme.typography.bodySmall, color = colors.foreground)
        }
        is NativeVisualDocument.Block.Checklist -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            Column {
                block.items.forEach { item ->
                    val checked = checkedState[item.id] ?: item.checked
                    Row(
                        Modifier.fillMaxWidth().clickable { checkedState[item.id] = !checked },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(checked = checked, onCheckedChange = { checkedState[item.id] = it })
                        Text(
                            item.label,
                            style = MaterialTheme.typography.bodySmall,
                            textDecoration = if (checked) TextDecoration.LineThrough else TextDecoration.None,
                            color = if (checked) colors.muted else colors.foreground,
                        )
                    }
                }
            }
        }
        is NativeVisualDocument.Block.Diagram -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                block.nodes.forEach { node ->
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.surfaceSecondary)
                            .padding(8.dp),
                    ) {
                        Text(node.label, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground)
                        node.detail?.takeIf(String::isNotBlank)?.let {
                            Text(it, style = PoracodeTextStyles.rowMeta, color = colors.muted)
                        }
                    }
                }
                block.edges.forEach { edge ->
                    val fromLabel = block.nodes.firstOrNull { it.id == edge.from }?.label ?: edge.from
                    val toLabel = block.nodes.firstOrNull { it.id == edge.to }?.label ?: edge.to
                    val suffix = edge.label?.let { " ($it)" }.orEmpty()
                    Text("$fromLabel → $toLabel$suffix", style = PoracodeTextStyles.rowMeta, color = colors.muted)
                }
            }
        }
        is NativeVisualDocument.Block.Tabs -> {
            block.title?.let { Text(it, style = PoracodeTextStyles.rowTitle, fontWeight = FontWeight.SemiBold, color = colors.foreground) }
            var selectedIdx by remember(block) { mutableIntStateOf(0) }
            PoracodeSegmentedControl(
                options = block.items.map { it.label },
                selectedIndex = selectedIdx.coerceIn(0, block.items.lastIndex),
                onSelect = { selectedIdx = it },
                modifier = Modifier.fillMaxWidth(),
            )
            block.items.getOrNull(selectedIdx)?.blocks?.forEach { sub ->
                RenderNativeVisualBlock(sub, inputs, checkedState)
            }
        }
    }
}
