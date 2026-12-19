package com.poracode.app.ui.voice

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.poracode.app.R
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.voice.VoiceHexClient
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.settings.LocalHostApiClientProvider
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

enum class VoiceDictationBackend(val wireValue: String) {
    HostHexVoice("hex"),
    DeviceSpeech("device"),
    ;

    companion object {
        fun fromWire(raw: String?): VoiceDictationBackend =
            entries.firstOrNull { it.wireValue == raw } ?: HostHexVoice
    }
}

/**
 * Compact Material 3 voice dictation sheet supporting Android device speech recognition
 * and host `hexVoice` dictation, requesting `RECORD_AUDIO` permission cleanly and inserting
 * the confirmed transcript into the active composer.
 */
@Composable
fun VoiceDictationSheet(
    languageTag: String?,
    onInsertTranscript: (String) -> Unit,
    onDismiss: () -> Unit,
    backend: VoiceDictationBackend? = null,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val prefs = rememberVoiceDictationPrefs()
    val hostApiProvider = LocalHostApiClientProvider.current
    val resolvedBackend = backend ?: prefs.backend
    val dictationErrorText = stringResource(R.string.voice_dictation_error)
    val hostUnavailableText = stringResource(R.string.voice_dictation_host_unavailable)
    val colors = PoracodeTheme.colors

    var hasAudioPermission by remember(context) {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var listening by remember { mutableStateOf(false) }
    var transcribing by remember { mutableStateOf(false) }
    var transcript by rememberSaveable { mutableStateOf("") }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    val recognizerAvailable = remember(context) { SpeechRecognizer.isRecognitionAvailable(context) }
    var resolvedHostApi by remember { mutableStateOf<RemoteApiClient?>(null) }
    LaunchedEffect(Unit) {
        resolvedHostApi = hostApiProvider?.invoke()
    }
    val useHostHex = resolvedBackend == VoiceDictationBackend.HostHexVoice && resolvedHostApi != null
    val canRecord = useHostHex || recognizerAvailable
    var activeModeIsHostHex by remember { mutableStateOf(false) }

    val audioRecorder = remember { VoiceAudioRecorder() }
    var hexJob by remember { mutableStateOf<Job?>(null) }
    val recognizer = remember(context, recognizerAvailable) {
        if (recognizerAvailable) SpeechRecognizer.createSpeechRecognizer(context) else null
    }

    fun startDeviceSpeech() {
        val engine = recognizer ?: return
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(
                RecognizerIntent.EXTRA_LANGUAGE,
                languageTag?.takeIf { it.isNotBlank() } ?: Locale.getDefault().toLanguageTag(),
            )
        }
        errorMessage = null
        listening = true
        engine.startListening(intent)
    }

    fun startHostHexRecording() {
        errorMessage = null
        listening = true
        hexJob?.cancel()
        hexJob = scope.launch {
            try {
                val api = resolvedHostApi ?: hostApiProvider?.invoke()
                if (api == null) {
                    errorMessage = hostUnavailableText
                    return@launch
                }
                val wav = audioRecorder.recordWavBytes()
                listening = false
                if (wav == null || wav.isEmpty()) {
                    errorMessage = dictationErrorText
                    return@launch
                }
                transcribing = true
                val text = VoiceHexTranscriber(VoiceHexClient(api)).transcribeWav(wav, languageTag)
                if (text.isNotBlank()) {
                    transcript = text
                } else {
                    errorMessage = dictationErrorText
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                errorMessage = dictationErrorText
            } finally {
                listening = false
                transcribing = false
            }
        }
    }

    fun startDictation() {
        val hex = useHostHex
        activeModeIsHostHex = hex
        if (hex) startHostHexRecording() else startDeviceSpeech()
    }

    fun stopDictation() {
        if (activeModeIsHostHex) {
            audioRecorder.stop()
            listening = false
        } else {
            recognizer?.stopListening()
            listening = false
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasAudioPermission = granted
        if (granted) startDictation()
    }

    DisposableEffect(recognizer) {
        recognizer?.setRecognitionListener(
            object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) { listening = true; errorMessage = null }
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() { listening = false }
                override fun onError(error: Int) {
                    listening = false
                    errorMessage = dictationErrorText
                }
                override fun onResults(results: Bundle?) {
                    listening = false
                    val best = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim()
                    if (!best.isNullOrEmpty()) transcript = best
                }
                override fun onPartialResults(partialResults: Bundle?) {
                    val partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim()
                    if (!partial.isNullOrEmpty()) transcript = partial
                }
                override fun onEvent(eventType: Int, params: Bundle?) {}
            },
        )
        onDispose {
            audioRecorder.stop()
            hexJob?.cancel()
            recognizer?.destroy()
        }
    }

    PoracodeSheet(
        onDismissRequest = {
            audioRecorder.stop()
            hexJob?.cancel()
            recognizer?.stopListening()
            onDismiss()
        },
        title = stringResource(R.string.voice_dictation_title),
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!hasAudioPermission) {
                PoracodeStatusBanner(
                    message = stringResource(R.string.voice_dictation_permission_required),
                    tone = PoracodeBannerTone.Warning,
                    actionLabel = stringResource(R.string.voice_dictation_grant_permission),
                    onAction = { permissionLauncher.launch(Manifest.permission.RECORD_AUDIO) },
                )
            }
            if (resolvedBackend == VoiceDictationBackend.HostHexVoice && resolvedHostApi == null && !recognizerAvailable) {
                PoracodeStatusBanner(
                    message = hostUnavailableText,
                    tone = PoracodeBannerTone.Warning,
                )
            }
            PoracodeCard {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        PoracodeIcons.Mic,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                        tint = if (listening || transcribing) colors.accent else colors.muted,
                    )
                    Text(
                        text = when {
                            transcript.isNotBlank() -> transcript
                            transcribing -> stringResource(R.string.voice_dictation_transcribing)
                            listening -> stringResource(R.string.voice_dictation_listening)
                            !canRecord -> stringResource(R.string.voice_dictation_unavailable)
                            else -> stringResource(R.string.voice_dictation_ready)
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (transcript.isNotBlank()) colors.foreground else colors.muted,
                        modifier = Modifier.weight(1f),
                    )
                }
                errorMessage?.let { err ->
                    PoracodeStatusBanner(message = err, tone = PoracodeBannerTone.Danger)
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (canRecord) {
                    PoracodeActionButton(
                        label = stringResource(
                            if (listening) R.string.voice_dictation_stop else R.string.voice_dictation_start,
                        ),
                        icon = if (listening) PoracodeIcons.Stop else PoracodeIcons.Mic,
                        variant = PoracodeButtonVariant.Tonal,
                        enabled = !transcribing,
                        onClick = {
                            if (listening) {
                                stopDictation()
                            } else if (!hasAudioPermission) {
                                permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                            } else {
                                startDictation()
                            }
                        },
                        modifier = Modifier.weight(1f),
                    )
                }
                PoracodeActionButton(
                    label = stringResource(R.string.voice_dictation_insert),
                    variant = PoracodeButtonVariant.PrimaryNeutral,
                    enabled = transcript.isNotBlank() && !transcribing,
                    onClick = {
                        onInsertTranscript(transcript.trim())
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
