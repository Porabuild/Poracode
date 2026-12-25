package com.poracode.app.model

class RemoteClientException(
    message: String,
    val status: Int,
    val code: String,
    /**
     * Value of the trusted parent-origin response marker
     * (`x-poracode-environment-auth-authority`) when the server set it. Only
     * the parent proxy's own authentication-step rejections carry `"parent"`;
     * the proxy strips the whole reserved namespace from child responses, so a
     * client must never infer authority from status alone (R1).
     */
    val environmentAuthAuthority: String? = null,
    val retryAfterMs: Long? = null,
) : Exception(message) {
    val isUnauthorized: Boolean get() = status == 401 || status == 403
    val isNotFound: Boolean get() = status == 404
    val isTransportFailure: Boolean
        get() = status == 0 || status == 502 || status == 504 || code == "timeout" || code == "network"

    /** True when the trusted marker proves the parent authority rejected this dispatch. */
    val isEnvironmentParentRejection: Boolean
        get() = environmentAuthAuthority == ENVIRONMENT_AUTH_AUTHORITY_PARENT

    companion object {
        /** Trusted parent-origin marker value. */
        const val ENVIRONMENT_AUTH_AUTHORITY_PARENT = "parent"

        /** Typed repair codes; the UI localizes by code, never by message. */
        const val ENVIRONMENT_PARENT_NEEDS_REPAIR = "environment_parent_needs_repair"

        /**
         * Two local environment records derive the same normalized proxy
         * endpoint with different `(parent, environmentId)` grants (endpoint
         * aliases, e.g. base URLs that differ only by a trailing slash). The
         * client refuses to pick a winner: every dispatch for that endpoint
         * fails closed before dialing and the records stay visible for the user
         * to resolve explicitly.
         */
        const val ENVIRONMENT_AUTHORITY_CONFLICT = "environment_authority_conflict"

        /**
         * Marker-proven parent 401. Native ships without a refresh grant (ADR
         * §13): the only recovery is re-pairing the parent, so this is a typed
         * repair state, never an invented refresh.
         */
        fun environmentParentNeedsRepair(cause: RemoteClientException? = null) =
            RemoteClientException(
                "The paired server that owns this environment must be re-paired from the desktop.",
                401,
                ENVIRONMENT_PARENT_NEEDS_REPAIR,
                environmentAuthAuthority = cause?.environmentAuthAuthority
                    ?: ENVIRONMENT_AUTH_AUTHORITY_PARENT,
            )

        /** Typed fail-closed refusal for aliased environment endpoints; no grant is guessed. */
        fun environmentAuthorityConflict() = RemoteClientException(
            "Two paired hosts share this environment endpoint. Remove one pairing and pair again.",
            409,
            ENVIRONMENT_AUTHORITY_CONFLICT,
        )

        fun invalidResponse(message: String) =
            RemoteClientException(message, 500, "invalid_response")

        fun protocolMismatch(found: Int?) =
            RemoteClientException(
                PairingExceptionMessage.protocolMismatch,
                409,
                "protocol_version_mismatch",
            )
    }
}

private object PairingExceptionMessage {
    const val protocolMismatch =
        "This app version is incompatible with that server. Update both to the same version."
}
