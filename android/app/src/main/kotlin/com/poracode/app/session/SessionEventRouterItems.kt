package com.poracode.app.session

import com.poracode.app.model.PersistedRuntimeItem
import com.poracode.app.protocol.RuntimeEventReducer

/** Merges one live runtime item into the open thread's transcript, keeping the longest streams. */
internal fun AppSession.UiState.withUpsertedThreadItem(item: PersistedRuntimeItem): AppSession.UiState {
    val s = this
    val items = s.threadItems.toMutableList()
    val index = items.indexOfFirst { it.id == item.id }
    if (index >= 0) {
        val existing = items[index]
        val mergedStreams = existing.streams.toMutableMap()
        for ((k, v) in item.streams) {
            val prev = mergedStreams[k]
            mergedStreams[k] = if (prev == null || v.length >= prev.length) v else prev
        }
        val nextState = when {
            item.state == "completed" || existing.state == "completed" -> "completed"
            else -> item.state
        }
        items[index] = existing.copy(
            streams = mergedStreams,
            state = nextState,
            payload = RuntimeEventReducer.mergePayload(existing.payload, item.payload),
            type = if (existing.type == "unknown" || existing.type.isEmpty()) {
                item.type
            } else {
                existing.type
            },
        )
    } else {
        items.add(item)
    }
    return s.copy(
        threadItems = items,
        threadLoadState = if (s.threadLoadState == AppSession.LoadState.Empty) {
            AppSession.LoadState.Loaded
        } else {
            s.threadLoadState
        },
    )
}
