package com.poracode.app.transport.richchat

import com.poracode.app.model.RemoteClientException
import com.poracode.app.protocol.GeneratedRemoteV3RichChatContract
import java.net.URLEncoder

internal data class PreparedRichChatMutation(
    val path: String,
    val body: String,
    val headers: Map<String, String> = emptyMap(),
)

internal inline fun <T> prepareRichChatRequest(block: () -> T): T = try {
    block()
} catch (_: RemoteClientException) {
    throw RichChatInvalidRequestException("Rich-chat request failed contract validation.")
}

internal fun encodeRichChatPathSegment(value: String): String =
    URLEncoder.encode(value, Charsets.UTF_8.name())
        .replace("+", "%20")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")")
        .replace("%7E", "~")

internal fun richChatRouteMetadata(
    id: String,
    bodyKind: String,
    responseKind: String,
): GeneratedRemoteV3RichChatContract.RouteMetadata {
    val metadata = prepareRichChatRequest { GeneratedRemoteV3RichChatContract.routeMetadata(id) }
    if (metadata.bodyKind != bodyKind || metadata.responseKind != responseKind) {
        throw RichChatInvalidRequestException("Rich-chat route metadata is incompatible.")
    }
    return metadata
}

internal fun String.toRichChatAuthKind(): RichChatAuthKind = when (this) {
    "bearer" -> RichChatAuthKind.BEARER
    "bearer-or-query" -> RichChatAuthKind.BEARER_OR_QUERY
    else -> throw RichChatInvalidRequestException("Rich-chat route auth is incompatible.")
}

internal fun invalidRichChatResult(operation: String, mutating: Boolean): RichChatTransportException =
    if (mutating) {
        RichChatMutationOutcomeUnknownException(operation)
    } else {
        RichChatInvalidResponseException()
    }
