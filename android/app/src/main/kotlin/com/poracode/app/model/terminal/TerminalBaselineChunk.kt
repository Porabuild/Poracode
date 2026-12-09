package com.poracode.app.model.terminal

import com.poracode.remote.v3.generated.TerminalCursorGenerationBoundary

/**
 * One ordered slice of a cursor-sync v2 chunked baseline. The final chunk
 * (`chunkIndex == chunkCount - 1`) completes the baseline — there is no
 * separate completion frame. Ranges are contiguous JS UTF-16 code units:
 * `toCursor - fromCursor == data.length` and chunk `k+1.from == chunk k.to`.
 */
data class TerminalBaselineChunk(
    val terminalId: String,
    val watchId: String,
    /** Null = replace-only window (SQLite fallback), still chunked. */
    val generation: String?,
    val chunkIndex: Int,
    val chunkCount: Int,
    val fromCursor: Long,
    val toCursor: Long,
    val data: String,
    val processState: TerminalProcessState,
    val dimensions: TerminalDimensions?,
    /** True = delta from the client's resume cursor; false = full window. */
    val resumeServed: Boolean,
    /** Observed PTY width for this chunk's homogeneous span; null = unknown. */
    val terminalColumns: Int? = null,
    val generationBoundaries: List<TerminalCursorGenerationBoundary> = emptyList(),
    /** Absolute cursor from which baseline bytes were never streamed live and
     * are recent enough to answer terminal queries; null = whole baseline
     * is historical. */
    val repliesFromCursor: Long? = null,
) {
    init {
        require(terminalId.isNotEmpty()) { "terminalId must not be empty" }
        require(watchId.isNotEmpty()) { "watchId must not be empty" }
        require(chunkIndex >= 0) { "chunkIndex must be non-negative" }
        require(chunkCount > 0) { "chunkCount must be positive" }
        require(chunkIndex < chunkCount) { "chunkIndex must be < chunkCount" }
        require(fromCursor >= 0L) { "fromCursor must be non-negative" }
        require(toCursor >= fromCursor) { "toCursor must be >= fromCursor" }
        require(toCursor - fromCursor == data.length.toLong()) {
            "toCursor - fromCursor must equal data length"
        }
    }
}
