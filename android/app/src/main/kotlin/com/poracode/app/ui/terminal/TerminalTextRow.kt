package com.poracode.app.ui.terminal

/** The mutable cell rows [TerminalTextBuffer] projects a transcript into. */
internal data class TerminalCell(val text: String, val style: TerminalAnsiStyle, val width: Int = 1)

internal class TerminalRow {
    var softWrapped = false
    var cells = ArrayDeque<TerminalCell>()
        private set
    var utf16Units = 0
    private var peakCells = 0

    fun add(cell: TerminalCell) {
        cells += cell
        utf16Units += cell.text.length
        peakCells = maxOf(peakCells, cells.size)
    }

    fun set(column: Int, cell: TerminalCell) {
        utf16Units += cell.text.length - cells[column].text.length
        cells[column] = cell
    }

    fun trim(count: Int, fromStart: Boolean) {
        repeat(count) {
            val removed = if (fromStart) cells.removeFirst() else cells.removeLast()
            utf16Units -= removed.text.length
        }
        // Erasing a large row must release its backing array, not only its cells.
        if (cells.isEmpty() || cells.size < peakCells / 2) {
            cells = ArrayDeque(cells)
            peakCells = cells.size
        }
    }

    /**
     * This row cut into soft-wrapped rows of at most [width] cells, in one pass.
     * A wide glyph moves to the next row whole.
     */
    fun wrapped(width: Int): List<TerminalRow> {
        val rows = mutableListOf<TerminalRow>()
        var start = 0
        while (start < cells.size) {
            var end = minOf(start + width, cells.size)
            if (end < cells.size && cells[end].width == 0) end -= 1
            val row = TerminalRow()
            row.softWrapped = start > 0 || softWrapped
            for (index in start until end) row.add(cells[index])
            rows += row
            start = end
        }
        return rows
    }
}
