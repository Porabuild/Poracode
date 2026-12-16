package com.poracode.app.session.replay

import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GitSummaryTargetKey
import com.poracode.app.model.RemoteGitSummary

/**
 * Host-scoped replay/cache projection exposed through [com.poracode.app.session.AppSession.UiState].
 * Grouped as a single field so the UiState data class stays compact and the
 * exact-host cache clears atomically on host switch/unpair.
 */
data class HostReplayCacheUi(
    val gitSummariesByThread: Map<String, RemoteGitSummary> = emptyMap(),
    val agentMergedStatuses: Map<String, AgentStatusEntry> = emptyMap(),
    val agentWindowsStatuses: List<AgentStatusEntry> = emptyList(),
    val agentWindowsLoaded: Boolean = false,
    val agentWslStatuses: List<AgentStatusEntry> = emptyList(),
    val agentWslLoaded: Boolean = false,
    val gitStateRevision: Int = 0,
    /**
     * Precomputed per-target Git summaries decoded once per `gitState` change;
     * backs the per-thread fallback lookup without JSON work in composition.
     */
    val gitSummaryByTarget: Map<GitSummaryTargetKey, RemoteGitSummary> = emptyMap(),
    /** GitHub origin URLs for projects where review is available. */
    val gitRemoteUrlsByProjectId: Map<String, String> = emptyMap(),
) {
    companion object {
        val EMPTY = HostReplayCacheUi()
    }
}
