package com.poracode.app.session.repositories

import com.poracode.app.model.RemoteClientException
import com.poracode.app.session.richchat.sanitized
import com.poracode.app.transport.richchat.RichChatMutationOutcomeUnknownException
import com.poracode.app.transport.richchat.RichChatRemoteRejectedException
import com.poracode.app.transport.richchat.executeRichChatOperation
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoryHostErrorTest {
    private suspend fun rewind(status: Int, code: String): Exception = try {
        executeRichChatOperation("revert", mutating = true) {
            throw RemoteClientException("api is on another branch", status, code)
        }
    } catch (error: Exception) {
        error
    }

    @Test
    fun blockedRewindIsDefiniteAndKeepsTheHostMessage() = runTest {
        val error = rewind(500, "checkpoint_repository_blocked")
        assertTrue(error is RichChatRemoteRejectedException)
        val shown = error.sanitized(mutation = true)
        assertEquals("checkpoint_repository_blocked", shown.code)
        assertEquals("api is on another branch", shown.hostMessage)
        assertFalse(shown.requestMayHaveCommitted)
    }

    @Test
    fun failedRewindKeepsTheHostMessage() = runTest {
        val shown = rewind(409, "checkpoint_repository_restore_failed").sanitized(mutation = true)
        assertEquals("api is on another branch", shown.hostMessage)
    }

    @Test
    fun otherErrorsNeverShowTheHostMessage() = runTest {
        assertTrue(rewind(500, "internal") is RichChatMutationOutcomeUnknownException)
        assertNull(rewind(400, "invalid_request").sanitized(mutation = true).hostMessage)
    }
}
