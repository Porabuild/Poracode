package com.poracode.app

import android.view.WindowManager
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.GitFileChange
import com.poracode.app.model.GitStatusResult
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.ProjectIdentity
import com.poracode.app.model.ProjectWorkspaceTarget
import com.poracode.app.model.repositories.AddRepositoryRequest
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.RepositoryBranch
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryLayout
import com.poracode.app.model.repositories.RepositoryState
import com.poracode.app.model.repositories.RepositoryWorktreeMode
import com.poracode.app.model.repositories.ThreadRepositoryScope
import com.poracode.app.model.repositories.WorktreeRemovalRepository
import com.poracode.app.model.repositories.WorktreeRepository
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.session.projects.ProjectWorkspaceGateway
import com.poracode.app.session.repositories.RepositoriesGateway
import com.poracode.app.session.repositories.RepositoriesStore
import com.poracode.app.session.repositories.RepositoryChoices
import com.poracode.app.session.repositories.RepositoryMove
import com.poracode.app.session.repositories.RepositoryReview
import com.poracode.app.session.repositories.WorktreeRemovalFindings
import com.poracode.app.session.repositories.WorktreeRemovalState
import com.poracode.app.ui.home.HomeQuickComposeRepositoryRow
import com.poracode.app.ui.home.rememberHomeComposerRepositories
import com.poracode.app.ui.projects.workspace.ProjectRepositoryReview
import com.poracode.app.ui.projects.workspace.RepositoryReviewPane
import com.poracode.app.ui.repositories.AddRepositoryRequestContent
import com.poracode.app.ui.repositories.LocalRepositories
import com.poracode.app.ui.repositories.ProjectRepositoriesSettings
import com.poracode.app.ui.repositories.RepositoriesAccess
import com.poracode.app.ui.repositories.RepositoryMoveSheet
import com.poracode.app.ui.repositories.RepositoryPickerConfiguration
import com.poracode.app.ui.repositories.RepositoryPickerSheet
import com.poracode.app.ui.repositories.RepositoryRemovalDialog
import com.poracode.app.ui.theme.PoracodeTheme
import java.io.FileInputStream
import java.lang.reflect.Proxy
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The repository screens at the font scale of the device. Nothing may cover the bottom
 * action, and the last row must stay reachable. Set `font_scale` to 2.0 for large text.
 */
