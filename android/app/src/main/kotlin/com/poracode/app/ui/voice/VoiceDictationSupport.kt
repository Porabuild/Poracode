package com.poracode.app.ui.voice

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.storage.SharedPreferencesDeviceSettingsDocumentStore
import com.poracode.app.transport.voice.VoiceHexClient
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal data class VoiceDictationPrefs(
    val showDictationButton: Boolean = true,
    val backend: VoiceDictationBackend = VoiceDictationBackend.HostHexVoice,
)

@Composable
internal fun rememberVoiceDictationPrefs(): VoiceDictationPrefs {
    val context = LocalContext.current
    fun readCurrent(): VoiceDictationPrefs {
        val state = runCatching {
            DeviceSettingsPreferences(SharedPreferencesDeviceSettingsDocumentStore(context)).state.value
        }.getOrNull() ?: return VoiceDictationPrefs()
        return VoiceDictationPrefs(
            showDictationButton = state.showDictationButton,
            backend = VoiceDictationBackend.fromWire(state.voiceBackend),
        )
    }

    var prefs by remember(context) { mutableStateOf(readCurrent()) }
    DisposableEffect(context) {
        val shared = context.getSharedPreferences(
            SharedPreferencesDeviceSettingsDocumentStore.FILE_NAME,
            Context.MODE_PRIVATE,
        )
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
            prefs = readCurrent()
        }
        shared.registerOnSharedPreferenceChangeListener(listener)
        onDispose { shared.unregisterOnSharedPreferenceChangeListener(listener) }
    }
    return prefs
}

internal class VoiceHexTranscriber(
    private val client: VoiceHexClient,
) {
    suspend fun transcribeWav(
        wavBytes: ByteArray,
        languageTag: String?,
    ): String {
        val language = normalizeLanguageCode(languageTag)
        val modelId = resolveReadyModel(language)
        val jobId = UUID.randomUUID().toString().lowercase(Locale.ROOT)
        try {
            verifyJob(
                client.call(
                    buildJsonObject {
                        put("action", "begin")
                        put("id", jobId)
                        put("model", modelId)
                        put("language", language)
                    },
                ),
                jobId,
            )
            var offset = 0
            while (offset < wavBytes.size) {
                val end = minOf(wavBytes.size, offset + CHUNK_BYTES)
                val chunk = wavBytes.copyOfRange(offset, end)
                verifyJob(
                    client.call(
                        buildJsonObject {
                            put("action", "append")
                            put("id", jobId)
                            put("offset", offset)
                            put("audioBase64", Base64.encodeToString(chunk, Base64.NO_WRAP))
                        },
                    ),
                    jobId,
                )
                offset = end
            }
            var job = verifyJob(
                client.call(
                    buildJsonObject {
                        put("action", "finish")
                        put("id", jobId)
                    },
                ),
                jobId,
            )
            val deadlineMs = System.currentTimeMillis() + TIMEOUT_MS
            while (true) {
                val phase = job["phase"]?.jsonPrimitive?.contentOrNull?.lowercase(Locale.ROOT)
                if (phase == "done") {
                    return job["transcript"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                }
                if (phase in TERMINAL_ERROR_PHASES) {
                    throw IllegalStateException("hexVoice job $phase")
                }
                if (System.currentTimeMillis() >= deadlineMs) {
                    throw IllegalStateException("hexVoice timeout")
                }
                delay(POLL_INTERVAL_MS)
                job = verifyJob(
                    client.call(
                        buildJsonObject {
                            put("action", "status")
                            put("id", jobId)
                        },
                    ),
                    jobId,
                )
            }
        } catch (error: Throwable) {
            withContext(NonCancellable) {
                runCatching {
                    client.call(
                        buildJsonObject {
                            put("action", "cancel")
                            put("id", jobId)
                        },
                    )
                }
            }
            if (error is CancellationException) throw error
            throw error
        }
    }

    private suspend fun resolveReadyModel(language: String): String {
        val catalog = client.call(
            buildJsonObject {
                put("action", "list")
                put("language", language)
            },
        )
        val models = (catalog["models"] as? JsonArray).orEmpty()
        val ready = models.mapNotNull { it as? JsonObject }.firstOrNull { model ->
            val installed = (model["installed"] as? JsonPrimitive)?.booleanOrNull == true
            val verified = (model["verified"] as? JsonPrimitive)?.booleanOrNull == true
            val languages = (model["languages"] as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            installed && verified && (languages.isEmpty() || language in languages)
        }
        return ready?.get("id")?.jsonPrimitive?.contentOrNull
            ?: throw IllegalStateException("hexVoice model not ready")
    }

    private fun verifyJob(response: JsonObject, id: String): JsonObject {
        val kind = response["kind"]?.jsonPrimitive?.contentOrNull
        val job = response["job"]?.jsonObject
        if (kind != "job" || job?.get("id")?.jsonPrimitive?.contentOrNull != id) {
            throw IllegalStateException("Unexpected hexVoice job response")
        }
        return job
    }

    private fun normalizeLanguageCode(languageTag: String?): String {
        val raw = languageTag?.takeIf(String::isNotBlank) ?: Locale.getDefault().toLanguageTag()
        return raw.substringBefore('-').substringBefore('_').lowercase(Locale.ROOT).ifBlank { "en" }
    }

    companion object {
        private const val CHUNK_BYTES = 64 * 1024
        private const val POLL_INTERVAL_MS = 400L
        private const val TIMEOUT_MS = 240_000L
        private val TERMINAL_ERROR_PHASES = setOf("failed", "error", "cancelled", "aborted")
    }
}
