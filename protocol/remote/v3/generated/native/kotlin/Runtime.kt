// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.builtins.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*

@Serializable(with = RemoteNullSerializer::class)
data object RemoteNull
object RemoteNullSerializer : KSerializer<RemoteNull> { override val descriptor = buildClassSerialDescriptor("RemoteNull"); override fun deserialize(decoder: Decoder): RemoteNull { require((decoder as JsonDecoder).decodeJsonElement() === JsonNull) { "Expected null" }; return RemoteNull }; override fun serialize(encoder: Encoder, value: RemoteNull) = (encoder as JsonEncoder).encodeJsonElement(JsonNull) }
@Serializable(with = RemoteFieldSerializer::class)
sealed interface RemoteField<out T> { data object Missing : RemoteField<Nothing>; data object Null : RemoteField<Nothing>; data class Value<T>(val value: T) : RemoteField<T> }
class RemoteFieldSerializer<T>(private val valueSerializer: KSerializer<T>) : KSerializer<RemoteField<T>> { override val descriptor = buildClassSerialDescriptor("RemoteField"); override fun deserialize(decoder: Decoder): RemoteField<T> { val jsonDecoder = decoder as JsonDecoder; val element = jsonDecoder.decodeJsonElement(); return if (element === JsonNull) RemoteField.Null else RemoteField.Value(jsonDecoder.json.decodeFromJsonElement(valueSerializer, element)) }; override fun serialize(encoder: Encoder, value: RemoteField<T>) { val jsonEncoder = encoder as JsonEncoder; when (value) { RemoteField.Missing -> error("RemoteField.Missing must be omitted by the containing model"); RemoteField.Null -> jsonEncoder.encodeJsonElement(JsonNull); is RemoteField.Value -> jsonEncoder.encodeSerializableValue(valueSerializer, value.value) } } }
@Serializable(with = RemoteUnitSerializer::class)
data object RemoteUnit
object RemoteUnitSerializer : KSerializer<RemoteUnit> { override val descriptor = buildClassSerialDescriptor("RemoteUnit"); override fun deserialize(decoder: Decoder): RemoteUnit { val element = (decoder as JsonDecoder).decodeJsonElement(); require(element is JsonObject && element.isEmpty()) { "Unit envelope must be exactly {}" }; return RemoteUnit }; override fun serialize(encoder: Encoder, value: RemoteUnit) = (encoder as JsonEncoder).encodeJsonElement(JsonObject(emptyMap())) }
enum class RemoteUnknownFieldPolicy { STRIP, REJECT, PASSTHROUGH }
data class RemoteFieldDescriptor(val wireName: String, val typeName: String, val required: Boolean, val nullable: Boolean, val minimum: Double? = null, val maximum: Double? = null, val minLength: Int? = null, val maxLength: Int? = null, val minItems: Int? = null, val maxItems: Int? = null, val pattern: String? = null, val format: String? = null, val semanticValidatorIds: List<String> = emptyList())
data class RemoteModelDescriptor(val unknownFieldPolicy: RemoteUnknownFieldPolicy, val fields: List<RemoteFieldDescriptor>, val semanticValidatorIds: List<String>)
enum class RemoteValidationBoundary { ROOT_CODEC_ONLY }
enum class RemoteGeneratedSerializerSemantics { NON_VALIDATING_REPRESENTATION_ONLY }
data class RemoteUnionMatch<T>(val option: Int, val value: T)
object RemoteUnionCodec {
    fun matchesProperty(element: JsonElement, property: String, literals: List<JsonElement>): Boolean = element is JsonObject && element[property] in literals
    fun matchesString(element: JsonElement, literals: List<JsonElement> = emptyList(), pattern: String? = null, minLength: Int? = null, maxLength: Int? = null): Boolean { if (element !is JsonPrimitive || !element.isString || (literals.isNotEmpty() && element !in literals)) return false; val value = element.content; val length = value.codePointCount(0, value.length); return (pattern == null || Regex(pattern).containsMatchIn(value)) && (minLength == null || length >= minLength) && (maxLength == null || length <= maxLength) }
    fun matchesNumber(element: JsonElement, integer: Boolean, literals: List<JsonElement> = emptyList(), minimum: Double? = null, maximum: Double? = null, exclusiveMinimum: Double? = null, exclusiveMaximum: Double? = null): Boolean { if (element !is JsonPrimitive || element.isString || element.booleanOrNull != null) return false; val value = element.doubleOrNull ?: return false; val literalMatches = literals.isEmpty() || literals.any { it is JsonPrimitive && !it.isString && it.booleanOrNull == null && it.doubleOrNull == value }; return value.isFinite() && (!integer || value % 1.0 == 0.0) && literalMatches && (minimum == null || value >= minimum) && (maximum == null || value <= maximum) && (exclusiveMinimum == null || value > exclusiveMinimum) && (exclusiveMaximum == null || value < exclusiveMaximum) }
    fun matchesBoolean(element: JsonElement, literals: List<JsonElement> = emptyList()): Boolean = element is JsonPrimitive && !element.isString && element.booleanOrNull != null && (literals.isEmpty() || element in literals)
    inline fun <T> tryOption(matches: MutableList<RemoteUnionMatch<T>>, option: Int, enabled: Boolean, decode: () -> T) { if (!enabled) return; try { matches += RemoteUnionMatch(option, decode()) } catch (_: Exception) {} }
    fun <T> single(name: String, matches: List<RemoteUnionMatch<T>>): T = when (matches.size) { 0 -> throw SerializationException("No union option matched $name"); 1 -> matches.single().value; else -> throw SerializationException("Ambiguous union $name matched options ${matches.joinToString { it.option.toString() }}") }
    fun <T> first(name: String, matches: List<RemoteUnionMatch<T>>): T = matches.firstOrNull()?.value ?: throw SerializationException("No union option matched $name")
}
class RemoteSchema(val type: String? = null, val literals: List<JsonElement> = emptyList(), val defaultValue: JsonElement? = null, val minimum: Double? = null, val maximum: Double? = null, val exclusiveMinimum: Double? = null, val exclusiveMaximum: Double? = null, val minLength: Int? = null, val maxLength: Int? = null, val pattern: String? = null, val format: String? = null, val minItems: Int? = null, val maxItems: Int? = null, val required: Set<String> = emptySet(), val properties: Map<String, RemoteSchema> = emptyMap(), val items: RemoteSchema? = null, val additionalAllowed: Boolean? = null, val additionalSchema: RemoteSchema? = null, val propertyNames: RemoteSchema? = null, val unionKind: String? = null, val options: List<RemoteSchema> = emptyList(), val unknownPolicy: RemoteUnknownFieldPolicy = RemoteUnknownFieldPolicy.STRIP, val semanticIds: List<String> = emptyList(), val transformIds: List<String> = emptyList())
class RemoteValidationException(message: String) : SerializationException(message)
object RemoteECMAScriptTrim {
    fun isWhitespace(char: Char): Boolean = char.code in 0x0009..0x000D || char == ' ' || char == ' ' || char == ' ' || char.code in 0x2000..0x200A || char == ' ' || char == ' ' || char == ' ' || char == ' ' || char == '　' || char == '﻿'
    fun trim(value: String): String { var start = 0; var end = value.length; while (start < end && isWhitespace(value[start])) start++; while (end > start && isWhitespace(value[end - 1])) end--; return value.substring(start, end) }
}
object RemoteSchemaValidator {
    private fun fail(path: String, message: String): Nothing = throw RemoteValidationException("$path: $message")
    private fun number(value: JsonElement): Double? = (value as? JsonPrimitive)?.takeUnless { it.isString || it.booleanOrNull != null }?.doubleOrNull
    private fun equal(left: JsonElement, right: JsonElement): Boolean { val a = number(left); val b = number(right); return if (a != null && b != null) a == b else left == right }
    internal fun validUrl(value: String, schemes: Set<String>? = null): Boolean { val match = Regex("^[A-Za-z][A-Za-z0-9+.-]*:").find(value) ?: return false; val scheme = match.value.dropLast(1).lowercase(); if (schemes != null && scheme !in schemes) return false; if (scheme !in setOf("http", "https")) return true; var rest = value.substring(match.range.last + 1); if (!rest.startsWith("//")) return false; rest = rest.drop(2).dropWhile { it == '/' }; val authority = rest.takeWhile { it !in "/?#" }; if (authority.isEmpty()) return false; val host = authority.substringAfterLast('@'); return host.isNotEmpty() && host.none { it.code <= 0x20 || it.code == 0x7f } }
    private fun validFormat(value: String, format: String): Boolean = when (format) { "uuid" -> Regex("^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$").matches(value); "uri" -> validUrl(value); "date-time" -> Regex("""^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z))$""").matches(value); else -> false }
    fun validate(input: JsonElement, schema: RemoteSchema, preservePassthrough: Boolean = true, acceptDefaultOutputs: Boolean = false, path: String = "$"): JsonElement {
        var value = RemotePortableTransform.applyPreValidation(schema.transformIds, input)
        if (schema.unionKind != null) { val matches = mutableListOf<JsonElement>(); for (option in schema.options) { runCatching { validate(value, option, preservePassthrough, acceptDefaultOutputs, path) }.getOrNull()?.let { matches += it }; if (schema.unionKind == "anyOf" && matches.isNotEmpty()) break }; if (matches.isEmpty()) fail(path, "No union option matched"); if (schema.unionKind == "oneOf" && matches.size != 1) fail(path, "Ambiguous union matched ${matches.size} options"); value = matches.first() }
        else when (schema.type) {
            null -> Unit
            "null" -> if (value !== JsonNull) fail(path, "Expected null")
            "boolean" -> if (value !is JsonPrimitive || value.isString || value.booleanOrNull == null) fail(path, "Expected boolean")
            "string" -> { if (value !is JsonPrimitive || !value.isString) fail(path, "Expected string"); val text = value.content; val length = text.codePointCount(0, text.length); if (schema.minLength != null && length < schema.minLength) fail(path, "String shorter than minLength"); if (schema.maxLength != null && length > schema.maxLength) fail(path, "String longer than maxLength"); if (schema.pattern != null && !Regex(schema.pattern).containsMatchIn(text)) fail(path, "String does not match pattern"); if (schema.pattern == null && schema.format != null && !validFormat(text, schema.format)) fail(path, "String does not match ${schema.format}") }
            "integer", "number" -> { val numeric = number(value) ?: fail(path, "Expected finite number"); if (!numeric.isFinite()) fail(path, "Expected finite number"); if (schema.type == "integer" && numeric % 1.0 != 0.0) fail(path, "Expected integer"); if (schema.minimum != null && numeric < schema.minimum) fail(path, "Number below minimum"); if (schema.maximum != null && numeric > schema.maximum) fail(path, "Number above maximum"); if (schema.exclusiveMinimum != null && numeric <= schema.exclusiveMinimum) fail(path, "Number below exclusiveMinimum"); if (schema.exclusiveMaximum != null && numeric >= schema.exclusiveMaximum) fail(path, "Number above exclusiveMaximum"); if (schema.type == "integer" && numeric >= Long.MIN_VALUE.toDouble() && numeric < Long.MAX_VALUE.toDouble()) value = JsonPrimitive(numeric.toLong()) }
            "array" -> { if (value !is JsonArray) fail(path, "Expected array"); if (schema.minItems != null && value.size < schema.minItems) fail(path, "Array shorter than minItems"); if (schema.maxItems != null && value.size > schema.maxItems) fail(path, "Array longer than maxItems"); schema.items?.let { item -> value = JsonArray(value.mapIndexed { index, nested -> validate(nested, item, preservePassthrough, acceptDefaultOutputs, "$path[$index]") }) } }
            "object" -> { if (value !is JsonObject) fail(path, "Expected object"); val output = linkedMapOf<String, JsonElement>(); for ((name, property) in schema.properties) if (name !in value && property.defaultValue != null) output[name] = property.defaultValue; for (name in schema.required) if (name !in value && name !in output) fail(path, "Missing required field $name"); for ((name, nested) in value) { schema.propertyNames?.let { validate(JsonPrimitive(name), it, preservePassthrough, acceptDefaultOutputs, "$path.<propertyName>") }; val property = schema.properties[name]; when { property != null -> output[name] = if (acceptDefaultOutputs && property.defaultValue == nested) nested else validate(nested, property, preservePassthrough, acceptDefaultOutputs, "$path.$name"); schema.additionalSchema != null -> output[name] = validate(nested, schema.additionalSchema, preservePassthrough, acceptDefaultOutputs, "$path.$name"); schema.additionalAllowed == false || schema.unknownPolicy == RemoteUnknownFieldPolicy.REJECT -> fail(path, "Unknown field $name"); schema.unknownPolicy == RemoteUnknownFieldPolicy.PASSTHROUGH && preservePassthrough -> output[name] = nested } }; value = JsonObject(output) }
            else -> fail(path, "Unsupported schema type ${schema.type}")
        }
        if (schema.literals.isNotEmpty() && schema.literals.none { equal(value, it) }) fail(path, "Value is not an allowed literal")
        value = RemoteSemanticValidator.apply(schema.semanticIds, value, path)
        return RemotePortableTransform.applyPostValidation(schema.transformIds, value)
    }
}
object RemotePortableTransform {
    fun applyPreValidation(ids: List<String>, value: JsonElement): JsonElement = if ("string.trim" in ids && value is JsonPrimitive && value.isString) JsonPrimitive(RemoteECMAScriptTrim.trim(value.content)) else value
    private val sensitiveAgentSettings = mapOf("grok" to listOf("sdkApiKey"), "cursor" to listOf("sdkApiKey"))
    fun applyPostValidation(ids: List<String>, value: JsonElement): JsonElement { var output = value; for (id in ids) when (id) { "string.trim" -> Unit; "push.routing.client-connection-id.lowercase" -> if (output is JsonPrimitive && output.isString) output = JsonPrimitive(output.content.lowercase()); "agent-settings.strip-sensitive" -> if (output is JsonObject) { val agents = output.toMutableMap(); for ((kind, keys) in sensitiveAgentSettings) { val values = (agents[kind] as? JsonObject)?.toMutableMap() ?: continue; for (key in keys) values.remove(key); agents[kind] = JsonObject(values) }; output = JsonObject(agents) } }; return output }
}
object RemoteSemanticValidator {
    val supportedIds: Set<String> = setOf(
        "agent-credentials.id-required",
        "agent-plugins.target-required",
        "forge.edit.fields",
        "forge.host.https",
        "forge.watch.scope-identity",
        "git.add-worktree.frozen-source",
        "git.delete-branch.remote-cannot-have-owner",
        "git.remove-worktree.owner-requires-branch",
        "mcp.reserved-name",
        "mcp.valid-url",
        "model-provider.id-safe",
        "model-provider.valid-url",
        "plugin.valid-name",
        "plugin.valid-url",
        "pr-watch.agent-required-when-enabled",
        "push.registration.platform-fields",
        "push.routing.identifier-no-controls",
        "push.web.endpoint-https",
        "schedule.automation",
        "schedule.cron",
        "schedule.run-state",
        "schedule.time-zone",
        "string.trim",
        "terminal.cursor.baseline-chunk-utf16",
        "terminal.cursor.output-data-utf16",
        "terminal.cursor.output-range",
        "terminal.cursor.ready-range-utf16",
        "thread.goal.objective.trim",
        "thread.start.provider-switch",
        "void-envelope.omit-result",
        "void-result.omit-field",
    )
    private fun fail(id: String, path: String): Nothing = throw RemoteValidationException("$path: semantic validator $id failed")
    private fun obj(value: JsonElement?): JsonObject? = value as? JsonObject
    private fun str(value: JsonElement?): String? = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
    private fun validModelProviderUrl(value: String): Boolean {
        val trimmed = RemoteECMAScriptTrim.trim(value)
        if (!RemoteSchemaValidator.validUrl(trimmed, setOf("http", "https"))) return false
        val colonIndex = trimmed.indexOf(':')
        if (colonIndex < 0) return false
        val rest = trimmed.substring(colonIndex + 1).drop(2).dropWhile { it == '/' }
        val authority = rest.takeWhile { it !in "/?#\\" }
        if (authority.isEmpty()) return false
        val at = authority.lastIndexOf('@')
        if (at >= 0) {
            val userInfo = authority.substring(0, at)
            if (userInfo.isNotEmpty() && userInfo != ":") return false
        }
        return true
    }
    private fun validPluginName(value: String): Boolean {
        if (value.isEmpty() || value.length > 64) return false
        fun alphanumeric(char: Char): Boolean = (char in 'a'..'z') || (char in '0'..'9')
        if (!alphanumeric(value.first()) || !alphanumeric(value.last())) return false
        if (value.contains("--") || value.contains("..")) return false
        return value.all { alphanumeric(it) || it == '-' || it == '.' }
    }
    private fun validPluginUrl(value: String): Boolean {
        val trimmed = RemoteECMAScriptTrim.trim(value)
        if (!RemoteSchemaValidator.validUrl(trimmed, setOf("http", "https"))) return false
        val colonIndex = trimmed.indexOf(':')
        val scheme = trimmed.substring(0, colonIndex).lowercase()
        val rest = trimmed.substring(colonIndex + 1).drop(2).dropWhile { it == '/' }
        val authority = rest.takeWhile { it !in "/?#\\" }
        if (authority.isEmpty()) return false
        val hostPort = authority.substringAfterLast('@')
        fun validPort(port: String): Boolean = port.isEmpty() || (port.all { it in '0'..'9' } && (port.toIntOrNull() ?: -1) in 0..65535)
        val bracketed = hostPort.startsWith("[")
        val host = if (bracketed) {
            val close = hostPort.indexOf(']')
            if (close < 0) return false
            val after = hostPort.substring(close + 1)
            if (after.isNotEmpty() && (!after.startsWith(":") || !validPort(after.drop(1)))) return false
            val inner = hostPort.substring(1, close)
            if (inner.isEmpty() || ':' !in inner || inner.any { it !in '0'..'9' && it !in 'a'..'f' && it !in 'A'..'F' && it != ':' && it != '.' }) return false
            inner
        } else {
            if ('[' in hostPort || ']' in hostPort) return false
            val portSep = hostPort.indexOf(':')
            val rawHost = if (portSep >= 0) {
                if (!validPort(hostPort.substring(portSep + 1))) return false
                hostPort.substring(0, portSep)
            } else hostPort
            if (rawHost.isEmpty() || rawHost.any { it.code <= 0x20 || it.code == 0x7f || it in "#/:<>?@[\\]^|" }) return false
            rawHost
        }
        val normalized = host.lowercase()
        val octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])"
        if (!bracketed && Regex("^[0-9.]+$").matches(normalized)) {
            if (!Regex("^$octet(?:\\.$octet){0,3}$").matches(normalized)) return false
        }
        if (scheme == "https") return true
        if (bracketed) return Regex("^(?:::(?:0{0,3}1)|(?:0{1,4}:){1,6}:(?:0{0,3}1)|(?:0{1,4}:){7}(?:0{0,3}1))$").matches(normalized)
        return normalized == "localhost" || normalized.endsWith(".localhost") || Regex("^127(?:\\.$octet){1,3}$").matches(normalized)
    }
    private fun bool(value: JsonElement?): Boolean? = (value as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull
    private fun long(value: JsonElement?): Long? = (value as? JsonPrimitive)?.takeUnless { it.isString || it.booleanOrNull != null }?.doubleOrNull?.takeIf { it % 1.0 == 0.0 }?.toLong()
    private fun validUrl(value: String, schemes: Set<String>): Boolean = RemoteSchemaValidator.validUrl(RemoteECMAScriptTrim.trim(value), schemes)

    private val scheduleTimeZones = setOf("africa/abidjan", "africa/accra", "africa/addis_ababa", "africa/algiers", "africa/asmara", "africa/asmera", "africa/bamako", "africa/bangui", "africa/banjul", "africa/bissau", "africa/blantyre", "africa/brazzaville", "africa/bujumbura", "africa/cairo", "africa/casablanca", "africa/ceuta", "africa/conakry", "africa/dakar", "africa/dar_es_salaam", "africa/djibouti", "africa/douala", "africa/el_aaiun", "africa/freetown", "africa/gaborone", "africa/harare", "africa/johannesburg", "africa/juba", "africa/kampala", "africa/khartoum", "africa/kigali", "africa/kinshasa", "africa/lagos", "africa/libreville", "africa/lome", "africa/luanda", "africa/lubumbashi", "africa/lusaka", "africa/malabo", "africa/maputo", "africa/maseru", "africa/mbabane", "africa/mogadishu", "africa/monrovia", "africa/nairobi", "africa/ndjamena", "africa/niamey", "africa/nouakchott", "africa/ouagadougou", "africa/porto-novo", "africa/sao_tome", "africa/timbuktu", "africa/tripoli", "africa/tunis", "africa/windhoek", "america/adak", "america/anchorage", "america/anguilla", "america/antigua", "america/araguaina", "america/argentina/buenos_aires", "america/argentina/catamarca", "america/argentina/comodrivadavia", "america/argentina/cordoba", "america/argentina/jujuy", "america/argentina/la_rioja", "america/argentina/mendoza", "america/argentina/rio_gallegos", "america/argentina/salta", "america/argentina/san_juan", "america/argentina/san_luis", "america/argentina/tucuman", "america/argentina/ushuaia", "america/aruba", "america/asuncion", "america/atikokan", "america/atka", "america/bahia", "america/bahia_banderas", "america/barbados", "america/belem", "america/belize", "america/blanc-sablon", "america/boa_vista", "america/bogota", "america/boise", "america/buenos_aires", "america/cambridge_bay", "america/campo_grande", "america/cancun", "america/caracas", "america/catamarca", "america/cayenne", "america/cayman", "america/chicago", "america/chihuahua", "america/ciudad_juarez", "america/coral_harbour", "america/cordoba", "america/costa_rica", "america/coyhaique", "america/creston", "america/cuiaba", "america/curacao", "america/danmarkshavn", "america/dawson", "america/dawson_creek", "america/denver", "america/detroit", "america/dominica", "america/edmonton", "america/eirunepe", "america/el_salvador", "america/ensenada", "america/fort_nelson", "america/fort_wayne", "america/fortaleza", "america/glace_bay", "america/godthab", "america/goose_bay", "america/grand_turk", "america/grenada", "america/guadeloupe", "america/guatemala", "america/guayaquil", "america/guyana", "america/halifax", "america/havana", "america/hermosillo", "america/indiana/indianapolis", "america/indiana/knox", "america/indiana/marengo", "america/indiana/petersburg", "america/indiana/tell_city", "america/indiana/vevay", "america/indiana/vincennes", "america/indiana/winamac", "america/indianapolis", "america/inuvik", "america/iqaluit", "america/jamaica", "america/jujuy", "america/juneau", "america/kentucky/louisville", "america/kentucky/monticello", "america/knox_in", "america/kralendijk", "america/la_paz", "america/lima", "america/los_angeles", "america/louisville", "america/lower_princes", "america/maceio", "america/managua", "america/manaus", "america/marigot", "america/martinique", "america/matamoros", "america/mazatlan", "america/mendoza", "america/menominee", "america/merida", "america/metlakatla", "america/mexico_city", "america/miquelon", "america/moncton", "america/monterrey", "america/montevideo", "america/montreal", "america/montserrat", "america/nassau", "america/new_york", "america/nipigon", "america/nome", "america/noronha", "america/north_dakota/beulah", "america/north_dakota/center", "america/north_dakota/new_salem", "america/nuuk", "america/ojinaga", "america/panama", "america/pangnirtung", "america/paramaribo", "america/phoenix", "america/port-au-prince", "america/port_of_spain", "america/porto_acre", "america/porto_velho", "america/puerto_rico", "america/punta_arenas", "america/rainy_river", "america/rankin_inlet", "america/recife", "america/regina", "america/resolute", "america/rio_branco", "america/rosario", "america/santa_isabel", "america/santarem", "america/santiago", "america/santo_domingo", "america/sao_paulo", "america/scoresbysund", "america/shiprock", "america/sitka", "america/st_barthelemy", "america/st_johns", "america/st_kitts", "america/st_lucia", "america/st_thomas", "america/st_vincent", "america/swift_current", "america/tegucigalpa", "america/thule", "america/thunder_bay", "america/tijuana", "america/toronto", "america/tortola", "america/vancouver", "america/virgin", "america/whitehorse", "america/winnipeg", "america/yakutat", "america/yellowknife", "antarctica/casey", "antarctica/davis", "antarctica/dumontdurville", "antarctica/macquarie", "antarctica/mawson", "antarctica/mcmurdo", "antarctica/palmer", "antarctica/rothera", "antarctica/south_pole", "antarctica/syowa", "antarctica/troll", "antarctica/vostok", "arctic/longyearbyen", "asia/aden", "asia/almaty", "asia/amman", "asia/anadyr", "asia/aqtau", "asia/aqtobe", "asia/ashgabat", "asia/ashkhabad", "asia/atyrau", "asia/baghdad", "asia/bahrain", "asia/baku", "asia/bangkok", "asia/barnaul", "asia/beirut", "asia/bishkek", "asia/brunei", "asia/calcutta", "asia/chita", "asia/choibalsan", "asia/chongqing", "asia/chungking", "asia/colombo", "asia/dacca", "asia/damascus", "asia/dhaka", "asia/dili", "asia/dubai", "asia/dushanbe", "asia/famagusta", "asia/gaza", "asia/harbin", "asia/hebron", "asia/ho_chi_minh", "asia/hong_kong", "asia/hovd", "asia/irkutsk", "asia/istanbul", "asia/jakarta", "asia/jayapura", "asia/jerusalem", "asia/kabul", "asia/kamchatka", "asia/karachi", "asia/kashgar", "asia/kathmandu", "asia/katmandu", "asia/khandyga", "asia/kolkata", "asia/krasnoyarsk", "asia/kuala_lumpur", "asia/kuching", "asia/kuwait", "asia/macao", "asia/macau", "asia/magadan", "asia/makassar", "asia/manila", "asia/muscat", "asia/nicosia", "asia/novokuznetsk", "asia/novosibirsk", "asia/omsk", "asia/oral", "asia/phnom_penh", "asia/pontianak", "asia/pyongyang", "asia/qatar", "asia/qostanay", "asia/qyzylorda", "asia/rangoon", "asia/riyadh", "asia/saigon", "asia/sakhalin", "asia/samarkand", "asia/seoul", "asia/shanghai", "asia/singapore", "asia/srednekolymsk", "asia/taipei", "asia/tashkent", "asia/tbilisi", "asia/tehran", "asia/tel_aviv", "asia/thimbu", "asia/thimphu", "asia/tokyo", "asia/tomsk", "asia/ujung_pandang", "asia/ulaanbaatar", "asia/ulan_bator", "asia/urumqi", "asia/ust-nera", "asia/vientiane", "asia/vladivostok", "asia/yakutsk", "asia/yangon", "asia/yekaterinburg", "asia/yerevan", "atlantic/azores", "atlantic/bermuda", "atlantic/canary", "atlantic/cape_verde", "atlantic/faeroe", "atlantic/faroe", "atlantic/jan_mayen", "atlantic/madeira", "atlantic/reykjavik", "atlantic/south_georgia", "atlantic/st_helena", "atlantic/stanley", "australia/act", "australia/adelaide", "australia/brisbane", "australia/broken_hill", "australia/canberra", "australia/currie", "australia/darwin", "australia/eucla", "australia/hobart", "australia/lhi", "australia/lindeman", "australia/lord_howe", "australia/melbourne", "australia/nsw", "australia/north", "australia/perth", "australia/queensland", "australia/south", "australia/sydney", "australia/tasmania", "australia/victoria", "australia/west", "australia/yancowinna", "brazil/acre", "brazil/denoronha", "brazil/east", "brazil/west", "cet", "cst6cdt", "canada/atlantic", "canada/central", "canada/eastern", "canada/mountain", "canada/newfoundland", "canada/pacific", "canada/saskatchewan", "canada/yukon", "chile/continental", "chile/easterisland", "cuba", "eet", "est", "est5edt", "egypt", "eire", "etc/gmt", "etc/gmt+0", "etc/gmt+1", "etc/gmt+10", "etc/gmt+11", "etc/gmt+12", "etc/gmt+2", "etc/gmt+3", "etc/gmt+4", "etc/gmt+5", "etc/gmt+6", "etc/gmt+7", "etc/gmt+8", "etc/gmt+9", "etc/gmt-0", "etc/gmt-1", "etc/gmt-10", "etc/gmt-11", "etc/gmt-12", "etc/gmt-13", "etc/gmt-14", "etc/gmt-2", "etc/gmt-3", "etc/gmt-4", "etc/gmt-5", "etc/gmt-6", "etc/gmt-7", "etc/gmt-8", "etc/gmt-9", "etc/gmt0", "etc/greenwich", "etc/uct", "etc/utc", "etc/universal", "etc/zulu", "europe/amsterdam", "europe/andorra", "europe/astrakhan", "europe/athens", "europe/belfast", "europe/belgrade", "europe/berlin", "europe/bratislava", "europe/brussels", "europe/bucharest", "europe/budapest", "europe/busingen", "europe/chisinau", "europe/copenhagen", "europe/dublin", "europe/gibraltar", "europe/guernsey", "europe/helsinki", "europe/isle_of_man", "europe/istanbul", "europe/jersey", "europe/kaliningrad", "europe/kiev", "europe/kirov", "europe/kyiv", "europe/lisbon", "europe/ljubljana", "europe/london", "europe/luxembourg", "europe/madrid", "europe/malta", "europe/mariehamn", "europe/minsk", "europe/monaco", "europe/moscow", "europe/nicosia", "europe/oslo", "europe/paris", "europe/podgorica", "europe/prague", "europe/riga", "europe/rome", "europe/samara", "europe/san_marino", "europe/sarajevo", "europe/saratov", "europe/simferopol", "europe/skopje", "europe/sofia", "europe/stockholm", "europe/tallinn", "europe/tirane", "europe/tiraspol", "europe/ulyanovsk", "europe/uzhgorod", "europe/vaduz", "europe/vatican", "europe/vienna", "europe/vilnius", "europe/volgograd", "europe/warsaw", "europe/zagreb", "europe/zaporozhye", "europe/zurich", "gb", "gb-eire", "gmt", "gmt+0", "gmt-0", "gmt0", "greenwich", "hst", "hongkong", "iceland", "indian/antananarivo", "indian/chagos", "indian/christmas", "indian/cocos", "indian/comoro", "indian/kerguelen", "indian/mahe", "indian/maldives", "indian/mauritius", "indian/mayotte", "indian/reunion", "iran", "israel", "jamaica", "japan", "kwajalein", "libya", "met", "mst", "mst7mdt", "mexico/bajanorte", "mexico/bajasur", "mexico/general", "nz", "nz-chat", "navajo", "prc", "pst8pdt", "pacific/apia", "pacific/auckland", "pacific/bougainville", "pacific/chatham", "pacific/chuuk", "pacific/easter", "pacific/efate", "pacific/enderbury", "pacific/fakaofo", "pacific/fiji", "pacific/funafuti", "pacific/galapagos", "pacific/gambier", "pacific/guadalcanal", "pacific/guam", "pacific/honolulu", "pacific/johnston", "pacific/kanton", "pacific/kiritimati", "pacific/kosrae", "pacific/kwajalein", "pacific/majuro", "pacific/marquesas", "pacific/midway", "pacific/nauru", "pacific/niue", "pacific/norfolk", "pacific/noumea", "pacific/pago_pago", "pacific/palau", "pacific/pitcairn", "pacific/pohnpei", "pacific/ponape", "pacific/port_moresby", "pacific/rarotonga", "pacific/saipan", "pacific/samoa", "pacific/tahiti", "pacific/tarawa", "pacific/tongatapu", "pacific/truk", "pacific/wake", "pacific/wallis", "pacific/yap", "poland", "portugal", "roc", "rok", "singapore", "turkey", "uct", "us/alaska", "us/aleutian", "us/arizona", "us/central", "us/east-indiana", "us/eastern", "us/hawaii", "us/indiana-starke", "us/michigan", "us/mountain", "us/pacific", "us/samoa", "utc", "universal", "w-su", "wet", "zulu")
    private val scheduleTimeZoneOffset = Regex("^[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?$")
    private fun validScheduleTimeZone(zone: String): Boolean = zone.lowercase(java.util.Locale.ROOT) in scheduleTimeZones || scheduleTimeZoneOffset.matches(zone)

    private fun validScheduleCron(expression: String): Boolean {
        val spaces = setOf(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        val normalized = expression.map { if (it.code in spaces) ' ' else it }.joinToString("")
        val fields = normalized.split(' ').filter(String::isNotEmpty)
        val bounds = listOf(0 to 59, 0 to 23, 1 to 31, 1 to 12, 0 to 7)
        if (fields.size != bounds.size) return false
        return fields.zip(bounds).all { (field, bound) ->
            field.split(',').all { part ->
                val segments = part.split('/')
                if (segments.size !in 1..2 || segments[0].isEmpty()) return@all false
                if (segments.size == 2) { val step = segments[1].takeIf { it.all { c -> c in '0'..'9' } }?.toIntOrNull(); if (step == null || step < 1 || step > bound.second - bound.first + 1) return@all false }
                if (segments[0] == "*") return@all true
                val range = segments[0].split('-')
                if (range.size !in 1..2 || range.any { it.isEmpty() || it.any { c -> c !in '0'..'9' } }) return@all false
                val start = range[0].toIntOrNull() ?: return@all false
                val end = range.last().toIntOrNull() ?: return@all false
                start >= bound.first && start <= bound.second && end >= start && end <= bound.second
            }
        }
    }

    fun apply(ids: List<String>, value: JsonElement, path: String): JsonElement { for (id in ids) { val item = obj(value); val has: (String) -> Boolean = { item?.containsKey(it) == true }; when (id) {

        "schedule.automation" -> {
            val mode = obj(item?.get("mode")); val completion = obj(item?.get("completionPolicy")); val retry = obj(item?.get("retryPolicy"))
            if (str(mode?.get("kind")) != "heartbeat" && str(completion?.get("kind")) != "none") fail(id, path)
            if (str(retry?.get("kind")) == "exponential" && (long(retry?.get("maxDelaySeconds")) ?: 0) < (long(retry?.get("initialDelaySeconds")) ?: 0)) fail(id, path)
        }
        "schedule.run-state" -> if (!has("unread") && !has("archived")) fail(id, path)
        "schedule.time-zone" -> if (str(value)?.let(::validScheduleTimeZone) != true) fail(id, path)
        "schedule.cron" -> if (str(value)?.let(::validScheduleCron) != true) fail(id, path)

        "string.trim" -> Unit
        "agent-credentials.id-required" -> if (str(item?.get("action")) == "remove" && str(item?.get("credentialId"))?.let(RemoteECMAScriptTrim::trim).isNullOrEmpty()) fail(id, path)
        "agent-plugins.target-required" -> if (str(item?.get("action")) in setOf("install", "update", "remove") && str(item?.get("target"))?.let(RemoteECMAScriptTrim::trim).isNullOrEmpty()) fail(id, path)
        "forge.host.https" -> { val text = str(value); if (text == null || !validUrl(text, setOf("https")) || !text.startsWith("https://", ignoreCase = true) || text.any { it.code <= 32 || it.code in setOf(127, 92, 63, 35) } || '@' in text.drop(8).substringBefore('/')) fail(id, path) }
        "forge.watch.scope-identity" -> { val account = obj(item?.get("account")); if (account == null || str(item?.get("forge")) != str(account["forge"]) || str(item?.get("host")) != str(account["host"])) fail(id, path) }
        "forge.edit.fields" -> if (!has("title") && !has("body") && !has("baseBranch")) fail(id, path)
        "git.add-worktree.frozen-source" -> { val owner = str(item?.get("ownerToken")); val source = str(item?.get("sourceBranch")); if (owner != null && source == null) fail(id, path); if (source != null && (bool(item?.get("createBranch")) != true || str(item?.get("branch"))?.let(RemoteECMAScriptTrim::trim).isNullOrEmpty() || !Regex("^(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$").matches(str(item?.get("startPoint")) ?: ""))) fail(id, path) }
        "git.delete-branch.remote-cannot-have-owner" -> if (str(item?.get("remote")) != null && str(item?.get("expectedOwnerToken")) != null) fail(id, path)
        "git.remove-worktree.owner-requires-branch" -> if (str(item?.get("expectedOwnerToken")) != null && str(item?.get("expectedBranch")) == null) fail(id, path)
        "mcp.reserved-name" -> if (str(item?.get("name"))?.let(RemoteECMAScriptTrim::trim)?.lowercase() in setOf("browser", "crossagents", "chrome", "computer_use", "poracode")) fail(id, path)
        "mcp.valid-url" -> if ((str(value) ?: str(item?.get("url")))?.let { validUrl(it, setOf("http", "https")) } != true) fail(id, path)
        "model-provider.id-safe" -> if (str(value).let { it == null || it in setOf("__proto__", "constructor", "prototype") }) fail(id, path)
        "model-provider.valid-url" -> if (str(value)?.let { validModelProviderUrl(it) } != true) fail(id, path)
        "plugin.valid-name" -> if (str(value)?.let { validPluginName(it) } != true) fail(id, path)
        "plugin.valid-url" -> if (str(value)?.let { validPluginUrl(it) } != true) fail(id, path)
        "pr-watch.agent-required-when-enabled" -> if (bool(item?.get("watchEnabled")) == true && (str(item?.get("agentKind")) == null || obj(item?.get("config")) == null)) fail(id, path)
        "push.registration.platform-fields" -> { val platform = str(item?.get("platform")) ?: fail(id, path); if (platform == "android" && (has("pushToStartToken") || has("activityTokens"))) fail(id, path); if (platform != "web" && (has("webPushSubscription") || has("webAppBasePath"))) fail(id, path); if (platform == "web" && (has("routing") || !has("webPushSubscription") || !has("webAppBasePath") || has("deviceToken") || has("pushToStartToken") || has("activityTokens"))) fail(id, path) }
        "push.routing.identifier-no-controls" -> if (str(value)?.any { it.code < 0x20 || it.code == 0x7f } != false) fail(id, path)
        "push.web.endpoint-https" -> if (str(value)?.let { it.startsWith("https://") && RemoteSchemaValidator.validUrl(it, setOf("https")) } != true) fail(id, path)
        "terminal.cursor.output-data-utf16" -> item?.get("cursorSync")?.let { syncValue -> val sync = obj(syncValue) ?: fail(id, path); val from = long(sync["fromCursor"]); val to = long(sync["toCursor"]); val data = str(item["data"]); if (from == null || to == null || data == null || from > to || to - from != data.length.toLong()) fail(id, path) }
        "terminal.cursor.output-range" -> { val from = long(item?.get("fromCursor")); val to = long(item?.get("toCursor")); if (from == null || to == null || from > to) fail(id, path) }
        "terminal.cursor.ready-range-utf16" -> { val from = long(item?.get("fromCursor")); val to = long(item?.get("toCursor")); val data = str(item?.get("data")); if (from == null || to == null || data == null || from > to || to - from != data.length.toLong()) fail(id, path) }
        "terminal.cursor.baseline-chunk-utf16" -> { val index = long(item?.get("chunkIndex")); val count = long(item?.get("chunkCount")); val from = long(item?.get("fromCursor")); val to = long(item?.get("toCursor")); val data = str(item?.get("data")); if (index == null || count == null || from == null || to == null || data == null || index >= count || from > to || to - from != data.length.toLong()) fail(id, path) }
        "thread.goal.objective.trim" -> if (str(item?.get("action")) == "edit" && str(item?.get("objective"))?.let(RemoteECMAScriptTrim::trim).isNullOrEmpty()) fail(id, path)
        "thread.start.provider-switch" -> if (has("providerSwitch") && (has("sessionRef") || str(item?.get("presentationMode")) != "gui")) fail(id, path)
        "void-envelope.omit-result", "void-result.omit-field" -> if (has("result")) fail(id, path)
        else -> fail(id, path)
    } }; return value }
    fun validateUtf16Range(from: Long, to: Long, data: String): Boolean = from <= to && to - from == data.length.toLong()
    fun validateOrderedRange(from: Long, to: Long): Boolean = from <= to
}
/** Validated typed value plus an immutable canonical wire snapshot. Generated serializers are non-validating representations; decode only through RemoteRootCodec. */
data class RemoteRootValue<T>(val value: T, val validatedSnapshot: JsonElement)
class RemoteRootCodec<T>(val id: String, private val serializer: KSerializer<T>, val schema: RemoteSchema) {
    fun decode(raw: String, json: Json = RemoteNativeJson): RemoteRootValue<T> { val validated = RemoteSchemaValidator.validate(json.parseToJsonElement(raw), schema); val typedRaw = RemoteSchemaValidator.validate(validated, schema, preservePassthrough = false, acceptDefaultOutputs = true); return RemoteRootValue(json.decodeFromJsonElement(serializer, typedRaw), validated) }
    fun encode(value: T, json: Json = RemoteNativeJson): String = RemoteSchemaValidator.validate(json.encodeToJsonElement(serializer, value), schema).toString()
    /** Encodes only the decode-time snapshot, preserving passthrough fields. Typed changes must call encode(value). */
    fun encodeSnapshot(result: RemoteRootValue<T>): String = RemoteSchemaValidator.validate(result.validatedSnapshot, schema, acceptDefaultOutputs = true).toString()
}
val RemoteNativeJson = Json { explicitNulls = true; ignoreUnknownKeys = false; encodeDefaults = false }
object RemoteRootCodecs
class RemoteQueryCodecException(message: String) : IllegalArgumentException(message)
object RemoteQueryCodec { const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L; private val integerText = Regex("^-?(0|[1-9][0-9]*)$"); private val decimalText = Regex("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"); fun encodeInt(value: Long): String { if (value < -MAX_SAFE_INTEGER || value > MAX_SAFE_INTEGER) throw RemoteQueryCodecException("int overflow"); return value.toString() }; fun decodeInt(raw: String): Long { val value = raw.takeIf(integerText::matches)?.toLongOrNull() ?: throw RemoteQueryCodecException("not int"); if (value < -MAX_SAFE_INTEGER || value > MAX_SAFE_INTEGER) throw RemoteQueryCodecException("int overflow"); return value }; fun encodeFlag(value: Boolean): String = if (value) "1" else "0"; fun decodeFlag(raw: String): Boolean = when (raw) { "0" -> false; "1" -> true; else -> throw RemoteQueryCodecException("not 0-or-1") }; fun encodeDecimal(value: Double): String { if (!value.isFinite() || value.toRawBits() == (-0.0).toRawBits()) throw RemoteQueryCodecException("not finite decimal"); return value.toString().also { if (!decimalText.matches(it)) throw RemoteQueryCodecException("exponential decimal") } } }
