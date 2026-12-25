package com.poracode.app.session.replay

import com.poracode.app.model.GitStateJsonAdapter
import com.poracode.app.model.GitStateSnapshot
import com.poracode.app.model.GitSummaryTargetKey
import com.poracode.app.model.RemoteGitSummary

/**
 * Memoized decode of `gitState` targets into the per-target Git summary index.
 * The replay cache swaps the snapshot object only on a real change, so a
 * reference check rebuilds the index exactly once per gitState revision and
 * keeps JSON decoding off the composition path.
 */
class GitSummaryIndexCache {
    private data class SnapshotIndex(
        val source: GitStateSnapshot,
        val index: Map<GitSummaryTargetKey, RemoteGitSummary>,
        val remoteUrls: Map<String, String>,
    )

    @Volatile
    private var cached: SnapshotIndex? = null

    fun indexFor(snapshot: GitStateSnapshot): Map<GitSummaryTargetKey, RemoteGitSummary> =
        snapshotIndexFor(snapshot).index

    fun remoteUrlsFor(snapshot: GitStateSnapshot): Map<String, String> =
        snapshotIndexFor(snapshot).remoteUrls

    private fun snapshotIndexFor(snapshot: GitStateSnapshot): SnapshotIndex {
        cached?.let { current ->
            if (current.source === snapshot) return current
        }
        return synchronized(this) {
            cached?.let { current ->
                if (current.source === snapshot) return@synchronized current
            }
            SnapshotIndex(
                source = snapshot,
                index = GitStateJsonAdapter.decodeTargetSummaries(snapshot),
                remoteUrls = GitStateJsonAdapter.decodeProjectRemoteUrls(snapshot),
            ).also { cached = it }
        }
    }
}
