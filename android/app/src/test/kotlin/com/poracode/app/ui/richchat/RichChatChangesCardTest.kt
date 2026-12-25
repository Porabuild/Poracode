package com.poracode.app.ui.richchat

import com.poracode.app.model.RemoteThreadPullRequestLink
import org.junit.Assert.assertEquals
import org.junit.Test

class RichChatChangesCardTest {
    private fun link(
        projectId: String = "p1",
        state: String? = "open",
        isDraft: Boolean? = false,
        isInMergeQueue: Boolean? = false,
        mergeStateStatus: String? = null,
    ) = RemoteThreadPullRequestLink(
        projectId = projectId,
        repository = "owner/repo",
        number = 1861,
        url = "https://github.com/owner/repo/pull/1861",
        source = "branch",
        title = "PR",
        state = state,
        isDraft = isDraft,
        isInMergeQueue = isInMergeQueue,
        mergeStateStatus = mergeStateStatus,
        linkedAt = "2026-10-19T00:00:00Z",
        updatedAt = "2026-10-19T00:00:00Z",
    )

    @Test
    fun availableActionsMatchPullRequestStateAndProjectScope() {
        assertEquals(
            listOf(RichChatPullRequestAction.MarkReady, RichChatPullRequestAction.Close),
            availableRichChatPullRequestActions(link(state = "draft", isDraft = true), "p1"),
        )
        assertEquals(
            listOf(RichChatPullRequestAction.UpdateBranch, RichChatPullRequestAction.Close),
            availableRichChatPullRequestActions(
                link(state = "open", isDraft = false, mergeStateStatus = "BEHIND"),
                "p1",
            ),
        )
        assertEquals(
            listOf(RichChatPullRequestAction.Close),
            availableRichChatPullRequestActions(
                link(state = "open", isDraft = false, isInMergeQueue = true, mergeStateStatus = "BEHIND"),
                "p1",
            ),
        )
        assertEquals(
            listOf(RichChatPullRequestAction.Reopen),
            availableRichChatPullRequestActions(link(state = "closed"), "p1"),
        )
        assertEquals(
            emptyList<RichChatPullRequestAction>(),
            availableRichChatPullRequestActions(link(state = "merged"), "p1"),
        )
        assertEquals(
            listOf(RichChatPullRequestAction.Reopen),
            availableRichChatPullRequestActions(link(state = "closed", isDraft = true), "p1"),
        )
        assertEquals(
            emptyList<RichChatPullRequestAction>(),
            availableRichChatPullRequestActions(link(state = "draft", isDraft = true), null),
        )
        assertEquals(
            emptyList<RichChatPullRequestAction>(),
            availableRichChatPullRequestActions(link(projectId = "other", state = "draft", isDraft = true), "p1"),
        )
    }
}
