package com.poracode.app.ui.settings

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.core.content.ContextCompat
import kotlin.math.sqrt

/** All 17 speech-input languages supported by Desktop/PWA `AudioSettings.tsx`. */
internal val VOICE_INPUT_LANGUAGES: List<Pair<String, String>> = listOf(
    "en" to "English",
    "es" to "Spanish",
    "fr" to "French",
    "de" to "German",
    "it" to "Italian",
    "pt" to "Portuguese",
    "nl" to "Dutch",
    "pl" to "Polish",
    "ru" to "Russian",
    "uk" to "Ukrainian",
    "tr" to "Turkish",
    "ar" to "Arabic",
    "zh" to "Chinese",
    "ja" to "Japanese",
    "ko" to "Korean",
    "hi" to "Hindi",
    "vi" to "Vietnamese",
)

internal fun hasRecordAudioPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED

internal fun microphoneTypeLabel(type: Int): String = when (type) {
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> "Built-in microphone"
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "Bluetooth microphone"
    AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Wired headset"
    AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> "USB microphone"
    else -> "Audio input"
}

@SuppressLint("MissingPermission")
internal fun sampleMicrophoneLevel(
    isRunning: () -> Boolean,
    onLevel: (Float) -> Unit,
) {
    val sampleRate = 16_000
    val minBuffer = AudioRecord.getMinBufferSize(
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
    )
    if (minBuffer <= 0) return
    val recorder = runCatching {
        AudioRecord(
            MediaRecorder.AudioSource.MIC,
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            minBuffer,
        )
    }.getOrNull() ?: return
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
        recorder.release()
        return
    }
    val buffer = ShortArray(minBuffer / 2)
    try {
        recorder.startRecording()
        while (isRunning()) {
            val read = recorder.read(buffer, 0, buffer.size)
            if (read > 0) {
                var sum = 0.0
                for (i in 0 until read) {
                    val sample = buffer[i].toDouble() / Short.MAX_VALUE
                    sum += sample * sample
                }
                val rms = sqrt(sum / read).toFloat()
                onLevel((rms * 4f).coerceIn(0f, 1f))
            }
        }
    } catch (_: Throwable) {
        // Ignore audio device teardown errors.
    } finally {
        runCatching { recorder.stop() }
        runCatching { recorder.release() }
    }
}
