package com.poracode.app.session.richchat

import kotlinx.coroutines.flow.StateFlow

internal fun StateFlow<RichChatHostLease?>.currentLease(
    capability: RichChatCapability,
): Pair<RichChatHostLease?, RichChatOperationFailure?> {
    val lease = value ?: return null to RichChatOperationFailure.NoSession
    if (!lease.online) return lease to RichChatOperationFailure.Offline
    if (!lease.ready) return lease to RichChatOperationFailure.SessionNotReady
    if (capability.scope !in lease.scopes) {
        return lease to RichChatOperationFailure.AuthorizationDenied(
            requiredScope = capability.scope,
            missingScope = true,
        )
    }
    return lease to null
}

internal fun StateFlow<RichChatHostLease?>.isCurrent(lease: RichChatHostLease): Boolean {
    val current = value ?: return false
    return current.key == lease.key && current.online && current.ready
}

internal fun RichChatHostLease?.canOperateTerminal(): Boolean =
    this != null && online && ready &&
        RichChatCapability.TerminalRead.scope in scopes &&
        RichChatCapability.TerminalOperate.scope in scopes

internal fun Throwable.asRichChatFailure(
    capability: RichChatCapability,
    defaultMayHaveCommitted: Boolean,
): RichChatOperationFailure {
    val gateway = this as? RichChatGatewayException
    return when (gateway?.statusCode) {
        401 -> RichChatOperationFailure.AuthenticationRequired
        403 -> if (gateway.code == RICH_CHAT_PROCEDURE_NOT_ALLOWED) {
            // The host's procedure allowlist rejected the verb — not a scope
            // denial. Carrying the code lets the session-action inventory hide
            // quietly for an old host while everything else stays visible.
            RichChatOperationFailure.Remote(
                statusCode = 403,
                code = gateway.code,
                requestMayHaveCommitted = false,
            )
        } else {
            RichChatOperationFailure.AuthorizationDenied(
                requiredScope = capability.scope,
                missingScope = gateway.code == "missing_scope",
            )
        }
        else -> when (gateway?.code) {
            "invalid_request" -> RichChatOperationFailure.InvalidRequest
            "invalid_response" -> if (defaultMayHaveCommitted) {
                RichChatOperationFailure.Remote(
                    statusCode = gateway?.statusCode,
                    code = "invalid_response",
                    requestMayHaveCommitted = true,
                )
            } else {
                RichChatOperationFailure.InvalidResponse
            }
            else -> RichChatOperationFailure.Remote(
                statusCode = gateway?.statusCode,
                code = gateway?.code ?: "remote_error",
                requestMayHaveCommitted = gateway?.requestMayHaveCommitted
                    ?: defaultMayHaveCommitted,
                hostMessage = gateway?.hostMessage,
            )
        }
    }
}
