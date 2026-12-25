package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.LocalTerminalFontFamily
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val SYNC_DIFF_PARSE_THRESHOLD = 8_192

private val GUTTER_COLUMN_WIDTH = 34.dp
private val GUTTER_TOTAL_WIDTH = 76.dp

/**
 * Shared monospaced unified-diff renderer used by the working-tree git pane and pull-request
 * review pane. Keeps the dual old/new line-number gutter pinned at the start while horizontally
 * scrolling the code viewport with a uniform computed width so rows never thrash [ScrollState]
 * maxValue or clip long lines, and paints full-width semantic addition/deletion/hunk backgrounds.
 */
private data class ParsedDiffBundle(
    val document: GitDiffDocument,
    val lineNumbers: List<DiffLineNumber>,
    val maxChars: Int,
)

internal fun parseUnifiedDiffBundle(diff: String): Triple<GitDiffDocument, List<DiffLineNumber>, Int> {
    val doc = parseGitDiff(diff)
    return Triple(doc, computeDiffLineNumbers(doc.lines), doc.lines.maxOfOrNull { it.text.length } ?: 0)
}

@Composable
internal fun UnifiedDiffView(
    title: String,
    diff: String,
    emptyMessage: String,
    modifier: Modifier = Modifier,
    path: String? = title,
    lineCommentCounts: Map<Int, Int> = emptyMap(),
    onSelectLine: ((line: Int, isOldSide: Boolean, text: String) -> Unit)? = null,
    bottomClearance: Dp = WorkspaceBottomBarClearance,
) {
    val colors = PoracodeTheme.colors
    val syncParsed = remember(diff) {
        if (diff.length <= SYNC_DIFF_PARSE_THRESHOLD) {
            val (doc, nums, max) = parseUnifiedDiffBundle(diff)
            ParsedDiffBundle(doc, nums, max)
        } else {
            null
        }
    }
    val asyncParsed by produceState<ParsedDiffBundle?>(initialValue = null, diff) {
        value = if (diff.length > SYNC_DIFF_PARSE_THRESHOLD) {
            withContext(Dispatchers.Default) {
                val (doc, nums, max) = parseUnifiedDiffBundle(diff)
                ParsedDiffBundle(doc, nums, max)
            }
        } else {
            null
        }
    }
    val parsed = syncParsed ?: asyncParsed
    val document = parsed?.document ?: GitDiffDocument(emptyList(), truncated = false)
    val lineNumbers = parsed?.lineNumbers ?: emptyList()
    val maxChars = parsed?.maxChars ?: 0
    if (parsed != null && document.lines.all { it.text.isBlank() }) {
        EmptyStateView(title, emptyMessage, modifier)
        return
    }
    val language = remember(path) { resolveDiffSyntaxLanguage(path) }
    val horizontal = rememberScrollState()
    val codeStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = LocalTerminalFontFamily.current)
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val charWidthPx = remember(codeStyle, density) {
        measurer.measure("M", style = codeStyle).size.width.coerceAtLeast(1)
    }

    Column(modifier) {
        Text(
            title,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
            style = MaterialTheme.typography.titleSmall,
            color = colors.foreground,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        HorizontalDivider(color = colors.hairlineSoft)
        if (document.truncated) {
            PoracodeStatusBanner(
                message = stringResource(R.string.workspace_diff_truncated),
                tone = PoracodeBannerTone.Warning,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val availableCodeWidth = (maxWidth - GUTTER_TOTAL_WIDTH).coerceAtLeast(120.dp)
            val measuredCodeWidth = with(density) { (maxChars * charWidthPx).toDp() } + 24.dp
            val uniformCodeWidth = maxOf(availableCodeWidth, measuredCodeWidth)
            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = bottomClearance),
            ) {
                items(
                    count = document.lines.size,
                    key = { index -> index },
                    contentType = { index -> document.lines[index].kind.name },
                ) { index ->
                    val line = document.lines[index]
                    val numbers = lineNumbers[index]
                    val lineBg = diffLineBackground(line.kind)
                    val targetLine = numbers.new ?: numbers.old
                    val isOldOnly = numbers.new == null && numbers.old != null
                    val commentCount = targetLine?.let { lineCommentCounts[it] } ?: 0
                    val rowModifier = Modifier
                        .fillMaxWidth()
                        .background(lineBg)
                        .let { base ->
                            if (onSelectLine != null && targetLine != null && line.kind != GitDiffLineKind.Header) {
                                base.clickable(role = Role.Button) { onSelectLine(targetLine, isOldOnly, line.text) }
                            } else {
                                base
                            }
                        }
                    val isHeader = line.kind == GitDiffLineKind.Header
                    val rowVerticalPadding = if (isHeader) 4.dp else 1.dp
                    val gutterBg = if (line.kind == GitDiffLineKind.Context) {
                        colors.surface
                    } else {
                        Color.Transparent
                    }
                    Row(
                        modifier = rowModifier.height(IntrinsicSize.Min),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            modifier = Modifier
                                .width(GUTTER_TOTAL_WIDTH)
                                .fillMaxHeight()
                                .background(gutterBg)
                                .padding(vertical = rowVerticalPadding),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                numbers.old?.toString().orEmpty(),
                                modifier = Modifier.width(GUTTER_COLUMN_WIDTH),
                                color = colors.muted,
                                textAlign = TextAlign.End,
                                softWrap = false,
                                style = codeStyle,
                            )
                            Text(
                                numbers.new?.toString().orEmpty(),
                                modifier = Modifier.width(GUTTER_COLUMN_WIDTH),
                                color = colors.muted,
                                textAlign = TextAlign.End,
                                softWrap = false,
                                style = codeStyle,
                            )
                            Spacer(Modifier.width(8.dp))
                        }
                        Box(
                            modifier = Modifier
                                .width(1.dp)
                                .fillMaxHeight()
                                .background(colors.hairlineSoft),
                        )
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(horizontal)
                                .padding(start = 8.dp, top = rowVerticalPadding, bottom = rowVerticalPadding),
                        ) {
                            Box(Modifier.width(uniformCodeWidth)) {
                                DiffLineText(line, language, codeStyle)
                            }
                        }
                        if (commentCount > 0) {
                            Text(
                                "$commentCount",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.foreground,
                                modifier = Modifier
                                    .padding(horizontal = 6.dp)
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(colors.paneControl)
                                    .padding(horizontal = 5.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DiffLineText(
    line: GitDiffLine,
    language: DiffSyntaxLanguage?,
    codeStyle: androidx.compose.ui.text.TextStyle,
) {
    val colors = PoracodeTheme.colors
    val displayText = line.text.ifEmpty { " " }
    val diffColor = diffLineColor(line.kind)
    if (line.kind == GitDiffLineKind.Context && language != null) {
        val keywordColor = colors.foreground
        val stringColor = colors.muted
        val numberColor = colors.muted
        val commentColor = colors.muted.copy(alpha = 0.8f)
        val annotated = remember(displayText, language, diffColor, keywordColor, stringColor) {
            val tokens = tokenizeDiffLine(displayText, language)
            buildAnnotatedString {
                for (token in tokens) {
                    val color = when (token.kind) {
                        DiffTokenKind.Keyword -> keywordColor
                        DiffTokenKind.StringLiteral -> stringColor
                        DiffTokenKind.Number -> numberColor
                        DiffTokenKind.Comment -> commentColor
                        DiffTokenKind.Plain -> diffColor
                    }
                    withStyle(SpanStyle(color = color)) {
                        append(token.text)
                    }
                }
            }
        }
        Text(
            annotated,
            softWrap = false,
            style = codeStyle,
        )
    } else {
        Text(
            displayText,
            color = diffColor,
            softWrap = false,
            style = codeStyle,
        )
    }
}

@Composable
internal fun diffLineColor(kind: GitDiffLineKind): Color {
    val colors = PoracodeTheme.colors
    return when (kind) {
        GitDiffLineKind.Header -> colors.muted
        GitDiffLineKind.Addition -> colors.success
        GitDiffLineKind.Deletion -> colors.danger
        GitDiffLineKind.Context -> colors.foreground
    }
}

@Composable
private fun diffLineBackground(kind: GitDiffLineKind): Color {
    val colors = PoracodeTheme.colors
    val tintAlpha = if (colors.isDark) 0.14f else 0.10f
    return when (kind) {
        GitDiffLineKind.Header -> colors.paneControl.copy(alpha = if (colors.isDark) 0.55f else 0.7f)
        GitDiffLineKind.Addition -> colors.success.copy(alpha = tintAlpha)
        GitDiffLineKind.Deletion -> colors.danger.copy(alpha = tintAlpha)
        GitDiffLineKind.Context -> Color.Transparent
    }
}
