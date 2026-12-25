package com.poracode.app.ui.richchat

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * In-memory composer draft store keyed by presented thread id (`connectionId:threadId`
 * or raw `threadId`). Keeps unsent drafts alive across thread switches on tablet/foldable
 * and drives the subtle draft badge on thread rows.
 */
class RichChatComposerDraftStore {
    private val mutableDrafts = MutableStateFlow<Map<String, String>>(emptyMap())
    val drafts: StateFlow<Map<String, String>> = mutableDrafts.asStateFlow()

    private val mutableDraftKeys = MutableStateFlow<Set<String>>(emptySet())
    /** Only emits when a thread transitions between empty and non-empty draft, avoiding per-keystroke Home recompositions. */
    val draftKeys: StateFlow<Set<String>> = mutableDraftKeys.asStateFlow()

    fun get(threadKey: String): String = mutableDrafts.value[threadKey].orEmpty()

    fun set(threadKey: String, text: String) {
        if (threadKey.isBlank()) return
        val current = mutableDrafts.value
        val existing = current[threadKey]
        if (text.isBlank()) {
            if (existing != null) commit(current - threadKey)
        } else if (existing != text) {
            commit(current + (threadKey to text), keysChanged = existing == null)
        }
    }

    fun clear(threadKey: String) {
        val current = mutableDrafts.value
        if (threadKey in current) commit(current - threadKey)
    }

    fun clearAll() {
        if (mutableDrafts.value.isNotEmpty()) commit(emptyMap())
    }

    fun clearConnection(connectionIdPrefix: String) {
        if (connectionIdPrefix.isBlank()) return
        val prefix = "$connectionIdPrefix:"
        val current = mutableDrafts.value
        val updated = current.filterKeys { !it.startsWith(prefix) }
        if (updated.size != current.size) commit(updated)
    }

    private fun commit(updated: Map<String, String>, keysChanged: Boolean = true) {
        mutableDrafts.value = updated
        if (keysChanged) {
            // Snapshot keys into an independent Set so older Map instances are not retained.
            mutableDraftKeys.value = if (updated.isEmpty()) emptySet() else updated.keys.toSet()
        }
    }

    fun hasDraft(threadKey: String): Boolean = !mutableDrafts.value[threadKey].isNullOrBlank()
}
