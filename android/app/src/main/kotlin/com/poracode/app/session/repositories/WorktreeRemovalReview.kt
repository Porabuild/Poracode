package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.ConfirmedRepositoryWork
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class WorktreeRemovalState(
    val projectId: String,
    val path: String,
    val isChecking: Boolean = true,
    val findings: WorktreeRemovalFindings? = null,
    /** The host refused the last removal because of work that was not in the list. */
    val wasRefused: Boolean = false,
    /** Why the host refused, when no work explains it. */
    val hostMessage: String? = null,
) {
    /** Work that could not be checked is never removed. */
    val canConfirm: Boolean get() = !isChecking && findings is WorktreeRemovalFindings.Checked

    /** The listed work, as confirming this dialog sends it. Null when nothing is at risk. */
    val confirmedWork: List<ConfirmedRepositoryWork>?
        get() = (findings as? WorktreeRemovalFindings.Checked)
            ?.takeIf { canConfirm }
            ?.atRisk
            ?.map { it.confirmed }
            ?.ifEmpty { null }
}

/** Asks before a worktree with several repositories is removed, and again if the host refuses. */
class WorktreeRemovalReview(private val store: RepositoriesStore) {
    private val mutableState = MutableStateFlow<WorktreeRemovalState?>(null)
    val state: StateFlow<WorktreeRemovalState?> = mutableState.asStateFlow()

    fun close() {
        mutableState.value = null
    }

    /** False for the worktree of a single-repository project, which keeps its usual dialog. */
    suspend fun open(projectId: String, path: String): Boolean {
        val opened = WorktreeRemovalState(projectId, path)
        mutableState.value = opened
        if (!store.mayHoldRepositories(projectId, path)) {
            mutableState.update { if (it?.path == path && it.projectId == projectId) null else it }
            return false
        }
        check()
        return true
    }

    suspend fun check() {
        val asked = state.value ?: return
        mutableState.update { it?.copy(isChecking = true) }
        val findings = store.removalFindings(asked.projectId, asked.path)
        mutableState.update {
            if (it?.projectId == asked.projectId && it.path == asked.path) {
                it.copy(isChecking = false, findings = findings)
            } else {
                it
            }
        }
    }

    /**
     * True when the refusal is about work in a repository. The list is read again, so the
     * user confirms what the host found now.
     */
    suspend fun refused(projectId: String, path: String, code: String?, message: String?): Boolean {
        if (code != WORK_AT_RISK) return false
        mutableState.value = WorktreeRemovalState(projectId, path, wasRefused = true)
        check()
        mutableState.update { state ->
            val checked = state?.findings as? WorktreeRemovalFindings.Checked
            if (checked?.atRisk?.isEmpty() == true) state.copy(hostMessage = message) else state
        }
        return true
    }

    companion object {
        const val WORK_AT_RISK = "repository_work_at_risk"
    }
}
