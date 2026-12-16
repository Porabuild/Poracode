package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.theme.LocalChatTextSizeSp
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun RichMarkdownView(source: String, modifier: Modifier = Modifier) {
    // Parsing is O(source length) and runs on every recomposition of a
    // streaming row; keyed on the source so unchanged text parses once (WS7 P1-19).
    val blocks = remember(source) { RichMarkdownParser.parse(source) }
    SelectionContainer {
        Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            blocks.forEach { block -> RichMarkdownBlockView(block) }
        }
    }
}

@Composable
private fun RichMarkdownBlockView(block: RichMarkdownBlock) {
    val size = LocalChatTextSizeSp.current
    when (block) {
        is RichMarkdownBlock.Heading -> RichMarkdownText(
            text = richInlineMarkdown(block.text, linkColor = PoracodeTheme.colors.accent),
            style = when (block.level) {
                1 -> MaterialTheme.typography.headlineSmall
                2 -> MaterialTheme.typography.titleLarge
                else -> MaterialTheme.typography.titleMedium
            },
            fontSize = when (block.level) {
                1 -> (size + 7).sp
                2 -> (size + 4).sp
                else -> (size + 2).sp
            },
            fontWeight = FontWeight.SemiBold,
        )
        is RichMarkdownBlock.Paragraph -> MarkdownBodyText(block.text)
        is RichMarkdownBlock.FileCard -> RichChatFileCard(block.ref)
        is RichMarkdownBlock.FileCardList -> Column(
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            block.refs.forEach { RichChatFileCard(it) }
        }
        is RichMarkdownBlock.OrderedList -> MarkdownList(block.items, ordered = true)
        is RichMarkdownBlock.UnorderedList -> MarkdownList(block.items, ordered = false)
        is RichMarkdownBlock.Code -> MarkdownCodeBlock(block)
        is RichMarkdownBlock.Table -> MarkdownTable(block)
        is RichMarkdownBlock.Quote -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(
                Modifier
                    .widthIn(min = 3.dp, max = 3.dp)
                    .background(
                        MaterialTheme.colorScheme.outlineVariant,
                        RoundedCornerShape(2.dp),
                    )
                    .padding(vertical = 12.dp),
            )
            RichMarkdownText(
                text = richInlineMarkdown(block.text, linkColor = PoracodeTheme.colors.accent),
                style = MaterialTheme.typography.bodyMedium,
                fontSize = size.sp,
                lineHeight = (size + 6).sp,
                fontStyle = FontStyle.Italic,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun MarkdownBodyText(text: String) {
    val size = LocalChatTextSizeSp.current
    val citations = remember(text) { RichSourceCitationParser.extract(text) }
    val display = remember(text, citations) {
        val stripped = if (citations.isEmpty()) text else RichSourceCitationParser.stripTags(text)
        RichMathAndTaskHelper.expandInlineMath(stripped)
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (display.isNotBlank()) {
            RichMarkdownText(
                text = richInlineMarkdown(display, linkColor = PoracodeTheme.colors.accent),
                style = MaterialTheme.typography.bodyMedium,
                fontSize = size.sp,
                lineHeight = (size + 6).sp,
            )
        }
        if (citations.isNotEmpty()) {
            RichChatSourceCitationRow(citations)
        }
    }
}

@Composable
private fun MarkdownList(items: List<String>, ordered: Boolean) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        items.forEachIndexed { index, rawItem ->
            val parsed = RichMathAndTaskHelper.parseListItem(rawItem)
            Row(
                modifier = Modifier.padding(start = (parsed.depth * 14).dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!ordered && parsed.taskChecked != null) {
                    Text(
                        text = if (parsed.taskChecked) "☑" else "☐",
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (parsed.taskChecked) PoracodeTheme.colors.accent else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.widthIn(min = 20.dp),
                    )
                } else {
                    Text(
                        text = if (ordered) "${index + 1}." else "•",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.widthIn(min = 20.dp),
                    )
                }
                val cardRef = com.poracode.app.chat.RichChatFilePolicy.markdownLink(parsed.text)
                    ?.let { (_, dest) -> com.poracode.app.chat.RichChatFilePolicy.markdownFileRef(dest) }
                if (cardRef != null) {
                    RichChatFileCard(cardRef, Modifier.weight(1f))
                } else {
                    MarkdownBodyText(parsed.text)
                }
            }
        }
    }
}

@Composable
internal fun MarkdownCodeBlock(block: RichMarkdownBlock.Code, showsCopyAction: Boolean = true) {
    // Transcript fences start wrapped and keep their own toggle state while
    // mounted. Settling a reply that contains an inline visual remounts fences
    // under RichAssistantMarkdown, which resets this local state. Embedded code
    // without transcript actions keeps its prior horizontal scrolling.
    var linesWrapped by rememberSaveable(showsCopyAction) { mutableStateOf(showsCopyAction) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(MaterialTheme.colorScheme.surfaceContainerHighest),
    ) {
        val canCopy = showsCopyAction && block.source.isNotEmpty()
        if (block.language != null || canCopy) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.weight(1f)) {
                    block.language?.let {
                        Text(
                            text = it,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            modifier = Modifier.padding(top = if (canCopy) 0.dp else 8.dp),
                        )
                    }
                }
                if (canCopy) {
                    val context = LocalContext.current
                    val wrapLabel = stringResource(R.string.rich_chat_wrap_lines)
                    PoracodeIconButton(
                        icon = PoracodeIcons.WrapText,
                        contentDescription = wrapLabel,
                        onClick = { linesWrapped = !linesWrapped },
                        iconSize = 16.dp,
                        tint = if (linesWrapped) PoracodeTheme.colors.foreground else PoracodeTheme.colors.muted,
                        role = Role.Switch,
                        toggleableState = if (linesWrapped) ToggleableState.On else ToggleableState.Off,
                        modifier = Modifier.size(48.dp),
                    )
                    val label = stringResource(R.string.rich_chat_copy_code)
                    PoracodeIconButton(
                        icon = PoracodeIcons.ContentCopy,
                        contentDescription = label,
                        onClick = { copyToClipboard(context, label, block.source) },
                        iconSize = 16.dp,
                        tint = PoracodeTheme.colors.muted,
                        modifier = Modifier.size(48.dp),
                    )
                }
            }
        }
        val isDark = PoracodeTheme.colors.isDark
        val highlighted = remember(block.source, block.language, isDark) {
            RichMarkdownCodeHighlighter.highlight(block.source, block.language, isDark)
        }
        val scrollState = rememberScrollState()
        Text(
            text = highlighted,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            lineHeight = 17.sp,
            modifier = if (linesWrapped) {
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp)
            } else {
                Modifier
                    .horizontalScroll(scrollState)
                    .padding(horizontal = 10.dp, vertical = 8.dp)
            },
        )
    }
}

