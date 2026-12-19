package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichRequestType
import com.poracode.app.transport.richchat.RequestResolution
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

internal data class PermissionDetailField(
    val label: String,
    val value: String,
    val monospace: Boolean = false,
)

/**
 * Projects structured permission details into human-readable labeled lines
 * instead of dumping raw serialized JSON in approval cards.
 */
internal object PermissionDetailsSummary {
    private val prioritizedKeys = listOf(
        Triple("command", "Command", true),
        Triple("cmd", "Command", true),
        Triple("toolName", "Tool", true),
        Triple("tool", "Tool", true),
        Triple("path", "Path", true),
        Triple("filePath", "Path", true),
        Triple("file_path", "Path", true),
        Triple("cwd", "Working directory", true),
        Triple("workingDirectory", "Working directory", true),
        Triple("url", "URL", true),
        Triple("pattern", "Pattern", true),
        Triple("reason", "Reason", false),
        Triple("description", "Description", false),
    )

    fun parse(details: JsonElement?): List<PermissionDetailField> {
        val obj = details as? JsonObject ?: return emptyList()
        val input = obj["input"] as? JsonObject
        val seenLabels = mutableSetOf<String>()
        val fields = mutableListOf<PermissionDetailField>()

        fun extractScalar(source: JsonObject?, key: String): String? =
            (source?.get(key) as? JsonPrimitive)?.content?.trim()?.takeIf(String::isNotEmpty)

        prioritizedKeys.forEach { (key, label, mono) ->
            if (label in seenLabels) return@forEach
            val value = extractScalar(obj, key) ?: extractScalar(input, key)
            if (value != null) {
                seenLabels += label
                fields += PermissionDetailField(label, value.take(MAX_FIELD_CHARS), monospace = mono)
            }
        }
        if (fields.isEmpty()) {
            obj.entries.take(6).forEach { (key, element) ->
                val scalar = (element as? JsonPrimitive)?.content?.trim()?.takeIf(String::isNotEmpty)
                if (scalar != null && key !in IGNORED_RAW_KEYS) {
                    fields += PermissionDetailField(
                        label = key.replaceFirstChar { it.uppercase() },
                        value = scalar.take(MAX_FIELD_CHARS),
                        monospace = false,
                    )
                }
            }
        }
        return fields
    }

    private val IGNORED_RAW_KEYS = setOf("requestId", "threadId", "type", "mode")
    private const val MAX_FIELD_CHARS = 600
}

internal enum class RichRequestFormResponseKind { Answers, NestedAnswers, Elicitation }

internal sealed interface RichRequestFormField {
    val id: String
    val label: String
    val description: String?
    val required: Boolean

    data class Text(
        override val id: String,
        override val label: String,
        override val description: String? = null,
        override val required: Boolean = false,
        val numeric: Boolean = false,
    ) : RichRequestFormField

    data class Choice(
        override val id: String,
        override val label: String,
        override val description: String? = null,
        override val required: Boolean = false,
        val options: List<String>,
        val multiSelect: Boolean = false,
    ) : RichRequestFormField

    data class Toggle(
        override val id: String,
        override val label: String,
        override val description: String? = null,
        override val required: Boolean = false,
        val defaultValue: Boolean = false,
    ) : RichRequestFormField
}

