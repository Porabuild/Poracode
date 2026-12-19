package com.poracode.app.ui.richchat

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

internal data class RichChatFindHighlight(
    val query: String = "",
    val matchCase: Boolean = false,
)

internal val LocalRichChatFindHighlight = compositionLocalOf { RichChatFindHighlight() }

private data class WebLinkMenu(val url: String, val position: Offset)

@Composable
internal fun RichMarkdownText(
    text: AnnotatedString,
    modifier: Modifier = Modifier,
    style: TextStyle = LocalTextStyle.current,
    fontSize: TextUnit = TextUnit.Unspecified,
    lineHeight: TextUnit = TextUnit.Unspecified,
    fontWeight: FontWeight? = null,
    fontStyle: FontStyle? = null,
    color: Color = Color.Unspecified,
    maxLines: Int = Int.MAX_VALUE,
    overflow: TextOverflow = TextOverflow.Clip,
    onTextLayout: ((TextLayoutResult) -> Unit)? = null,
) {
    val findHighlight = LocalRichChatFindHighlight.current
    val highlightColor = PoracodeTheme.colors.accent.copy(alpha = 0.28f)
    val displayText = remember(text, findHighlight, highlightColor) {
        if (findHighlight.query.isBlank()) {
            text
        } else {
            applyFindHighlight(text, findHighlight.query, findHighlight.matchCase, highlightColor)
        }
    }
    val hasWebLink = remember(displayText) {
        displayText.getStringAnnotations("URL", 0, displayText.length).any {
            ChatPullRequestLinks.webUrl(it.item) != null
        }
    }
    if (!hasWebLink) {
        Text(
            text = displayText,
            modifier = modifier,
            style = style,
            fontSize = fontSize,
            lineHeight = lineHeight,
            fontWeight = fontWeight,
            fontStyle = fontStyle,
            color = color,
            maxLines = maxLines,
            overflow = overflow,
            onTextLayout = onTextLayout ?: {},
        )
        return
    }
    WebLinkMarkdownText(
        text = displayText,
        modifier = modifier,
        style = style,
        fontSize = fontSize,
        lineHeight = lineHeight,
        fontWeight = fontWeight,
        fontStyle = fontStyle,
        color = color,
        maxLines = maxLines,
        overflow = overflow,
        onTextLayout = onTextLayout,
    )
}

@Composable
private fun WebLinkMarkdownText(
    text: AnnotatedString,
    modifier: Modifier,
    style: TextStyle,
    fontSize: TextUnit,
    lineHeight: TextUnit,
    fontWeight: FontWeight?,
    fontStyle: FontStyle?,
    color: Color,
    maxLines: Int,
    overflow: TextOverflow,
    onTextLayout: ((TextLayoutResult) -> Unit)?,
) {
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val opener = LocalChatLinkOpener.current
    val density = LocalDensity.current
    val copyLabel = stringResource(R.string.rich_chat_copy_link)
    val browserLabel = stringResource(R.string.rich_chat_open_in_browser)
    val layoutState = remember { mutableStateOf<TextLayoutResult?>(null) }
    var menu by remember { mutableStateOf<WebLinkMenu?>(null) }
    val openDefault: (String) -> Unit = { raw ->
        val url = ChatPullRequestLinks.webUrl(raw)
        if (url != null && opener?.open(url) != true) {
            runCatching { uriHandler.openUri(url) }
        }
    }
    val latestOpen by rememberUpdatedState(openDefault)
    Box {
        Text(
            text = text,
            modifier = modifier
                .pointerInput(text) {
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        val layoutResult = layoutState.value ?: return@awaitEachGesture
                        val offset = layoutResult.getOffsetForPosition(down.position)
                        val annotation = text.getStringAnnotations("URL", offset, offset)
                            .firstOrNull { offset >= it.start && offset < it.end }
                            ?.takeIf { ChatPullRequestLinks.webUrl(it.item) != null }
                            ?: return@awaitEachGesture
                        down.consume()
                        var cancelled = false
                        val up = withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) {
                            val result = waitForUpOrCancellation()
                            if (result == null) cancelled = true
                            result
                        }
                        if (up != null) {
                            up.consume()
                            latestOpen(annotation.item)
                        } else if (!cancelled) {
                            menu = WebLinkMenu(annotation.item, down.position)
                            waitForUpOrCancellation()
                        }
                    }
                },
            onTextLayout = { result ->
                layoutState.value = result
                onTextLayout?.invoke(result)
            },
            style = style,
            fontSize = fontSize,
            lineHeight = lineHeight,
            fontWeight = fontWeight,
            fontStyle = fontStyle,
            color = color,
            maxLines = maxLines,
            overflow = overflow,
        )
        val activeMenu = menu
        DropdownMenu(
            expanded = activeMenu != null,
            onDismissRequest = { menu = null },
            offset = activeMenu?.let {
                with(density) {
                    DpOffset(it.position.x.toDp(), it.position.y.toDp())
                }
            } ?: DpOffset.Zero,
        ) {
            if (activeMenu != null) {
                val url = ChatPullRequestLinks.webUrl(activeMenu.url)
                if (url != null) {
                    DropdownMenuItem(
                        text = { Text(copyLabel) },
                        leadingIcon = {
                            Icon(PoracodeIcons.ContentCopy, null, Modifier.size(16.dp))
                        },
                        onClick = {
                            menu = null
                            copyToClipboard(context, copyLabel, url)
                        },
                    )
                    DropdownMenuItem(
                        text = { Text(browserLabel) },
                        leadingIcon = {
                            Icon(PoracodeIcons.Link, null, Modifier.size(16.dp))
                        },
                        onClick = {
                            menu = null
                            runCatching { uriHandler.openUri(url) }
                        },
                    )
                }
            }
        }
    }
}
