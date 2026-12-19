package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichPendingSteer
import com.poracode.app.session.richchat.RichChatSessionRuntime
import com.poracode.app.session.richchat.RichChatThreadLease
import kotlinx.coroutines.launch

/**
 * Surfaces blocking approval / question requests and active pending steer above the
 * composer whenever the right-hand inspector is open on a non-Info tab (e.g. Files,
 * Git, Terminal, Notes, Browser, Ports, Side Chat) so urgent prompts are never hidden.
 */
@Composable
internal fun RichChatUrgentControlsOverlay(
    runtime: RichChatSessionRuntime,
    requests: List<RichOpenRequest>,
    pendingSteer: RichPendingSteer?,
    selection: RichChatThreadLease?,
    canOperate: Boolean,
    busy: Boolean,
    onOpenInspectorInfo: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (requests.isEmpty() && pendingSteer == null) return
    val scope = rememberCoroutineScope()
    val canResolve = selection?.host?.scopes?.contains("requests:resolve") == true
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        RichRequestCards(
            requests = requests,
            resolving = false,
            enabled = canOperate && canResolve && !busy,
            onResolve = { resolution -> scope.launch { runtime.chat.resolveRequest(resolution) } },
        )
        pendingSteer?.let { pending ->
            CompactPendingSteerRow(
                pending = pending,
                enabled = canOperate && !busy,
                onOpenDetails = onOpenInspectorInfo,
                onClear = { scope.launch { runtime.chat.clearSteer() } },
            )
        }
    }
}