@Composable
private fun MarkdownTable(table: RichMarkdownBlock.Table) {
    val columns = maxOf(table.headers.size, table.rows.maxOfOrNull(List<String>::size) ?: 0)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(MaterialTheme.colorScheme.surfaceContainerLow)
            .horizontalScroll(rememberScrollState()),
    ) {
        MarkdownTableRow(table.headers, columns, header = true)
        table.rows.forEach { row ->
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            MarkdownTableRow(row, columns, header = false)
        }
    }
}

@Composable
private fun MarkdownTableRow(cells: List<String>, columns: Int, header: Boolean) {
    Row(
        modifier = Modifier
            .background(
                if (header) MaterialTheme.colorScheme.surfaceContainerHigh else Color.Transparent,
            )
            .padding(horizontal = 4.dp),
    ) {
        repeat(columns) { index ->
            RichMarkdownText(
                text = richInlineMarkdown(cells.getOrElse(index) { "" }, linkColor = PoracodeTheme.colors.accent),
                style = MaterialTheme.typography.bodySmall,
                fontWeight = if (header) FontWeight.SemiBold else FontWeight.Normal,
                modifier = Modifier
                    .widthIn(min = 112.dp, max = 220.dp)
                    .padding(horizontal = 8.dp, vertical = 7.dp),
            )
        }
    }
}

