package com.poracode.app.ui.sidechat

import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshots.SnapshotStateList
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadCommandId
import com.poracode.app.model.threads.ThreadLifecycleCommand
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.threads.ThreadLifecycleController
import com.poracode.app.session.threads.ThreadOperationResult
import com.poracode.app.transport.RemoteApiClient
import java.util.UUID
import kotlinx.coroutines.CancellationException

data class SideChatNote(
    val id: String,
    val prompt: String,
)

data class SideChatMessage(
    val id: String,
    val isUser: Boolean,
    val text: String,
    val streaming: Boolean = false,
)

internal class SideChatThreadSession(
    val parentThreadId: String,
) {
    val childThreadId = mutableStateOf<String?>(null)
    val messages: SnapshotStateList<SideChatMessage> = mutableStateListOf()
    val pendingDraft = mutableStateOf("")
    val starting = mutableStateOf(false)
    val sending = mutableStateOf(false)
    val running = mutableStateOf(false)
    val error = mutableStateOf<String?>(null)

    fun reset() {
        childThreadId.value = null
        messages.clear()
        starting.value = false
        sending.value = false
        running.value = false
        error.value = null
    }
}

/**
 * Process-scoped registry for real auxiliary Side Chat AI sessions keyed by parent thread ID,
 * plus backward-compatible staged note storage.
 */
internal object SideChatSessionStore {
    private val sessions = LinkedHashMap<String, SideChatThreadSession>()

    fun sessionFor(parentThreadId: String): SideChatThreadSession =
        sessions.getOrPut(parentThreadId) { SideChatThreadSession(parentThreadId) }

    fun clearAll() {
        sessions.values.forEach { it.reset() }
        sessions.clear()
    }

    fun seedQuestion(parentThreadId: String, excerpt: String) {
        val cleaned = excerpt.trim()
        if (cleaned.isEmpty()) return
        val session = sessionFor(parentThreadId)
        val quoted = cleaned.take(400).lines().joinToString("\n") { "> $it" }
        session.pendingDraft.value = "$quoted\n\n"
    }

    suspend fun sendQuestion(
        session: SideChatThreadSession,
        question: String,
        parentThread: RemoteThread,
        lifecycleController: ThreadLifecycleController,
        api: RemoteApiClient?,
        fallbackError: String,
    ) {
        val trimmed = question.trim()
        if (trimmed.isEmpty()) return
        session.error.value = null
        val nonPlanConfig = if (parentThread.config.mode == "plan") {
            parentThread.config.copy(mode = null)
        } else {
            parentThread.config
        }
        val existingChild = session.childThreadId.value
        if (existingChild == null) {
            session.starting.value = true
            try {
                val newChildId = UUID.randomUUID().toString()
                val title = "Side Chat: ${parentThread.title.ifBlank { parentThread.id }}"
                val result = lifecycleController.execute(
                    ThreadLifecycleCommand.Start(
                        threadId = newChildId,
                        projectId = parentThread.projectId,
                        agentKind = parentThread.agentKind,
                        agentInstanceId = parentThread.agentInstanceId,
                        config = nonPlanConfig,
                        prompt = trimmed,
                        commandId = ThreadCommandId(UUID.randomUUID().toString()),
                        title = title,
                        presentationMode = ThreadPresentationMode.Gui,
                        worktreePath = parentThread.worktreePath,
                        worktreeBranch = parentThread.worktreeBranch,
                        focus = false,
                        parentThreadId = parentThread.id,
                    ),
                )
                if (result is ThreadOperationResult.Success) {
                    session.childThreadId.value = newChildId
                    session.messages.add(SideChatMessage(UUID.randomUUID().toString(), isUser = true, text = trimmed))
                    session.running.value = true
                } else {
                    session.error.value = fallbackError
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                session.error.value = fallbackError
            } finally {
                session.starting.value = false
            }
        } else {
            if (api == null) {
                session.error.value = fallbackError
                return
            }
            session.sending.value = true
            try {
                api.sendThreadInput(existingChild, trimmed, nonPlanConfig, null, null)
                session.messages.add(SideChatMessage(UUID.randomUUID().toString(), isUser = true, text = trimmed))
                session.running.value = true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                session.error.value = fallbackError
            } finally {
                session.sending.value = false
            }
        }
    }

    suspend fun refreshHistory(session: SideChatThreadSession, api: RemoteApiClient) {
        val childId = session.childThreadId.value ?: return
        val snapshot = try {
            api.threadHistory(childId, targetTimelineEntryCount = 40)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            return
        }
        val projected = snapshot.runtimeItems.mapNotNull { item ->
            when (item.type) {
                RichItemTypes.USER_MESSAGE -> {
                    val text = item.displayText.trim()
                    if (text.isEmpty()) null else SideChatMessage(item.id, isUser = true, text = text)
                }
                RichItemTypes.ASSISTANT_MESSAGE -> {
                    val text = item.displayText.trim()
                    if (text.isEmpty() && item.state == "completed") null
                    else SideChatMessage(
                        id = item.id,
                        isUser = false,
                        text = text,
                        streaming = item.state != "completed",
                    )
                }
                else -> null
            }
        }
        if (projected.isNotEmpty()) {
            session.messages.clear()
            session.messages.addAll(projected)
        }
        session.running.value =
            com.poracode.app.protocol.git.GitInterestPolicy.isThreadTurnActive(snapshot.thread.status) ||
                snapshot.thread.status == "running" ||
                projected.any { it.streaming }
    }
}

/** Retained scratchpad store for offline fallback and existing unit tests. */
internal object SideChatNoteStore {
    private val byThread = LinkedHashMap<String, SnapshotStateList<SideChatNote>>()

    fun notesFor(threadId: String): SnapshotStateList<SideChatNote> =
        byThread.getOrPut(threadId) { mutableStateListOf() }

    fun clearAll() {
        byThread.clear()
    }

    fun add(threadId: String, prompt: String): SideChatNote? {
        val normalized = prompt.trim()
        if (normalized.isEmpty()) return null
        val note = SideChatNote(id = UUID.randomUUID().toString(), prompt = normalized)
        notesFor(threadId).add(note)
        return note
    }

    fun remove(threadId: String, noteId: String) {
        byThread[threadId]?.removeAll { it.id == noteId }
    }

    fun clearAllForTests() {
        byThread.clear()
    }
}
