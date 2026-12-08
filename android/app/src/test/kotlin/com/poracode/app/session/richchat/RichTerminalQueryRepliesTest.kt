package com.poracode.app.session.richchat

import com.poracode.remote.v3.generated.TerminalCursorFrame
import com.poracode.remote.v3.generated.TerminalCursorFrameKind
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class RichTerminalQueryRepliesTest {
    @Test
    fun baselineSuffixFromRepliesFromCursorAnswersDa1Once() = runTest {
        val bridge = RichTerminalQueryReplies()
        val replies = mutableListOf<String>()
        val collection = launch { bridge.replies.toList(replies) }
        runCurrent()

        bridge.offer(baselineFrame(repliesFromCursor = 5L))
        runCurrent()

        assertEquals(listOf("\u001B[?1;2c"), replies)
        collection.cancel()
    }

    @Test
    fun baselineWithoutRepliesFromCursorAnswersNothing() = runTest {
        val bridge = RichTerminalQueryReplies()
        val replies = mutableListOf<String>()
        val collection = launch { bridge.replies.toList(replies) }
        runCurrent()

        bridge.offer(baselineFrame(repliesFromCursor = null))
        runCurrent()

        assertTrue(replies.isEmpty())
        collection.cancel()
    }

    private fun baselineFrame(repliesFromCursor: Long?): TerminalCursorFrame {
        val data = "hello\u001B[0c"
        return TerminalCursorFrame(
            kind = TerminalCursorFrameKind.BASELINE,
            terminalId = "terminal-1",
            watchId = "watch-1",
            generation = "generation-1",
            fromCursor = 0L,
            toCursor = data.length.toLong(),
            data = data,
            repliesFromCursor = repliesFromCursor,
        )
    }
}
