package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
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
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.poracode.app.R
import com.poracode.app.chat.RichChatFilePolicy
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.theme.GeistMono
import com.poracode.app.ui.theme.LocalChatTextSizeSp
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun RichMarkdownView(source: String, modifier: Modifier = Modifier) {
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
    val colors = PoracodeTheme.colors
    when (block) {
        is RichMarkdownBlock.Heading -> RichMarkdownText(
            text = richInlineMarkdown(block.text, linkColor = colors.accent),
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
        is RichMarkdownBlock.FileCardList -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            block.refs.forEach { RichChatFileCard(it) }
        }
        is RichMarkdownBlock.OrderedList -> MarkdownList(block.items, ordered = true)
        is RichMarkdownBlock.UnorderedList -> MarkdownList(block.items, ordered = false)
        is RichMarkdownBlock.Code -> MarkdownCodeBlock(block)
        is RichMarkdownBlock.Table -> MarkdownTable(block)
        is RichMarkdownBlock.Quote -> Row(
            modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Min),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                Modifier
                    .width(3.dp)
                    .fillMaxHeight()
                    .background(colors.separator, RoundedCornerShape(2.dp)),
            )
            RichMarkdownText(
                text = richInlineMarkdown(block.text, linkColor = colors.accent),
                style = MaterialTheme.typography.bodyMedium,
                fontSize = size.sp,
                lineHeight = (size + 6).sp,
                fontStyle = FontStyle.Italic,
                color = colors.muted,
                modifier = Modifier.weight(1f).padding(vertical = 2.dp),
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
    val colors = PoracodeTheme.colors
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
                        color = if (parsed.taskChecked) colors.foreground else colors.muted,
                        modifier = Modifier.widthIn(min = 20.dp),
                    )
                } else {
                    Text(
                        text = if (ordered) "${index + 1}." else "•",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = colors.muted,
                        modifier = Modifier.widthIn(min = 20.dp),
                    )
                }
                val cardRef = RichChatFilePolicy.markdownLink(parsed.text)
                    ?.let { (_, dest) -> RichChatFilePolicy.markdownFileRef(dest) }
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
    val colors = PoracodeTheme.colors
    var linesWrapped by rememberSaveable(showsCopyAction) { mutableStateOf(showsCopyAction) }
    val codeShape = RoundedCornerShape(PoracodeRadius.chip)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(codeShape)
            .background(colors.surfaceSecondary)
            .border(1.dp, colors.hairlineSoft, codeShape),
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
                            color = colors.muted,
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
                        tint = if (linesWrapped) colors.foreground else colors.muted,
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
                        tint = colors.muted,
                        modifier = Modifier.size(48.dp),
                    )
                }
            }
        }
        val highlighted = remember(block.source, block.language, colors.isDark) {
            RichMarkdownCodeHighlighter.highlight(block.source, block.language, colors.isDark)
        }
        val scrollState = rememberScrollState()
        Text(
            text = highlighted,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = GeistMono,
            fontSize = 12.sp,
            lineHeight = 17.sp,
            modifier = if (linesWrapped) {
                Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp)
            } else {
                Modifier.horizontalScroll(scrollState).padding(horizontal = 10.dp, vertical = 8.dp)
            },
        )
    }
}

@Composable
private fun MarkdownTable(table: RichMarkdownBlock.Table) {
    val colors = PoracodeTheme.colors
    val columns = maxOf(table.headers.size, table.rows.maxOfOrNull(List<String>::size) ?: 0)
    val tableShape = RoundedCornerShape(PoracodeRadius.chip)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(tableShape)
            .background(colors.surface)
            .border(1.dp, colors.hairlineSoft, tableShape)
            .horizontalScroll(rememberScrollState()),
    ) {
        MarkdownTableRow(table.headers, columns, header = true)
        table.rows.forEach { row ->
            HorizontalDivider(color = colors.hairlineSoft)
            MarkdownTableRow(row, columns, header = false)
        }
    }
}

@Composable
private fun MarkdownTableRow(cells: List<String>, columns: Int, header: Boolean) {
    val colors = PoracodeTheme.colors
    Row(
        modifier = Modifier
            .background(if (header) colors.surfaceSecondary else Color.Transparent)
            .padding(horizontal = 4.dp),
    ) {
        repeat(columns) { index ->
            RichMarkdownText(
                text = richInlineMarkdown(cells.getOrElse(index) { "" }, linkColor = colors.accent),
                style = MaterialTheme.typography.bodySmall,
                fontWeight = if (header) FontWeight.SemiBold else FontWeight.Normal,
                modifier = Modifier
                    .widthIn(min = 112.dp, max = 220.dp)
                    .padding(horizontal = 8.dp, vertical = 7.dp),
            )
        }
    }
}
