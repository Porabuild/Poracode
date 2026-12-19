package com.poracode.app.ui.projects.workspace

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.PoracodeApplication
import com.poracode.app.R
import com.poracode.app.model.ProjectFileReadResult
import com.poracode.app.model.ProjectLocation
import com.poracode.app.model.RemoteJson
import com.poracode.app.transport.projects.WorkspaceParityClients
import com.poracode.app.ui.components.EmptyStateView
import com.poracode.app.ui.components.LoadingStateView
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonPrimitive

/**
 * Inline image preview for binary image files opened in the workspace file editor.
 * Prefers `contentBase64` returned directly by `readFile` and falls back to the host
 * `/api/files/media` ticket lease when only metadata is returned.
 */
@Composable
internal fun ImageFilePreviewPane(
    file: ProjectFileReadResult,
    location: ProjectLocation?,
    bottomClearance: Dp,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val app = LocalContext.current.applicationContext as? PoracodeApplication
    val imageState by produceState<ImagePreviewState>(
        initialValue = ImagePreviewState.Loading,
        key1 = file.path,
        key2 = file.contentBase64,
        key3 = location,
    ) {
        val decodedBase64 = file.contentBase64?.takeIf(String::isNotBlank)?.let { b64 ->
            withContext(Dispatchers.Default) {
                runCatching {
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
                }.getOrNull()
            }
        }
        if (decodedBase64 != null) {
            value = ImagePreviewState.Ready(decodedBase64)
            return@produceState
        }
        val api = app?.settings?.createBoundApiClient()
        val locObj = location?.let {
            runCatching {
                RemoteJson.encodeToJsonElement(ProjectLocation.serializer(), it) as? JsonObject
            }.getOrNull()
        }
        if (api == null || locObj == null) {
            value = ImagePreviewState.Unavailable
            return@produceState
        }
        var ticket: String? = null
        val fetched = runCatching {
            val ticketObj = WorkspaceParityClients.mintFileMediaTicket(file.path, locObj, api)
            ticket = ticketObj["ticket"]?.jsonPrimitive?.contentOrNull
            val activeTicket = ticket ?: return@runCatching null
            val response = api.requestBytes(
                path = "/api/files/media",
                query = listOf("ticket" to activeTicket),
                retryableRead = true,
            )
            withContext(Dispatchers.Default) {
                BitmapFactory.decodeByteArray(response.bytes, 0, response.bytes.size)?.asImageBitmap()
            }
        }.getOrNull()
        ticket?.let { activeTicket ->
            runCatching { WorkspaceParityClients.releaseFileMediaTicket(activeTicket, api) }
        }
        value = if (fetched != null) ImagePreviewState.Ready(fetched) else ImagePreviewState.Unavailable
    }

    when (val current = imageState) {
        ImagePreviewState.Loading -> LoadingStateView(
            stringResource(R.string.workspace_loading_file),
            modifier,
        )
        ImagePreviewState.Unavailable -> EmptyStateView(
            stringResource(R.string.workspace_binary_title),
            stringResource(R.string.workspace_binary_message),
            modifier,
        )
        is ImagePreviewState.Ready -> Column(modifier.fillMaxSize()) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    file.path,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${current.bitmap.width}×${current.bitmap.height}",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.muted,
                )
            }
            HorizontalDivider(color = colors.hairline)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 12.dp + bottomClearance),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    bitmap = current.bitmap,
                    contentDescription = file.path,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }
}

private sealed interface ImagePreviewState {
    data object Loading : ImagePreviewState
    data class Ready(val bitmap: ImageBitmap) : ImagePreviewState
    data object Unavailable : ImagePreviewState
}
