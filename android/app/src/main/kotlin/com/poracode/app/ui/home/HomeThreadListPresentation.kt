package com.poracode.app.ui.home

import com.poracode.app.model.RemoteProject
import com.poracode.app.model.ThreadConfig
import com.poracode.app.session.HostPresentation

internal sealed interface HomeThreadListEntry {
    val id: String
    val isPinned: Boolean

    data class Thread(
        val item: HostPresentation.UnifiedThreadItem,
    ) : HomeThreadListEntry {
        override val id: String = item.id
        override val isPinned: Boolean = item.thread.isStarred
    }

    data class Worktree(
        override val id: String,
        val connectionId: String,
        val hostName: String,
        val project: RemoteProject,
        val path: String,
        val branch: String,
        val threads: List<HostPresentation.UnifiedThreadItem>,
    ) : HomeThreadListEntry {
        override val isPinned: Boolean = threads.any { it.thread.isStarred }
        val updatedAt: String = threads.maxOfOrNull { it.thread.updatedAt }.orEmpty()
    }
}

internal enum class HomeThreadStatusFilter { Active, Done }

internal data class HomeThreadListScope(
    val active: List<HostPresentation.UnifiedThreadItem>,
    val done: List<HostPresentation.UnifiedThreadItem>,
) {
    operator fun get(status: HomeThreadStatusFilter): List<HostPresentation.UnifiedThreadItem> =
        when (status) {
            HomeThreadStatusFilter.Active -> active
            HomeThreadStatusFilter.Done -> done
        }

    companion object {
        fun from(
            items: List<HostPresentation.UnifiedThreadItem>,
            query: String,
            projectIds: Set<String>,
        ): HomeThreadListScope {
            val filtered = HomeThreadListPresentation.filter(items, query, projectIds)
            val (done, active) = filtered.partition { it.thread.isDone }
            return HomeThreadListScope(active = active, done = done)
        }
    }
}

internal data class HomeThreadLaunchDefaults(
    val agentKind: String,
    val agentInstanceId: String?,
    val config: ThreadConfig,
)

internal object HomeThreadListPresentation {
    private data class GroupKey(
        val connectionId: String,
        val projectId: String,
        val path: String,
    )

    fun entries(items: List<HostPresentation.UnifiedThreadItem>): List<HomeThreadListEntry> {
        val groups = items
            .filter { !it.thread.worktreePath.isNullOrBlank() }
            .groupBy {
                GroupKey(
                    it.connectionId.value,
                    it.project.id,
                    requireNotNull(it.thread.worktreePath),
                )
            }
            .filterValues { it.size >= 2 }
        val emitted = mutableSetOf<GroupKey>()
        return buildList {
            items.forEach { item ->
                val path = item.thread.worktreePath
                if (path.isNullOrBlank()) {
                    add(HomeThreadListEntry.Thread(item))
                    return@forEach
                }
                val key = GroupKey(item.connectionId.value, item.project.id, path)
                val members = groups[key]
                if (members == null) {
                    add(HomeThreadListEntry.Thread(item))
                } else if (emitted.add(key)) {
                    add(
                        HomeThreadListEntry.Worktree(
                            id = "worktree:${key.connectionId}:${key.projectId}:${key.path}",
                            connectionId = key.connectionId,
                            hostName = item.hostName,
                            project = item.project,
                            path = path,
                            branch = item.thread.worktreeBranch?.takeIf(String::isNotBlank) ?: path,
                            threads = members,
                        ),
                    )
                }
            }
        }
    }

    /** First unpinned entry after the leading pinned ones; null when only one kind is listed. */
    fun pinnedGapEntryId(entries: List<HomeThreadListEntry>): String? =
        entries.firstOrNull { !it.isPinned }?.id?.takeIf { entries.first().isPinned }

    fun filter(
        items: List<HostPresentation.UnifiedThreadItem>,
        query: String,
        projectIds: Set<String>,
    ): List<HostPresentation.UnifiedThreadItem> {
        val normalized = query.trim()
        return items.filter { item ->
            (projectIds.isEmpty() || projectIdentity(item) in projectIds) &&
                (
                    normalized.isEmpty() ||
                        item.thread.title.contains(normalized, ignoreCase = true) ||
                        item.project.name.contains(normalized, ignoreCase = true) ||
                        item.hostName.contains(normalized, ignoreCase = true) ||
                        item.thread.worktreeBranch?.contains(normalized, ignoreCase = true) == true
                    )
        }
    }

    fun projectIdentity(item: HostPresentation.UnifiedThreadItem): String =
        HomeProjectFilterPresentation.projectIdentity(item.connectionId, item.project.id)

    fun launchDefaults(
        project: RemoteProject,
        threads: List<HostPresentation.UnifiedThreadItem>,
    ): HomeThreadLaunchDefaults? {
        project.lastDraftConfig?.let { draft ->
            return HomeThreadLaunchDefaults(
                agentKind = canonicalHomeQuickComposeKind(draft.agentKind),
                agentInstanceId = null,
                config = ThreadConfig(
                    model = draft.model.ifBlank { "default" },
                    runtimeVariant = draft.runtimeVariant ?: "sdk".takeIf { canonicalHomeQuickComposeKind(draft.agentKind) != draft.agentKind },
                    effort = draft.effort,
                    contextSize = draft.contextSize,
                    fast = draft.fast,
                    thinking = draft.thinking,
                    mode = draft.mode,
                    approvalPolicy = draft.approvalPolicy,
                    approvalsReviewer = draft.approvalsReviewer,
                    sandboxMode = draft.sandboxMode,
                    browserMcp = draft.browserMcp,
                    crossagentMcp = draft.crossagentMcp,
                    computerUse = draft.computerUse,
                    chromeMcp = draft.chromeMcp,
                    executionEnvironment = draft.executionEnvironment,
                    crew = draft.crew,
                ),
            )
        }
        val latest = threads
            .asSequence()
            .map { it.thread }
            .filter { it.projectId == project.id }
            .maxByOrNull { it.updatedAt }
            ?: return null
        // Workflow mode is a per-draft choice: a new thread never inherits it.
        val kind = canonicalHomeQuickComposeKind(latest.agentKind)
        val sdk = kind != latest.agentKind ||
            latest.sessionRef?.providerSessionId?.startsWith("sdk:") == true
        return HomeThreadLaunchDefaults(
            kind,
            latest.agentInstanceId,
            latest.config.copy(
                workflows = null,
                approvalPolicy = null,
                approvalsReviewer = null,
                sandboxMode = null,
                runtimeVariant = if (sdk) "sdk" else latest.config.runtimeVariant,
            ),
        )
    }
}
