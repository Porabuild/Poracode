package com.poracode.app.transport.richchat

import com.poracode.app.model.RemoteClientException
import com.poracode.app.transport.RemoteMutationClassification
import kotlinx.coroutines.CancellationException

/** Normalize cancellation and ambiguous delivery at the transport boundary. */
internal suspend fun <T> executeRichChatOperation(
    operation: String,
    mutating: Boolean,
    invalidResponseCodes: Set<String> = emptySet(),
    request: suspend () -> T,
): T =
    try {
        request()
    } catch (_: CancellationException) {
        if (mutating) {
            throw RichChatMutationCancelledException(operation)
        } else {
            throw RichChatRequestCancelledException(operation)
        }
    } catch (error: RemoteClientException) {
        when {
            error.status == 401 || error.status == 403 ->
                throw RichChatAuthorizationException(error.status)
            RemoteMutationClassification.requestMayHaveCommitted(error, mutating) ->
                throw RichChatMutationOutcomeUnknownException(operation)
            !mutating && error.code in invalidResponseCodes -> throw RichChatInvalidResponseException()
            error.isTransportFailure -> throw RichChatTransportUnavailableException()
            else -> throw RichChatRemoteRejectedException(error.status)
        }
    } catch (_: Exception) {
        if (mutating) {
            throw RichChatMutationOutcomeUnknownException(operation)
        } else {
            throw RichChatTransportUnavailableException()
        }
    }
