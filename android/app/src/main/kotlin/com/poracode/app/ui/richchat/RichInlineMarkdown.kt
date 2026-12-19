package com.poracode.app.ui.richchat

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import com.poracode.app.ui.theme.GeistMono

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
    delimited("`", SpanStyle(fontFamily = GeistMono))?.let { return it }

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
