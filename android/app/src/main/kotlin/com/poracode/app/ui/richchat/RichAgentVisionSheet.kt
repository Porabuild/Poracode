package com.poracode.app.ui.richchat

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import java.net.URLEncoder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

data class AgentVisionSnapshot(
    val active: Boolean,
    val sourceTitle: String?,
    val sourceKind: String?,
    val imageBytes: ByteArray?,
    val updatedAt: String?,
)

object AgentVisionWire {
    private val json = Json { ignoreUnknownKeys = true }

    fun watchMessage(threadId: String): String = buildJsonObject {
        put("type", "agent-vision-watch")
        put("threadId", threadId)
    }.toString()

    fun unwatchMessage(threadId: String): String = buildJsonObject {
        put("type", "agent-vision-unwatch")
        put("threadId", threadId)
    }.toString()

    fun isVisionFrame(type: String): Boolean = type == "agent-vision-frame"

    fun decode(rawJson: String): AgentVisionSnapshot? {
        val root = runCatching { json.parseToJsonElement(rawJson) as? JsonObject }.getOrNull() ?: return null
        val obj = (root["vision"] as? JsonObject) ?: root
        val dataUrl = (obj["imageDataUrl"] as? JsonPrimitive)?.contentOrNull
            ?: (obj["frameDataUrl"] as? JsonPrimitive)?.contentOrNull
            ?: (obj["dataUrl"] as? JsonPrimitive)?.contentOrNull
        val base64 = dataUrl?.substringAfter(',', "")?.takeIf(String::isNotEmpty)
            ?: (obj["frameBase64"] as? JsonPrimitive)?.contentOrNull
        val bytes = base64?.let { runCatching { Base64.decode(it, Base64.DEFAULT) }.getOrNull() }
        return AgentVisionSnapshot(
            active = (obj["active"] as? JsonPrimitive)?.booleanOrNull ?: (bytes != null),
            sourceTitle = (obj["title"] as? JsonPrimitive)?.contentOrNull
                ?: (obj["url"] as? JsonPrimitive)?.contentOrNull,
            sourceKind = (obj["kind"] as? JsonPrimitive)?.contentOrNull,
            imageBytes = bytes,
            updatedAt = (obj["updatedAt"] as? JsonPrimitive)?.contentOrNull,
        )
    }

    suspend fun fetch(threadId: String, api: RemoteApiClient): AgentVisionSnapshot? {
        val encoded = URLEncoder.encode(threadId, "UTF-8")
        val raw = try {
            api.requestText(
                path = "/api/threads/$encoded/agent-vision?preview=1",
                method = "GET",
                timeoutMs = 15_000L,
                retryableRead = true,
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            null
        } ?: return null
        return decode(raw)
    }
}

@Composable
internal fun RichAgentVisionSheet(
    threadId: String,
    api: RemoteApiClient?,
    onDismiss: () -> Unit,
) {
    val colors = PoracodeTheme.colors
    var snapshot by remember(threadId) { mutableStateOf<AgentVisionSnapshot?>(null) }
    var decodedBitmap by remember(threadId) { mutableStateOf<Bitmap?>(null) }
    var paused by remember(threadId) { mutableStateOf(false) }

    LaunchedEffect(threadId, api, paused) {
        if (api == null || paused) return@LaunchedEffect
        while (true) {
            AgentVisionWire.fetch(threadId, api)?.let { snapshot = it }
            delay(1_500L)
        }
    }

    // Off-main-thread JPEG/PNG decode so 1.5s live frames never stall Compose rendering.
    LaunchedEffect(snapshot?.imageBytes) {
        val bytes = snapshot?.imageBytes
        decodedBitmap = if (bytes == null || bytes.isEmpty()) {
            null
        } else {
            withContext(Dispatchers.Default) {
                runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }.getOrNull()
            }
        }
    }

    val title = stringResource(R.string.rich_chat_agent_vision_title)
    PoracodeSheet(onDismissRequest = onDismiss, title = title) {
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            val bitmap = decodedBitmap
            if (bitmap != null) {
                Image(
                    bitmap = bitmap.asImageBitmap(),
                    contentDescription = snapshot?.sourceTitle ?: title,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 360.dp)
                        .clip(RoundedCornerShape(10.dp)),
                )
            } else {
                Text(
                    stringResource(R.string.rich_chat_agent_vision_waiting),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                )
            }
            snapshot?.sourceTitle?.takeIf(String::isNotBlank)?.let {
                Text(it, style = PoracodeTextStyles.rowMeta, color = colors.muted, maxLines = 1)
            }
            PoracodeActionButton(
                label = stringResource(
                    if (paused) R.string.rich_chat_agent_vision_resume
                    else R.string.rich_chat_agent_vision_pause,
                ),
                variant = PoracodeButtonVariant.Outlined,
                onClick = { paused = !paused },
            )
        }
    }
}
