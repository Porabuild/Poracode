package com.poracode.app.ui.repositories

import com.poracode.app.chat.RichCheckpointChangedFile
import com.poracode.app.model.repositories.RepositoryChangedFiles
import com.poracode.app.model.repositories.RepositoryRewind
import com.poracode.app.model.repositories.WorktreeRemovalRepository
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RepositoryTextTest {
    @Test
    fun removalLineSaysWhenTheFolderStays() {
        val removed = WorktreeRemovalRepository("web-app", "web-app", uncommitted = 0, unpushed = 2)
        fun line(repository: WorktreeRemovalRepository) =
            RepositoryText.removalLine(repository, risk = "2 commits", folderStays = "Folder stays")
        assertEquals("web-app: 2 commits", line(removed))
        assertEquals("web-app: 2 commits · Folder stays", line(removed.copy(kept = true)))
        assertEquals("web-app: Folder stays", RepositoryText.removalLine(removed.copy(unpushed = 0, kept = true), risk = "", folderStays = "Folder stays"))
    }

    @Test
    fun rewindNamesWhatItLeavesAlone() {
        val api = RepositoryChangedFiles("api", "api", listOf(RichCheckpointChangedFile("a", null, "modified")))
        fun text(restored: List<RepositoryChangedFiles>, untouched: List<String>) = RepositoryText.rewind(
            RepositoryRewind(restored, untouched),
            summary = "Files go back",
            changedFiles = { "$it file" },
            untouched = { "Left: $it" },
        )
        assertNull(text(emptyList(), emptyList()))
        assertEquals("Files go back\napi: 1 file", text(listOf(api), emptyList()))
        assertEquals("Files go back\napi: 1 file\nLeft: docs", text(listOf(api), listOf("docs")))
        assertEquals("Left: docs, web-app", text(emptyList(), listOf("docs", "web-app")))
    }
}