internal data class RichRequestFormModel(
    val title: String,
    val source: String?,
    val kind: RichRequestFormResponseKind,
    val fields: List<RichRequestFormField>,
) {
    fun buildSubmitResolution(
        request: RichOpenRequest,
        textValues: Map<String, String>,
        choiceValues: Map<String, Set<String>>,
        toggleValues: Map<String, Boolean>,
    ): RequestResolution {
        val responseObject = when (kind) {
            RichRequestFormResponseKind.Elicitation -> buildJsonObject {
                put("action", "accept")
                put(
                    "content",
                    buildJsonObject {
                        fields.forEach { field ->
                            when (field) {
                                is RichRequestFormField.Toggle ->
                                    put(field.id, toggleValues[field.id] ?: field.defaultValue)
                                is RichRequestFormField.Choice -> {
                                    val selected = choiceValues[field.id].orEmpty().toList()
                                    if (field.multiSelect) {
                                        put(field.id, JsonArray(selected.map(::JsonPrimitive)))
                                    } else {
                                        selected.firstOrNull()?.let { put(field.id, it) }
                                    }
                                }
                                is RichRequestFormField.Text -> {
                                    val raw = textValues[field.id]?.trim().orEmpty()
                                    if (raw.isNotEmpty()) {
                                        if (field.numeric) {
                                            raw.toDoubleOrNull()?.let { put(field.id, it) } ?: put(field.id, raw)
                                        } else {
                                            put(field.id, raw)
                                        }
                                    }
                                }
                            }
                        }
                    },
                )
            }
            RichRequestFormResponseKind.Answers, RichRequestFormResponseKind.NestedAnswers -> buildJsonObject {
                put(
                    "answers",
                    buildJsonObject {
                        fields.forEach { field ->
                            val answerValues = when (field) {
                                is RichRequestFormField.Choice -> choiceValues[field.id].orEmpty().toList()
                                is RichRequestFormField.Toggle -> listOf((toggleValues[field.id] ?: field.defaultValue).toString())
                                is RichRequestFormField.Text -> listOfNotNull(textValues[field.id]?.trim()?.takeIf(String::isNotEmpty))
                            }
                            if (answerValues.isNotEmpty()) {
                                if (kind == RichRequestFormResponseKind.NestedAnswers) {
                                    put(
                                        field.id,
                                        buildJsonObject { put("answers", JsonArray(answerValues.map(::JsonPrimitive))) },
                                    )
                                } else if (answerValues.size == 1 && (field !is RichRequestFormField.Choice || !field.multiSelect)) {
                                    put(field.id, answerValues.first())
                                } else {
                                    put(field.id, JsonArray(answerValues.map(::JsonPrimitive)))
                                }
                            }
                        }
                    },
                )
            }
        }
        return RequestResolution(
            requestId = request.id.jsonValue,
            method = "requestPermission",
            response = responseObject,
        )
    }

    fun buildDeclineResolution(request: RichOpenRequest): RequestResolution = RequestResolution(
        requestId = request.id.jsonValue,
        method = "requestPermission",
        response = buildJsonObject {
            put("action", if (kind == RichRequestFormResponseKind.Elicitation) "decline" else "cancel")
        },
    )

    companion object {
        private val ELICITATION_KEYS = listOf("structuredElicitation", "mcpElicitation", "acpElicitation")

        fun parse(request: RichOpenRequest): RichRequestFormModel? {
            if (request.type != RichRequestType.TOOL_USER_INPUT) return null
            val details = request.payload.details as? JsonObject
            if (details != null) {
                val elicitation = ELICITATION_KEYS.firstNotNullOfOrNull { details[it] as? JsonObject }
                    ?: details.takeIf { it["mode"] != null && (it["requestedSchema"] != null || it["serverName"] != null) }
                if (elicitation != null) {
                    val schema = elicitation["requestedSchema"] as? JsonObject
                    val props = schema?.get("properties") as? JsonObject
                    if (props != null && props.isNotEmpty()) {
                        val required = (schema["required"] as? JsonArray).orEmpty()
                            .mapNotNull { (it as? JsonPrimitive)?.content }
                            .toSet()
                        val fields = props.entries.mapNotNull { (key, value) ->
                            val propObj = value as? JsonObject ?: return@mapNotNull null
                            parseSchemaField(key, propObj, key in required)
                        }
                        if (fields.isNotEmpty()) {
                            return RichRequestFormModel(
                                title = (elicitation["message"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)
                                    ?: request.payload.summary,
                                source = listOf("sourceText", "serverName", "agentName").firstNotNullOfOrNull {
                                    (elicitation[it] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)
                                },
                                kind = RichRequestFormResponseKind.Elicitation,
                                fields = fields,
                            )
                        }
                    }
                }
                val normalizedQuestions = (details["userInputForm"] as? JsonObject)?.get("questions") as? JsonArray
                val legacyQuestions = (details["questions"] as? JsonArray)
                    ?: details.values.firstOrNull()?.let { (it as? JsonObject)?.get("questions") as? JsonArray }
                val rawQuestions = normalizedQuestions ?: legacyQuestions
                if (rawQuestions != null) {
                    val fields = rawQuestions.mapIndexedNotNull { idx, elem ->
                        parseQuestionField(idx, elem as? JsonObject ?: return@mapIndexedNotNull null)
                    }
                    if (fields.isNotEmpty()) {
                        return RichRequestFormModel(
                            title = request.payload.summary,
                            source = null,
                            kind = if (normalizedQuestions != null) {
                                RichRequestFormResponseKind.Answers
                            } else {
                                RichRequestFormResponseKind.NestedAnswers
                            },
                            fields = fields,
                        )
                    }
                }
            }
            if (request.payload.options.isNullOrEmpty()) {
                return RichRequestFormModel(
                    title = request.payload.summary,
                    source = null,
                    kind = RichRequestFormResponseKind.Answers,
                    fields = listOf(
                        RichRequestFormField.Text(
                            id = "answer",
                            label = request.payload.summary,
                            required = true,
                        ),
                    ),
                )
            }
            return null
        }

        private fun parseSchemaField(key: String, schema: JsonObject, required: Boolean): RichRequestFormField? {
            val title = (schema["title"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: key
            val description = (schema["description"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)
            val enumValues = (schema["enum"] as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) }
            if (enumValues.isNotEmpty()) {
                return RichRequestFormField.Choice(key, title, description, required, enumValues, multiSelect = false)
            }
            return when ((schema["type"] as? JsonPrimitive)?.content) {
                "boolean" -> RichRequestFormField.Toggle(
                    id = key,
                    label = title,
                    description = description,
                    required = required,
                    defaultValue = (schema["default"] as? JsonPrimitive)?.booleanOrNull == true,
                )
                "integer", "number" -> RichRequestFormField.Text(
                    id = key,
                    label = title,
                    description = description,
                    required = required,
                    numeric = true,
                )
                "array" -> {
                    val itemOptions = ((schema["items"] as? JsonObject)?.get("enum") as? JsonArray).orEmpty()
                        .mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) }
                    if (itemOptions.isNotEmpty()) {
                        RichRequestFormField.Choice(key, title, description, required, itemOptions, multiSelect = true)
                    } else {
                        RichRequestFormField.Text(key, title, description, required)
                    }
                }
                else -> RichRequestFormField.Text(key, title, description, required)
            }
        }

        private fun parseQuestionField(index: Int, obj: JsonObject): RichRequestFormField? {
            val id = (obj["id"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: "q_$index"
            val label = (obj["question"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)
                ?: (obj["header"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)
                ?: return null
            val description = (obj["header"] as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() && it != label }
            val options = (obj["options"] as? JsonArray).orEmpty().mapNotNull { option ->
                when (option) {
                    is JsonPrimitive -> option.content.takeIf(String::isNotBlank)
                    is JsonObject -> (option["label"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)
                    else -> null
                }
            }
            val multiSelect = (obj["multiSelect"] as? JsonPrimitive)?.booleanOrNull == true
            return if (options.isNotEmpty()) {
                RichRequestFormField.Choice(id, label, description, required = true, options = options, multiSelect = multiSelect)
            } else {
                RichRequestFormField.Text(id, label, description, required = true)
            }
        }
    }
}

@Composable
internal fun RichRequestFormSheet(
    request: RichOpenRequest,
    model: RichRequestFormModel,
    busy: Boolean,
    onResolve: (RequestResolution) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    val textValues = remember(request.id.identityKey) { mutableStateMapOf<String, String>() }
    val choiceValues = remember(request.id.identityKey) { mutableStateMapOf<String, Set<String>>() }
    val toggleValues = remember(request.id.identityKey) {
        mutableStateMapOf<String, Boolean>().apply {
            model.fields.filterIsInstance<RichRequestFormField.Toggle>().forEach { put(it.id, it.defaultValue) }
        }
    }
    val canSubmit = !busy && model.fields.all { field ->
        !field.required || when (field) {
            is RichRequestFormField.Toggle -> true
            is RichRequestFormField.Choice -> choiceValues[field.id].orEmpty().isNotEmpty()
            is RichRequestFormField.Text -> {
                val raw = textValues[field.id]?.trim().orEmpty()
                raw.isNotEmpty() && (!field.numeric || raw.toDoubleOrNull() != null)
            }
        }
    }

    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = model.title,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .imePadding()
                .heightIn(max = 520.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            model.source?.let { source ->
                Text(source, style = PoracodeTextStyles.rowMeta, color = colors.muted)
            }
            model.fields.forEach { field ->
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        field.label,
                        style = PoracodeTextStyles.rowTitle,
                        fontWeight = FontWeight.Medium,
                        color = colors.foreground,
                    )
                    field.description?.let { desc ->
                        Text(desc, style = PoracodeTextStyles.rowDescription, color = colors.muted)
                    }
                    when (field) {
                        is RichRequestFormField.Text -> PoracodeTextField(
                            value = textValues[field.id].orEmpty(),
                            onValueChange = { textValues[field.id] = it },
                            placeholder = { Text(field.label) },
                            modifier = Modifier.fillMaxWidth(),
                        )
                        is RichRequestFormField.Choice -> FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            val selected = choiceValues[field.id].orEmpty()
                            field.options.forEach { option ->
                                val isSelected = option in selected
                                PoracodeTagChip(
                                    text = option,
                                    selected = isSelected,
                                    enabled = !busy,
                                    onClick = {
                                        choiceValues[field.id] = if (field.multiSelect) {
                                            if (isSelected) selected - option else selected + option
                                        } else {
                                            if (isSelected) emptySet() else setOf(option)
                                        }
                                    },
                                )
                            }
                        }
                        is RichRequestFormField.Toggle -> Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(field.label, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                            PoracodeSwitch(
                                checked = toggleValues[field.id] ?: field.defaultValue,
                                onCheckedChange = { toggleValues[field.id] = it },
                                enabled = !busy,
                            )
                        }
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_form_decline),
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = !busy,
                    onClick = {
                        onResolve(model.buildDeclineResolution(request))
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
                PoracodeActionButton(
                    label = stringResource(R.string.rich_chat_form_submit),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = canSubmit,
                    onClick = {
                        onResolve(model.buildSubmitResolution(request, textValues, choiceValues, toggleValues))
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
