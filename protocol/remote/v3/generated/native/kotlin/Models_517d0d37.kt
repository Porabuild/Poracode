// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
@Serializable
data class WebSocketServerMessageU2DOptionU2D9_8f58c1d1ac(
    @SerialName("data") val data: String,
    @SerialName("metadata") val metadata: WebSocketServerMessageU2DOptionU2D9U2DMetadata_7d9e4e8a68,
    @SerialName("tabId") val tabId: String,
    @SerialName("type") val type: WebSocketServerMessageU2DOptionU2D9U2DType_c2894654f1,
) {
    companion object {
        val descriptor = RemoteModelDescriptor(RemoteUnknownFieldPolicy.STRIP, listOf(
            RemoteFieldDescriptor("data", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("metadata", "WebSocketServerMessageU2DOptionU2D9U2DMetadata_7d9e4e8a68", true, false, null, null, null, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("tabId", "String", true, false, null, null, 1, null, null, null, null, null, listOf()),
            RemoteFieldDescriptor("type", "WebSocketServerMessageU2DOptionU2D9U2DType_c2894654f1", true, false, null, null, null, null, null, null, null, null, listOf()),
        ), listOf())
    }
}

@Serializable(with = WebSocketServerMessage_f714f08d91.Serializer::class)
sealed interface WebSocketServerMessage_f714f08d91 {
    data class Option1(val value: WebSocketServerMessageU2DOptionU2D1_08fe992bc2) : WebSocketServerMessage_f714f08d91
    data class Option2(val value: WebSocketServerMessageU2DOptionU2D2_7500e2ccc0) : WebSocketServerMessage_f714f08d91
    data class Option3(val value: WebSocketServerMessageU2DOptionU2D3_48916cddaa) : WebSocketServerMessage_f714f08d91
    data class Option4(val value: WebSocketServerMessageU2DOptionU2D4_dade9637ae) : WebSocketServerMessage_f714f08d91
    data class Option5(val value: WebSocketServerMessageU2DOptionU2D5_3897f50212) : WebSocketServerMessage_f714f08d91
    data class Option6(val value: WebSocketServerMessageU2DOptionU2D6_a633f9a256) : WebSocketServerMessage_f714f08d91
    data class Option7(val value: WebSocketServerMessageU2DOptionU2D7_17b50a5a25) : WebSocketServerMessage_f714f08d91
    data class Option8(val value: WebSocketServerMessageU2DOptionU2D8_bd23acb1d6) : WebSocketServerMessage_f714f08d91
    data class Option9(val value: WebSocketServerMessageU2DOptionU2D9_8f58c1d1ac) : WebSocketServerMessage_f714f08d91
    data class Option10(val value: WebSocketServerMessageU2DOptionU2D10_0ad133ee58) : WebSocketServerMessage_f714f08d91
    data class Option11(val value: WebSocketServerMessageU2DOptionU2D11_603f34fb30) : WebSocketServerMessage_f714f08d91
    data class Option12(val value: WebSocketServerMessageU2DOptionU2D12_ae488cfbae) : WebSocketServerMessage_f714f08d91
    data class Option13(val value: WebSocketServerMessageU2DOptionU2D13_be70182f42) : WebSocketServerMessage_f714f08d91
    data class Option14(val value: WebSocketServerMessageU2DOptionU2D14_f1c1581e17) : WebSocketServerMessage_f714f08d91
    object Serializer : KSerializer<WebSocketServerMessage_f714f08d91> {
        override val descriptor: SerialDescriptor = buildClassSerialDescriptor("WebSocketServerMessage_f714f08d91")
        override fun deserialize(decoder: Decoder): WebSocketServerMessage_f714f08d91 {
            val jsonDecoder = decoder as? JsonDecoder ?: throw SerializationException("WebSocketServerMessage_f714f08d91 supports JSON only")
            val element = jsonDecoder.decodeJsonElement()
            val matches = mutableListOf<RemoteUnionMatch<WebSocketServerMessage_f714f08d91>>()
            RemoteUnionCodec.tryOption(matches, 1, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("cross-host-read-request")))) { Option1(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D1_08fe992bc2>(element)) }
            RemoteUnionCodec.tryOption(matches, 2, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("cross-host-read-cancel")))) { Option2(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D2_7500e2ccc0>(element)) }
            RemoteUnionCodec.tryOption(matches, 3, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("agent-vision-frame")))) { Option3(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D3_48916cddaa>(element)) }
            RemoteUnionCodec.tryOption(matches, 4, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("ready")))) { Option4(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D4_dade9637ae>(element)) }
            RemoteUnionCodec.tryOption(matches, 5, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("event")))) { Option5(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D5_3897f50212>(element)) }
            RemoteUnionCodec.tryOption(matches, 6, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("resync-required")))) { Option6(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D6_a633f9a256>(element)) }
            RemoteUnionCodec.tryOption(matches, 7, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("pong")))) { Option7(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D7_17b50a5a25>(element)) }
            RemoteUnionCodec.tryOption(matches, 8, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("browser-state")))) { Option8(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D8_bd23acb1d6>(element)) }
            RemoteUnionCodec.tryOption(matches, 9, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("browser-frame")))) { Option9(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D9_8f58c1d1ac>(element)) }
            RemoteUnionCodec.tryOption(matches, 10, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("browser-mirror-status")))) { Option10(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D10_0ad133ee58>(element)) }
            RemoteUnionCodec.tryOption(matches, 11, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("terminal-output")))) { Option11(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D11_603f34fb30>(element)) }
            RemoteUnionCodec.tryOption(matches, 12, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("terminal-watch-result")))) { Option12(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D12_ae488cfbae>(element)) }
            RemoteUnionCodec.tryOption(matches, 13, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("terminal-watch-baseline-chunk")))) { Option13(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D13_be70182f42>(element)) }
            RemoteUnionCodec.tryOption(matches, 14, RemoteUnionCodec.matchesProperty(element, "type", listOf(JsonPrimitive("desktop-event")))) { Option14(jsonDecoder.json.decodeFromJsonElement<WebSocketServerMessageU2DOptionU2D14_f1c1581e17>(element)) }
            return RemoteUnionCodec.single("WebSocketServerMessage_f714f08d91", matches)
        }
        override fun serialize(encoder: Encoder, value: WebSocketServerMessage_f714f08d91) {
            val jsonEncoder = encoder as? JsonEncoder ?: throw SerializationException("WebSocketServerMessage_f714f08d91 supports JSON only")
            val element = when (value) {
                is Option1 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D1_08fe992bc2>(value.value)
                is Option2 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D2_7500e2ccc0>(value.value)
                is Option3 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D3_48916cddaa>(value.value)
                is Option4 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D4_dade9637ae>(value.value)
                is Option5 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D5_3897f50212>(value.value)
                is Option6 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D6_a633f9a256>(value.value)
                is Option7 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D7_17b50a5a25>(value.value)
                is Option8 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D8_bd23acb1d6>(value.value)
                is Option9 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D9_8f58c1d1ac>(value.value)
                is Option10 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D10_0ad133ee58>(value.value)
                is Option11 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D11_603f34fb30>(value.value)
                is Option12 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D12_ae488cfbae>(value.value)
                is Option13 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D13_be70182f42>(value.value)
                is Option14 -> jsonEncoder.json.encodeToJsonElement<WebSocketServerMessageU2DOptionU2D14_f1c1581e17>(value.value)
            }
            jsonEncoder.encodeJsonElement(element)
        }
    }
}