@RunWith(AndroidJUnit4::class)
class RepositoryScreensInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val connection = ClientConnectionId("10000000-0000-4000-8000-000000000001")
    private val session = MutableStateFlow<ProjectHostLease?>(
        ProjectHostLease(connection, 1, setOf("session:read", "session:operate", "projects:manage"), true, true),
    )
    private val list = ProjectRepositories(
        PROJECT,
        RepositoryLayout.Folder,
        listOf(
            repository("api"),
            repository("web-app"),
            repository("design-tokens", base = "release/2.0"),
            repository("mobile"),
            repository("docs"),
            repository("infrastructure-and-deployment"),
            repository("vendor-widgets", state = RepositoryState.NotDownloaded),
        ),
        lastSelection = listOf("api", "web-app", "design-tokens"),
    )
    /** The project folder's own repository with the others added beside it. */
    private val peers = list.copy(
        layout = RepositoryLayout.Superproject,
        repositories = listOf(repository("").copy(name = "acme-workspace", source = "root")) +
            list.repositories.map { it.copy(source = "added") },
    )
    private val repositories = fake<RepositoriesGateway> { name, _ ->
        if (name == "branches") branches else list
    }
    private val workspace = fake<ProjectWorkspaceGateway> { _, arguments ->
        val path = arguments.filterIsInstance<ProjectWorkspaceTarget>().first().location.path
        when {
            path.endsWith("api") -> status("feature", listOf(change("src/routes/login.ts")), listOf(change("README.md")))
            path.endsWith("web-app") -> status("main", emptyList(), listOf(change("src/pages/Login.tsx")))
            else -> status("feature", emptyList(), emptyList())
        }
    }
    private val store = RepositoriesStore(session, repositories, scope)
    private val review = RepositoryReview(ProjectIdentity(connection, PROJECT), session, workspace, fake { _, _ -> Unit })
    private val access = RepositoriesAccess(store, MutableStateFlow(0)) { review }

    @After
    fun stop() = scope.cancel()

    @Test
    fun picker() = assertPicker(dark = false)

    @Test
    fun pickerDark() = assertPicker(dark = true)

    @Test
    fun move() {
        val move = RepositoryMove(true, store, connection, review, { _, _ -> true })
        show { RepositoryMoveSheet(move, "thread-1", list, {}, {}) }
        compose.waitUntil(TIMEOUT) { !move.state.value.isReading }
        capture("move")
        assertBottomAction()
    }

    @Test
    fun gitReview() {
        show {
            LaunchedEffect(Unit) {
                review.synchronize(ThreadRepositoryScope.worktree(listOf(checkout("api"), checkout("web-app"), checkout("docs"))))
                review.refresh()
            }
            val state by review.state.collectAsState()
            val target = ProjectWorkspaceTarget(ProjectIdentity(connection, PROJECT), PosixProjectLocation("/acme-workspace"))
            RepositoryReviewPane(
                ProjectRepositoryReview(access, target, "/worktrees/feature", review, state, allowsInit = false),
                canOperate = true, failure = null, bottomClearance = 24.dp,
            )
        }
        compose.waitUntil(TIMEOUT) { review.state.value.units.count { it.status != null } == 3 }
        compose.onNodeWithTag("repositories.review.filter").assertIsDisplayed()
        capture("git-review")
    }

    @Test
    fun settings() {
        show { ProjectRepositoriesSettings(access, connection, PROJECT, Modifier.padding(16.dp)) }
        compose.waitUntil(TIMEOUT) { store.list(PROJECT) != null }
        capture("settings")
    }

    @Test
    fun composerAndRequest() {
        show {
            Column(Modifier.padding(16.dp)) {
                AddRepositoryRequestContent(
                    AddRepositoryRequest("docs", "The login guide has to change too.", "allow", "deny"),
                    enabled = true,
                    onResolve = {},
                )
                val composer = rememberHomeComposerRepositories(connection, PROJECT)
                LaunchedEffect(composer.list) { composer.setMode(RepositoryWorktreeMode.Worktree) }
                HomeQuickComposeRepositoryRow(composer, canStart = true, {}, {})
            }
        }
        compose.waitUntil(TIMEOUT) { store.list(PROJECT) != null }
        compose.onNodeWithTag("repositories.composer").assertIsDisplayed()
        compose.onNodeWithTag("repositories.request.allow").assertIsDisplayed()
        capture("composer")
    }

    @Test
    fun removal() {
        val atRisk = listOf(
            WorktreeRemovalRepository("api", "api", uncommitted = 3, unpushed = 0),
            WorktreeRemovalRepository("web-app", "web-app", uncommitted = 0, unpushed = 2),
        )
        show {
            RepositoryRemovalDialog(
                WorktreeRemovalState(
                    PROJECT, "/worktrees/feature", isChecking = false,
                    findings = WorktreeRemovalFindings.Checked(atRisk),
                ),
                {}, {}, {},
            )
        }
        capture("removal")
    }

    private fun assertPicker(dark: Boolean) {
        val choices = RepositoryChoices { branches }
        show(dark) {
            RepositoryPickerSheet(choices, RepositoryPickerConfiguration(peers), { "Done" }, {}, {})
        }
        compose.waitUntil(TIMEOUT) { choices.state.value.branches.size >= 7 }
        compose.onNodeWithTag("repositories.row.api", useUnmergedTree = true).assertHeightIsAtLeast(48.dp)
        // Announced as a checked checkbox that is disabled; its branch can still change.
        compose.onNodeWithTag("repositories.row.acme-workspace").assertIsOn().assertIsNotEnabled()
        compose.onNodeWithTag("repositories.branch.acme-workspace").assertIsEnabled()
        capture(if (dark) "picker-dark" else "picker")
        assertBottomAction()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasTestTag("repositories.one-branch"))
        val last = compose.onNodeWithTag("repositories.one-branch").assertIsDisplayed()
        assertTrue("last row is under the button", last.bottom() <= confirm().top())
        if (!dark) capture("picker-end")
    }

    private fun confirm() = compose.onNodeWithTag("repositories.confirm")

    private fun assertBottomAction() {
        confirm().assertIsDisplayed().assertHeightIsAtLeast(44.dp)
        val content = compose.onNode(hasScrollToIndexAction())
        assertTrue("content reaches under the button", content.bottom() <= confirm().top())
        // The whole display: display metrics leave out the system bars the sheet is drawn behind.
        val screen = InstrumentationRegistry.getInstrumentation().targetContext
            .getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds.height()
        val bottom = confirm().bottom()
        assertTrue("button is cut off: $bottom of $screen", bottom <= screen)
    }

    private fun SemanticsNodeInteraction.top() = fetchSemanticsNode().boundsInWindow.top
    private fun SemanticsNodeInteraction.bottom() = fetchSemanticsNode().boundsInWindow.bottom

    private fun show(dark: Boolean = false, content: @Composable () -> Unit) = compose.setContent {
        PoracodeTheme(darkTheme = dark) {
            CompositionLocalProvider(LocalRepositories provides access) {
                Box(Modifier.fillMaxSize().background(PoracodeTheme.colors.background).systemBarsPadding()) { content() }
            }
        }
    }

    /** Shell-owned, so the file outlives the app data the orchestrator clears. */
    private fun capture(name: String) {
        compose.waitForIdle()
        Thread.sleep(SETTLE_MS)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val large = instrumentation.targetContext.resources.configuration.fontScale > 1.4f
        val file = "/data/local/tmp/poracode-repositories-$name${if (large) "-large-text" else ""}.png"
        instrumentation.uiAutomation.executeShellCommand("screencap -p $file").use {
            FileInputStream(it.fileDescriptor).use(FileInputStream::readBytes)
        }
    }

    private inline fun <reified T : Any> fake(crossinline answer: (String, List<Any?>) -> Any?): T =
        Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { _, method, arguments ->
            answer(method.name.substringBefore('-'), arguments.orEmpty().toList())
        } as T

    private fun repository(id: String, base: String? = null, state: RepositoryState = RepositoryState.Ready) =
        ProjectRepository(
            id, id, PosixProjectLocation("/acme-workspace/$id"),
            state = state, currentBranch = "main", baseBranch = base,
        )

    private fun checkout(id: String) = WorktreeRepository(
        repositoryId = id, name = id, location = PosixProjectLocation("/worktrees/feature/$id"),
        branch = "feature", currentBranch = if (id == "web-app") "main" else "feature",
    )

    private fun change(path: String) =
        GitFileChange(path = path, status = "modified", staged = false, insertions = 12, deletions = 3)

    private fun status(branch: String, staged: List<GitFileChange>, unstaged: List<GitFileChange>) = GitStatusResult(
        isRepo = true, branch = branch, tracking = "", hasRemote = true, ahead = 0, behind = 0,
        staged = staged.map { it.copy(staged = true) }, unstaged = unstaged,
        totalInsertions = 0, totalDeletions = 0,
    )

    private companion object {
        const val PROJECT = "project-1"
        const val TIMEOUT = 10_000L
        const val SETTLE_MS = 700L
        val branches = RepositoryBranchList(
            branches = listOf(
                RepositoryBranch("main", current = true),
                RepositoryBranch("main", isRemote = true, remote = "origin"),
                RepositoryBranch("release/2.0", isRemote = true, remote = "origin"),
            ),
            current = "main",
        )
    }
}
