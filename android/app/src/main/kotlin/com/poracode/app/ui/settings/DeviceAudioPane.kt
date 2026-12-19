package com.poracode.app.ui.settings

import android.Manifest
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.RemoteJson
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.app.ui.voice.VoiceDictationBackend
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/**
 * Device Audio & Voice Dictation settings pane with PWA/iOS parity:
 * Microphone selector + live input level test, 17-language voice input picker,
 * Device vs Hex host engine selector + Hex host status check, and inline dictation test.
 */
@Composable
internal fun DeviceAudioPane(
    showDictationButton: Boolean,
    backend: VoiceDictationBackend,
    onToggleDictationButton: (Boolean) -> Unit,
    onSelectBackend: (VoiceDictationBackend) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val colors = PoracodeTheme.colors
    val scope = rememberCoroutineScope()
    val apiProvider = LocalHostApiClientProvider.current
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()

    var selectedBackend by rememberSaveable(backend) { mutableStateOf(backend) }
    var micPermissionGranted by remember {
        mutableStateOf(hasRecordAudioPermission(context))
    }
    var testingMic by remember { mutableStateOf(false) }
    var micLevel by remember { mutableFloatStateOf(0f) }

    var hexChecking by remember { mutableStateOf(false) }
    var hexReady by remember { mutableStateOf<Boolean?>(null) }
    var hexModelName by remember { mutableStateOf<String?>(null) }

    var dictating by remember { mutableStateOf(false) }
    var dictationText by rememberSaveable { mutableStateOf("") }
    var recognizer by remember { mutableStateOf<SpeechRecognizer?>(null) }

    val defaultMicLabel = stringResource(R.string.settings_audio_microphone_default)
    val microphones = remember(context, defaultMicLabel) {
        buildList {
            add("" to defaultMicLabel)
            val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            audioManager?.getDevices(AudioManager.GET_DEVICES_INPUTS).orEmpty()
                .distinctBy { it.id }
                .forEach { device ->
                    val name = device.productName?.toString()?.takeIf(String::isNotBlank)
                        ?: microphoneTypeLabel(device.type)
                    add(device.id.toString() to name)
                }
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        micPermissionGranted = granted
        if (granted) testingMic = true
    }

    LaunchedEffect(testingMic, micPermissionGranted) {
        if (!testingMic || !micPermissionGranted) {
            micLevel = 0f
            return@LaunchedEffect
        }
        withContext(Dispatchers.IO) {
            sampleMicrophoneLevel(
                isRunning = { isActive && testingMic },
                onLevel = { level -> micLevel = level },
            )
        }
        micLevel = 0f
    }

    fun checkHexStatus() {
        scope.launch {
            hexChecking = true
            val api = runCatching { apiProvider?.invoke() }.getOrNull()
            if (api == null) {
                hexReady = false
                hexModelName = null
            } else {
                val raw = runCatching {
                    api.requestText(path = "/api/voice/hex/status", retryableRead = true)
                }.getOrNull()
                val obj = raw?.let {
                    runCatching { RemoteJson.parseToJsonElement(it) as? JsonObject }.getOrNull()
                }
                hexReady = (obj?.get("ready") as? JsonPrimitive)?.booleanOrNull
                    ?: (obj?.get("installed") as? JsonPrimitive)?.booleanOrNull
                    ?: (obj != null)
                hexModelName = (obj?.get("model") as? JsonPrimitive)?.contentOrNull
                    ?: (obj?.get("activeModel") as? JsonPrimitive)?.contentOrNull
            }
            hexChecking = false
        }
    }

    LaunchedEffect(selectedBackend, apiProvider) {
        if (selectedBackend == VoiceDictationBackend.HostHexVoice) {
            checkHexStatus()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            testingMic = false
            runCatching { recognizer?.destroy() }
            recognizer = null
        }
    }

    fun toggleDictationTest() {
        if (dictating) {
            runCatching { recognizer?.stopListening() }
            dictating = false
            return
        }
        if (!hasRecordAudioPermission(context)) {
            permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(context)) {
            return
        }
        runCatching { recognizer?.destroy() }
        val speech = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer = speech
        speech.setRecognitionListener(
            object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) = Unit
                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) {
                    micLevel = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
                }
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEndOfSpeech() { dictating = false }
                override fun onError(error: Int) { dictating = false; micLevel = 0f }
                override fun onResults(results: Bundle?) {
                    val best = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()
                    if (!best.isNullOrBlank()) {
                        dictationText = if (dictationText.isBlank()) best else "$dictationText $best"
                    }
                    dictating = false
                    micLevel = 0f
                }
                override fun onPartialResults(partialResults: Bundle?) {
                    val partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()
                    if (!partial.isNullOrBlank()) dictationText = partial
                }
                override fun onEvent(eventType: Int, params: Bundle?) = Unit
            },
        )
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, extras.voiceLanguage)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        }
        dictating = true
        runCatching { speech.startListening(intent) }.onFailure { dictating = false }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            horizontal = PoracodeMetrics.pageInline,
            vertical = 12.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "audio-microphone") {
            SettingsSection(title = stringResource(R.string.settings_audio_microphone_section)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        stringResource(R.string.settings_audio_show_button),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.foreground,
                        modifier = Modifier.weight(1f),
                    )
                    PoracodeSwitch(
                        checked = showDictationButton,
                        onCheckedChange = onToggleDictationButton,
                    )
                }
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_audio_microphone_device),
                    value = extras.voiceMicrophoneId,
                    options = microphones,
                    enabled = true,
                    onSelect = {
                        testingMic = false
                        extrasStore.setVoiceMicrophoneId(it)
                    },
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    PoracodeActionButton(
                        label = stringResource(
                            if (testingMic) R.string.settings_audio_stop_test
                            else R.string.settings_audio_test_mic,
                        ),
                        icon = if (testingMic) PoracodeIcons.Stop else PoracodeIcons.Mic,
                        variant = PoracodeButtonVariant.Outlined,
                        onClick = {
                            if (testingMic) {
                                testingMic = false
                            } else if (hasRecordAudioPermission(context)) {
                                micPermissionGranted = true
                                testingMic = true
                            } else {
                                permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                            }
                        },
                    )
                    LinearProgressIndicator(
                        progress = { micLevel.coerceIn(0f, 1f) },
                        modifier = Modifier
                            .weight(1f)
                            .height(8.dp)
                            .clip(RoundedCornerShape(4.dp)),
                    )
                }
                if (!micPermissionGranted) {
                    Text(
                        stringResource(R.string.settings_audio_mic_permission_needed),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.muted,
                    )
                }
            }
        }

        item(key = "audio-transcription") {
            SettingsSection(title = stringResource(R.string.settings_audio_transcription_section)) {
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_audio_language),
                    value = extras.voiceLanguage,
                    options = VOICE_INPUT_LANGUAGES,
                    enabled = true,
                    onSelect = extrasStore::setVoiceLanguage,
                )
                Text(
                    stringResource(R.string.settings_audio_backend_description),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
                val optionLabels = listOf(
                    stringResource(R.string.settings_audio_backend_host),
                    stringResource(R.string.settings_audio_backend_device),
                )
                PoracodeSegmentedControl(
                    options = optionLabels,
                    selectedIndex = VoiceDictationBackend.entries.indexOf(selectedBackend).coerceAtLeast(0),
                    onSelect = { index ->
                        val next = VoiceDictationBackend.entries.getOrElse(index) {
                            VoiceDictationBackend.HostHexVoice
                        }
                        selectedBackend = next
                        onSelectBackend(next)
                    },
                )
                if (selectedBackend == VoiceDictationBackend.HostHexVoice) {
                    val wellShape = RoundedCornerShape(PoracodeRadius.chip)
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(wellShape)
                            .background(colors.background)
                            .border(1.dp, colors.hairlineSoft, wellShape)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            stringResource(R.string.settings_audio_hex_status_title),
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.foreground,
                        )
                        val statusText = when {
                            hexChecking -> stringResource(R.string.settings_status_loading)
                            hexReady == true -> buildString {
                                append(stringResource(R.string.settings_audio_hex_status_ready))
                                hexModelName?.let { append(" · $it") }
                            }
                            else -> stringResource(R.string.settings_audio_hex_status_unavailable)
                        }
                        Text(
                            statusText,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                        PoracodeActionButton(
                            label = stringResource(R.string.settings_audio_hex_refresh),
                            icon = PoracodeIcons.Refresh,
                            variant = PoracodeButtonVariant.Outlined,
                            enabled = !hexChecking,
                            onClick = ::checkHexStatus,
                        )
                    }
                }
            }
        }

        item(key = "audio-dictation-test") {
            val wellShape = RoundedCornerShape(PoracodeRadius.chip)
            SettingsSection(title = stringResource(R.string.settings_audio_dictation_test)) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(wellShape)
                        .background(colors.background)
                        .border(1.dp, colors.hairlineSoft, wellShape)
                        .padding(12.dp),
                ) {
                    Text(
                        text = dictationText.ifBlank {
                            stringResource(R.string.settings_audio_dictation_test_placeholder)
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (dictationText.isBlank()) colors.muted else colors.foreground,
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PoracodeActionButton(
                        label = stringResource(
                            if (dictating) R.string.settings_audio_stop_test
                            else R.string.settings_audio_dictation_record,
                        ),
                        icon = if (dictating) PoracodeIcons.Stop else PoracodeIcons.Mic,
                        variant = if (dictating) PoracodeButtonVariant.DangerOutlined else PoracodeButtonVariant.Tonal,
                        onClick = ::toggleDictationTest,
                    )
                    if (dictationText.isNotBlank()) {
                        PoracodeActionButton(
                            label = stringResource(R.string.settings_audio_dictation_clear),
                            variant = PoracodeButtonVariant.Outlined,
                            onClick = { dictationText = "" },
                        )
                    }
                }
            }
        }
    }
}
