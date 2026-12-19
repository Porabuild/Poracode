package com.poracode.app.ui.home

import com.poracode.app.model.ClientConnectionId
import com.poracode.app.model.HOME_PROJECT_ID
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteProject
import com.poracode.app.storage.HomeWorkspace
import com.poracode.app.storage.HomeWorkspaceState
import com.poracode.app.ui.homenews.HomeNewsParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeSearchAndBadgeTest {
    private val connectionA = ClientConnectionId("10000000-0000-4000-8000-000000000001")
    private val connectionB = ClientConnectionId("20000000-0000-4000-8000-000000000002")

    private fun option(
        connectionId: ClientConnectionId,
        id: String,
        name: String,
        hostName: String,
    ) = HomeProjectFilterOption(
        id = HomeProjectFilterPresentation.projectIdentity(connectionId, id),
        connectionId = connectionId,
        project = RemoteProject(
            id = id,
            name = name,
            location = PosixProjectLocation("/workspace/$id"),
            createdAt = "2026-01-01T00:00:00Z",
        ),
        hostName = hostName,
        threadCount = 2,
    )

    @Test
    fun filterHomeSearchProjectsMatchesByNameOrHostCaseInsensitively() {
        val options = listOf(
            option(connectionA, "poracode", "Poracode", "Studio Mac"),
            option(connectionB, "infra", "Infra Core", "Linux Box"),
        )
        assertTrue(filterHomeSearchProjects(options, "   ").isEmpty())
        assertEquals(
            listOf("Poracode"),
            filterHomeSearchProjects(options, "pora").map { it.project.name },
        )
        assertEquals(
            listOf("Infra Core"),
            filterHomeSearchProjects(options, "LINUX").map { it.project.name },
        )
    }

    @Test
    fun homeProjectBadgeColorIsDeterministicAndThemeAware() {
        val lightA = homeProjectBadgeColor("Poracode", isDark = false)
        val lightCaseInsensitive = homeProjectBadgeColor("poracode", isDark = false)
        val darkA = homeProjectBadgeColor("Poracode", isDark = true)
        assertEquals(lightA, lightCaseInsensitive)
        assertNotEquals(lightA, darkA)
    }

    @Test
    fun homeNewsParserOnlyAllowsHttpsUrls() {
        assertTrue(HomeNewsParser.isAllowedUrl("https://poracode.dev/changelog"))
        assertFalse(HomeNewsParser.isAllowedUrl("http://localhost:3000/news"))
        assertFalse(HomeNewsParser.isAllowedUrl("javascript:alert(1)"))
        assertFalse(HomeNewsParser.isAllowedUrl("file:///etc/passwd"))
        assertFalse(HomeNewsParser.isAllowedUrl(""))
    }

    @Test
    fun groupProjectsByWorkspaceSeparatesAssignedProjectsAndOmitsHomeScope() {
        val work = HomeWorkspace(id = "work", name = "Work", icon = "briefcase")
        val side = HomeWorkspace(id = "side", name = "Side", icon = "rocket")
        val projA = option(connectionA, "poracode", "Poracode", "Studio Mac")
        val projB = option(connectionB, "hobby", "Hobby", "Linux Box")
        val homeScope = option(connectionA, HOME_PROJECT_ID, "Home", "Studio Mac")
        val state = HomeWorkspaceState(
            workspaces = listOf(work, side),
            activeWorkspaceId = "work",
            projectWorkspaceIds = mapOf(
                HomeWorkspaceState.projectKey(connectionA, "poracode") to "work",
                HomeWorkspaceState.projectKey(connectionB, "hobby") to "side",
            ),
        )
        val grouped = groupProjectsByWorkspace(listOf(projA, projB, homeScope), state)
        assertEquals(listOf("work", "side"), grouped.map { it.first?.id })
        assertEquals(listOf("Poracode"), grouped[0].second.map { it.project.name })
        assertEquals(listOf("Hobby"), grouped[1].second.map { it.project.name })
    }

    @Test
    fun homeUiStateCloseSearchResetsTabAndQuery() {
        val ui = HomeUiState(
            searchVisible = true,
            searchText = "refactor",
            searchTab = HomeSearchTab.Messages,
        )
        ui.closeSearch()
        assertFalse(ui.searchVisible)
        assertEquals("", ui.searchText)
        assertEquals(HomeSearchTab.All, ui.searchTab)
    }
}
