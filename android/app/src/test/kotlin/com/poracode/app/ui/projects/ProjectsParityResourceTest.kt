package com.poracode.app.ui.projects

import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteGitPrSummary
import com.poracode.app.model.RemoteProject
import com.poracode.app.ui.projects.workspace.MergeConflictChoice
import com.poracode.app.ui.projects.workspace.ProjectGithubHostState
import com.poracode.app.ui.projects.workspace.ProjectGithubSection
import com.poracode.app.ui.projects.workspace.PullRequestListFilter
import com.poracode.app.ui.projects.workspace.PullRequestRow
import com.poracode.app.ui.projects.workspace.WorkflowRow
import com.poracode.app.ui.projects.workspace.appendOpenFileTab
import com.poracode.app.ui.projects.workspace.defaultPrTitleFromBranch
import com.poracode.app.ui.projects.workspace.filterPullRequestRows
import com.poracode.app.ui.projects.workspace.isImagePath
import com.poracode.app.ui.projects.workspace.isMarkdownPath
import com.poracode.app.ui.projects.workspace.isSafeExternalUri
import com.poracode.app.ui.projects.workspace.orderWorkflowsWithPins
import com.poracode.app.ui.projects.workspace.removeOpenFileTab
import com.poracode.app.ui.projects.workspace.resolveAllConflictHunks
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectsParityResourceTest {
    @Test
    fun projectsParityResourcesAreCompleteInEverySupportedLocale() {
        val root = projectFile("app/src/main/res")
        val sourceFile = root.resolve("values/projects_parity.xml")
        val source = names(sourceFile)
        val sourceValues = values(sourceFile)
        assertTrue("projects_parity.xml unexpectedly incomplete", source.size >= 25)
        val locales = listOf(
            "de", "es", "fr", "ja", "ko", "pl", "pt-rBR", "ru", "tr", "uk", "vi", "zh-rCN",
        )
        locales.forEach { locale ->
            val file = root.resolve("values-$locale/projects_parity.xml")
            assertTrue("Missing $locale projects_parity.xml", file.isFile)
            assertEquals("Key mismatch in $locale projects_parity.xml", source, names(file))
            val text = file.readText()
            assertFalse("Empty translation in $locale projects_parity.xml", EMPTY.containsMatchIn(text))
            val translatedValues = values(file)
            val translatedCount = source.count { name -> translatedValues[name] != sourceValues[name] }
            assertTrue(
                "projects_parity.xml is mostly untranslated in $locale",
                translatedCount >= source.size - LANGUAGE_INVARIANT_LIMIT,
            )
            PLACEHOLDERS.forEach { (name, expected) ->
                val value = translatedValues[name].orEmpty()
                expected.forEach { placeholder ->
                    assertTrue("Missing $placeholder in $locale/$name", placeholder in value)
                }
            }
        }
    }

    @Test
    fun externalUriValidationAllowsOnlyHttpAndHttpsWithHost() {
        assertTrue(isSafeExternalUri("https://github.com/org/repo/pull/42"))
        assertTrue(isSafeExternalUri("http://localhost:8080/checks"))
        assertFalse(isSafeExternalUri(null))
        assertFalse(isSafeExternalUri(""))
        assertFalse(isSafeExternalUri("   "))
        assertFalse(isSafeExternalUri("javascript:alert(1)"))
        assertFalse(isSafeExternalUri("file:///etc/passwd"))
        assertFalse(isSafeExternalUri("https:///no-host"))
        assertFalse(isSafeExternalUri("not a url"))
    }

    @Test
    fun githubHostStatePopsPrFileBeforePrDetailAndActionsDetail() {
        val state = ProjectGithubHostState(
            initialSection = ProjectGithubSection.PullRequests,
            initialPullRequestNumber = null,
        )
        assertFalse(state.hasCompactSelection)
        assertFalse(state.popCompactSelection())

        state.selectPullRequest(42L, null)
        state.openPrFile = "src/Main.kt"
        assertTrue(state.hasCompactSelection)

        assertTrue(state.popCompactSelection())
        assertEquals("", state.openPrFile)
        assertEquals(42L, state.selectedPrNumber)

        assertTrue(state.popCompactSelection())
        assertEquals(0L, state.selectedPrNumber)
        assertFalse(state.hasCompactSelection)
        assertFalse(state.popCompactSelection())

        state.section = ProjectGithubSection.Actions
        state.selectedWorkflowId = 7L
        assertTrue(state.hasCompactSelection)
        assertTrue(state.popCompactSelection())
        assertEquals(0L, state.selectedWorkflowId)
        assertFalse(state.hasCompactSelection)
    }

    @Test
    fun editorTabsAppendAndClosePredictably() {
        var tabs = appendOpenFileTab(emptyList(), "a.kt")
        tabs = appendOpenFileTab(tabs, "b.kt")
        tabs = appendOpenFileTab(tabs, "a.kt")
        assertEquals(listOf("a.kt", "b.kt"), tabs)

        val (afterCloseActive, nextActive) = removeOpenFileTab(tabs, "b.kt", "b.kt")
        assertEquals(listOf("a.kt"), afterCloseActive)
        assertEquals("a.kt", nextActive)

        val (afterCloseLast, noActive) = removeOpenFileTab(afterCloseActive, "a.kt", "a.kt")
        assertTrue(afterCloseLast.isEmpty())
        assertNull(noActive)
    }

    @Test
    fun filePreviewPathMatchersCoverMarkdownAndImages() {
        assertTrue(isMarkdownPath("docs/README.md"))
        assertTrue(isMarkdownPath("docs/guide.MDX"))
        assertFalse(isMarkdownPath("src/Main.kt"))
        assertTrue(isImagePath("assets/logo.png"))
        assertTrue(isImagePath("assets/photo.JPEG"))
        assertFalse(isImagePath("assets/archive.zip"))
    }

    @Test
    fun conflictResolverResolvesAllHunksAndBuildsPrTitle() {
        val conflicted = "top\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\nbottom\n"
        val (current, count1) = resolveAllConflictHunks(conflicted, MergeConflictChoice.Current)
        assertEquals(1, count1)
        assertEquals("top\nours\nbottom\n", current)

        val (both, count2) = resolveAllConflictHunks(conflicted, MergeConflictChoice.Both)
        assertEquals(1, count2)
        assertEquals("top\nours\ntheirs\nbottom\n", both)

        assertEquals("Add dark theme", defaultPrTitleFromBranch("feat/add-dark_theme"))
    }

    @Test
    fun pullRequestFiltersWorkflowPinsAndCrossProjectHubFilterCleanly() {
        val rows = listOf(
            PullRequestRow(1, "Fix login", "fix/login", "open", isDraft = false),
            PullRequestRow(2, "WIP sync", "feat/sync", "open", isDraft = true),
            PullRequestRow(3, "Ship v2", "release/v2", "merged"),
            PullRequestRow(4, "Old spike", "spike/old", "closed"),
            PullRequestRow(5, "Queued fix", "fix/queued", "open", isDraft = false, isInMergeQueue = true),
        )
        assertEquals(listOf(1L, 5L), filterPullRequestRows(rows, PullRequestListFilter.Open, "").map { it.number })
        assertEquals(listOf(5L), filterPullRequestRows(rows, PullRequestListFilter.Queued, "").map { it.number })
        assertEquals(listOf(2L), filterPullRequestRows(rows, PullRequestListFilter.Draft, "").map { it.number })
        assertEquals(listOf(3L), filterPullRequestRows(rows, PullRequestListFilter.Merged, "").map { it.number })
        assertEquals(listOf(4L), filterPullRequestRows(rows, PullRequestListFilter.Closed, "").map { it.number })
        assertEquals(listOf(1L), filterPullRequestRows(rows, PullRequestListFilter.All, "login").map { it.number })

        val workflows = listOf(WorkflowRow(1, "CI"), WorkflowRow(2, "Release"), WorkflowRow(3, "Nightly"))
        assertEquals(listOf(3L, 1L, 2L), orderWorkflowsWithPins(workflows, setOf(3L)).map { it.id })

        val project = RemoteProject(
            id = "p1",
            name = "App",
            location = PosixProjectLocation("/repo"),
            createdAt = "2026-01-01T00:00:00Z",
        )
        val hubRows = listOf(
            CrossProjectPrRow("c1", project, "feat/a", RemoteGitPrSummary(10, "OPEN", "Alpha", "", false, "SUCCESS"), reviewRequested = true),
            CrossProjectPrRow("c1", project, "feat/b", RemoteGitPrSummary(11, "OPEN", "Beta", "", true, null), reviewRequested = false),
        )
        assertEquals(
            listOf(10),
            filterCrossProjectPrRows(hubRows, CrossProjectPrCategory.ReviewRequested, null, "").map { it.pr.number },
        )
        assertEquals(
            listOf(11),
            filterCrossProjectPrRows(hubRows, CrossProjectPrCategory.Draft, "p1", "beta").map { it.pr.number },
        )
        assertEquals(
            "develop",
            parseProjectWorktreeBaseBranch("""{"projects":[{"id":"p1","worktreeBaseBranch":"develop"}]}""", "p1"),
        )
        assertNull(parseProjectWorktreeBaseBranch("""{"projects":[{"id":"p1"}]}""", "p1"))
    }

    private fun names(file: File): Set<String> = STRING.findAll(file.readText())
        .map { it.groupValues[1] }
        .toSet()

    private fun values(file: File): Map<String, String> = STRING.findAll(file.readText())
        .associate { it.groupValues[1] to it.groupValues[2] }

    private fun projectFile(path: String): File {
        var cursor: File? = File(".").absoluteFile
        while (cursor != null) {
            if (cursor.resolve("settings.gradle.kts").isFile && cursor.resolve("app").isDirectory) {
                return cursor.resolve(path)
            }
            cursor = cursor.parentFile
        }
        error("Cannot locate Android root for $path")
    }

    companion object {
        private val STRING = Regex("""<string\s+name="([^"]+)"[^>]*>(.*?)</string>""")
        private val EMPTY = Regex("""<string\s+name="[^"]+"\s*>\s*</string>""")
        private const val LANGUAGE_INVARIANT_LIMIT = 5
        private val PLACEHOLDERS = mapOf(
            "workspace_conflicts_count" to listOf("%1\$d"),
            "workspace_line_indicator" to listOf("%1\$d"),
            "workspace_git_merge_source_hint" to listOf("%1\$s"),
            "session_import_batch_action" to listOf("%1\$d"),
            "workspace_diff_comment_title" to listOf("%1\$d"),
        )
    }
}