internal fun richInlineMarkdown(
    source: String,
    linkColor: Color = Color.Unspecified,
    plainText: Boolean = false,
): AnnotatedString = buildAnnotatedString {
    var index = 0
    while (index < source.length) {
        val token = if (plainText) webLinkToken(source, index, linkColor) else inlineToken(source, index, linkColor)
        if (token == null) {
            append(source[index])
            index += 1
        } else {
            val start = length
            append(token.text)
            addStyle(token.style, start, length)
            token.url?.let { addStringAnnotation("URL", it, start, length) }
            index = token.endExclusive
        }
    }
}

private data class RichInlineToken(
    val text: String,
    val style: SpanStyle,
    val endExclusive: Int,
    val url: String? = null,
)

private fun webLinkToken(source: String, index: Int, linkColor: Color): RichInlineToken? {
    if (source[index].lowercaseChar() != 'h' || (index > 0 && source[index - 1].isLetterOrDigit())) return null
    if (!source.regionMatches(index, "https://", 0, 8, ignoreCase = true) &&
        !source.regionMatches(index, "http://", 0, 7, ignoreCase = true)
    ) return null
    var end = index
    var depth = 0
    while (end < source.length && !source[end].isWhitespace() && source[end] !in "<>\"") {
        if (source[end] == '(') depth++
        if (source[end] == ')' && --depth < 0) break
        end++
    }
    while (end > index && source[end - 1] in ".,;:!?") end--
    val url = ChatPullRequestLinks.webUrl(source.substring(index, end)) ?: return null
    return RichInlineToken(
        text = url,
        style = SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline),
        endExclusive = end,
        url = url,
    )
}

private fun inlineToken(source: String, index: Int, linkColor: Color): RichInlineToken? {
    fun delimited(marker: String, style: SpanStyle): RichInlineToken? {
        if (!source.startsWith(marker, index)) return null
        val underscore = marker[0] == '_'
        if (underscore && (
                source.getOrNull(index - 1)?.isMarkdownWordCharacter() == true ||
                    source.getOrNull(index + marker.length)?.let { it == '_' || it.isWhitespace() } == true
                )
        ) return null
        var end = source.indexOf(marker, index + marker.length)
        while (underscore && end >= 0 && (
                source.getOrNull(end - 1)?.let { it == '_' || it.isWhitespace() } == true ||
                    source.getOrNull(end + marker.length)?.isMarkdownWordCharacter() == true
                )
        ) {
            end = source.indexOf(marker, end + marker.length)
        }
        if (end <= index + marker.length) return null
        return RichInlineToken(
            source.substring(index + marker.length, end),
            style,
            end + marker.length,
        )
    }

    webLinkToken(source, index, linkColor)?.let { return it }

    delimited("**", SpanStyle(fontWeight = FontWeight.Bold))?.let { return it }
    delimited("__", SpanStyle(fontWeight = FontWeight.Bold))?.let { return it }
    delimited("~~", SpanStyle(textDecoration = TextDecoration.LineThrough))?.let { return it }
    delimited("`", SpanStyle(fontFamily = FontFamily.Monospace))?.let { return it }

    if (source[index] == '[') {
        val labelEnd = source.indexOf("](", index + 1)
        val urlEnd = if (labelEnd >= 0) source.indexOf(')', labelEnd + 2) else -1
        if (labelEnd > index + 1 && urlEnd > labelEnd + 2) {
            return RichInlineToken(
                text = source.substring(index + 1, labelEnd),
                style = SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline),
                endExclusive = urlEnd + 1,
                url = source.substring(labelEnd + 2, urlEnd),
            )
        }
    }

    delimited("*", SpanStyle(fontStyle = FontStyle.Italic))?.let { return it }
    delimited("_", SpanStyle(fontStyle = FontStyle.Italic))?.let { return it }
    return null
}

/** Underscores inside identifiers are text, including Unicode combining marks. */
private fun Char.isMarkdownWordCharacter(): Boolean = isLetterOrDigit() || this == '_' ||
    when (category) {
        CharCategory.NON_SPACING_MARK,
        CharCategory.COMBINING_SPACING_MARK,
        CharCategory.ENCLOSING_MARK -> true
        else -> false
    }
