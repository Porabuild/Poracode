package com.poracode.app.transport.richchat

import kotlinx.coroutines.CancellationException

sealed class RichChatTransportException(message: String) : Exception(message)

class RichChatInvalidRequestException(message: String) : RichChatTransportException(message)

class RichChatAuthorizationException(val status: Int) :
    RichChatTransportException("Remote authorization failed.")

class RichChatRemoteRejectedException(
    val status: Int,
    /** Set only when the host names the repository that blocked the request. */
    val repositoryProblem: RichChatRepositoryProblem? = null,
) : RichChatTransportException("The remote host rejected the request.")

/** A repository error of the host, whose [message] may be shown as it is. */
data class RichChatRepositoryProblem(val code: String, val message: String)

/**
 * The revert request settled server-side with a failed outcome; retry is
 * idempotent. The journal owns the partial state — the provider phase may
 * already have rolled back while files/truncate did not run — so this stays
 * a definite (non-ambiguous) failure and the server resumes on retry.
 */
class RichChatRevertFailedException : RichChatTransportException("The checkpoint revert failed.")

class RichChatMutationOutcomeUnknownException(val operation: String) :
    RichChatTransportException("The remote mutation outcome is unknown.")

class RichChatTransportUnavailableException :
    RichChatTransportException("The remote host could not be reached.")

class RichChatInvalidResponseException :
    RichChatTransportException("The remote host returned an invalid response.")

class RichChatMutationCancelledException(val operation: String) :
    CancellationException("The remote mutation was cancelled; its outcome may be unknown.")

class RichChatRequestCancelledException(val operation: String) :
    CancellationException("The remote request was cancelled.")

class RichChatRawTransportUnavailableException :
    RichChatTransportException("A raw binary transport is required for this operation.")
