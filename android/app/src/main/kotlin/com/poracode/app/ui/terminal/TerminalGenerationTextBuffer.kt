package com.poracode.app.ui.terminal

import com.poracode.remote.v3.generated.TerminalCursorColumnChange
import com.poracode.remote.v3.generated.TerminalCursorGenerationBoundary

data class TerminalRenderedDocument(
    val lines: List<String>,
    /** Same logical lines as [lines], grouped into style runs for ANSI-colored rendering. */
    val styledLines: List<List<TerminalStyledRun>>,
    val revision: Long,
)

/** Projects each generation independently so screen erases cannot delete earlier history. */
class TerminalGenerationTextBuffer {
    private val buffers = mutableMapOf<Long, TerminalTextBuffer>()
    private var revision = 0L

    @Synchronized
    fun update(
        transcript: String,
        fromCursor: Long,
        columnChanges: List<TerminalCursorColumnChange>,
        boundaries: List<TerminalCursorGenerationBoundary>,
        banner: String,
    ): TerminalRenderedDocument {
        val end = fromCursor + transcript.length
        val lines = mutableListOf<String>()
        val styled = mutableListOf<List<TerminalStyledRun>>()
        val used = mutableSetOf<Long>()
        var position = fromCursor
        fun appendPart(to: Long) {
            if (to == position) return
            used.add(position)
            val part = transcript.substring((position - fromCursor).toInt(), (to - fromCursor).toInt())
            val rendered = buffers.getOrPut(position) { TerminalTextBuffer() }.update(part, position, columnChanges)
            lines.addAll(rendered.lines)
            styled.addAll(rendered.styledLines)
            position = to
        }
        for (boundary in boundaries) {
            if (boundary.fromCursor < position || boundary.fromCursor > end) continue
            appendPart(boundary.fromCursor)
            repeat(boundary.count) {
                lines.add(banner)
                styled.add(listOf(TerminalStyledRun(banner, TerminalAnsiStyle())))
            }
        }
        appendPart(end)
        buffers.keys.retainAll(used)
        revision += 1
        return TerminalRenderedDocument(lines, styled, revision)
    }
}
