package com.poracode.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.ClientConnectionId
import com.poracode.app.session.HostPresentation
import com.poracode.app.transport.RemoteApiClient
import com.poracode.app.transport.RemoteConversationSearchEntry
import com.poracode.app.transport.searchConversations
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSectionLabel
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.LocalPoracodeColorfulProjectBadges
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

internal enum class HomeSearchTab {
    All,
    Threads,
    Messages,
    Projects,
}

internal data class InlineMessageSearchState(
    val loading: Boolean = false,
    val failed: Boolean = false,
    val indexing: Boolean = false,
    val hits: List<RemoteConversationSearchEntry> = emptyList(),
)

@Composable
internal fun rememberInlineMessageSearch(
    query: String,
    enabled: Boolean,
    apiClientProvider: (suspend () -> RemoteApiClient?)?,
): InlineMessageSearchState {
    var state by remember { mutableStateOf(InlineMessageSearchState()) }
    LaunchedEffect(query, enabled, apiClientProvider) {
        val trimmed = query.trim()
        if (!enabled || apiClientProvider == null || trimmed.length < 2) {
            state = InlineMessageSearchState()
            return@LaunchedEffect
        }
        state = state.copy(loading = true, failed = false)
        delay(250L)
        try {
            val client = apiClientProvider()
            if (client == null) {
                state = InlineMessageSearchState()
            } else {
                val page = client.searchConversations(trimmed)
                state = InlineMessageSearchState(
                    loading = false,
                    failed = false,
                    indexing = page.indexing,
                    hits = page.entries,
                )
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            state = InlineMessageSearchState(loading = false, failed = true)
        }
    }
    return state
}

private val LightProjectBadgePalette = listOf(
    Color(0xFF2563EB),
    Color(0xFF0D9488),
    Color(0xFFD97706),
    Color(0xFF7C3AED),
    Color(0xFFDB2777),
    Color(0xFF059669),
    Color(0xFFDC2626),
    Color(0xFF4F46E5),
)

private val DarkProjectBadgePalette = listOf(
    Color(0xFF60A5FA),
    Color(0xFF2DD4BF),
    Color(0xFFFBBF24),
    Color(0xFFA78BFA),
    Color(0xFFF472B6),
    Color(0xFF34D399),
    Color(0xFFF87171),
    Color(0xFF818CF8),
)

internal fun homeProjectBadgeColor(projectName: String, isDark: Boolean): Color {
    val palette = if (isDark) DarkProjectBadgePalette else LightProjectBadgePalette
    val index = Math.floorMod(projectName.lowercase().hashCode(), palette.size)
    return palette[index]
}

@Composable
internal fun HomeProjectBadgeIcon(
    projectName: String,
    modifier: Modifier = Modifier,
    icon: ImageVector = PoracodeIcons.Folder,
    iconSize: Dp = 15.dp,
) {
    val colors = PoracodeTheme.colors
    val colorful = LocalPoracodeColorfulProjectBadges.current
    val tint = if (colorful) homeProjectBadgeColor(projectName, colors.isDark) else colors.muted
    Icon(
        imageVector = icon,
        contentDescription = null,
        modifier = modifier.size(iconSize),
        tint = tint,
    )
}

@Composable
internal fun HomeProjectBadgeDot(
    projectName: String,
    modifier: Modifier = Modifier,
) {
    if (!LocalPoracodeColorfulProjectBadges.current) return
    val tint = homeProjectBadgeColor(projectName, PoracodeTheme.colors.isDark)
    Box(
        modifier = modifier
            .size(6.dp)
            .clip(CircleShape)
            .background(tint),
    )
}

internal fun filterHomeSearchProjects(
    options: List<HomeProjectFilterOption>,
    query: String,
): List<HomeProjectFilterOption> {
    val normalized = query.trim()
    if (normalized.isEmpty()) return emptyList()
    return options.filter { option ->
        option.project.name.contains(normalized, ignoreCase = true) ||
            option.hostName.contains(normalized, ignoreCase = true)
    }
}

internal fun LazyListScope.homeSearchSupplementaryItems(
    searchTab: HomeSearchTab,
    onSelectSearchTab: (HomeSearchTab) -> Unit,
    matchingProjects: List<HomeProjectFilterOption>,
    canSearchMessages: Boolean,
    messageSearchState: InlineMessageSearchState,
    selectedConnectionId: ClientConnectionId?,
    hasMatchingThreads: Boolean,
    onOpenProject: (HomeProjectFilterOption) -> Unit,
    onOpenMessageThread: (String) -> Unit,
    onOpenFullTextSearch: () -> Unit,
) {
    item(key = "search-category-tabs", contentType = "search-tabs") {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            HomeSearchTab.entries.forEach { tab ->
                val labelRes = when (tab) {
                    HomeSearchTab.All -> R.string.home_search_tab_all
                    HomeSearchTab.Threads -> R.string.home_search_tab_threads
                    HomeSearchTab.Messages -> R.string.home_search_tab_messages
                    HomeSearchTab.Projects -> R.string.home_search_tab_projects
                }
                PoracodeTagChip(
                    text = stringResource(labelRes),
                    selected = searchTab == tab,
                    onClick = { onSelectSearchTab(tab) },
                )
            }
        }
    }

    val showProjects = searchTab == HomeSearchTab.All || searchTab == HomeSearchTab.Projects
    val showMessages = canSearchMessages && (searchTab == HomeSearchTab.All || searchTab == HomeSearchTab.Messages)
    val showThreads = searchTab == HomeSearchTab.All || searchTab == HomeSearchTab.Threads

    if (showProjects && matchingProjects.isNotEmpty()) {
        item(key = "search-projects-header", contentType = "section-header") {
            PoracodeSectionLabel(
                text = stringResource(R.string.home_search_projects_section),
                modifier = Modifier.padding(top = 4.dp, bottom = 2.dp),
            )
        }
        items(
            items = matchingProjects,
            key = { "search-project:${it.id}" },
            contentType = { "search-project" },
        ) { option ->
            val colors = PoracodeTheme.colors
            PoracodeListRow(
                onClick = { onOpenProject(option) },
            ) {
                HomeProjectBadgeIcon(
                    projectName = option.project.name,
                    icon = PoracodeIcons.FolderSearch,
                    iconSize = 16.dp,
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = option.project.name,
                        style = MaterialTheme.typography.labelLarge,
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "${option.hostName} · " + pluralStringResource(
                            R.plurals.home_thread_count,
                            option.threadCount,
                            option.threadCount,
                        ),
                        style = PoracodeTextStyles.rowMeta,
                        color = colors.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }

    if (showMessages) {
        val visibleHits = if (searchTab == HomeSearchTab.All) {
            messageSearchState.hits.take(5)
        } else {
            messageSearchState.hits
        }
        if (visibleHits.isNotEmpty() || messageSearchState.loading || messageSearchState.failed || searchTab == HomeSearchTab.Messages) {
            item(key = "search-messages-header", contentType = "section-header") {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PoracodeSectionLabel(
                        text = stringResource(R.string.home_search_tab_messages),
                        modifier = Modifier.weight(1f),
                    )
                    if (messageSearchState.loading) {
                        CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp)
                    }
                }
            }
        }
        if (messageSearchState.indexing) {
            item(key = "search-messages-indexing", contentType = "search-status") {
                Text(
                    text = stringResource(R.string.conversation_search_indexing),
                    style = PoracodeTextStyles.rowDescription,
                    color = PoracodeTheme.colors.muted,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
                )
            }
        }
        if (messageSearchState.failed) {
            item(key = "search-messages-failed", contentType = "search-status") {
                Text(
                    text = stringResource(R.string.conversation_search_failed),
                    style = PoracodeTextStyles.rowDescription,
                    color = PoracodeTheme.colors.danger,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
                )
            }
        }
        itemsIndexed(
            items = visibleHits,
            key = { index, hit -> "search-msg:${hit.threadId}:${hit.itemId}:$index" },
            contentType = { _, _ -> "search-message" },
        ) { _, hit ->
            val colors = PoracodeTheme.colors
            val targetId = HostPresentation.presentedId(selectedConnectionId, hit.threadId) ?: hit.threadId
            PoracodeCard(
                modifier = Modifier.clickable(role = Role.Button) { onOpenMessageThread(targetId) },
            ) {
                Text(
                    text = hit.title.ifBlank { hit.projectName },
                    style = PoracodeTextStyles.rowTitle,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = hit.excerpt,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.muted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (searchTab == HomeSearchTab.All && messageSearchState.hits.size > 5 ||
            (searchTab == HomeSearchTab.Messages && !messageSearchState.loading && visibleHits.isEmpty())
        ) {
            item(key = "search-messages-action", contentType = "search-action") {
                val colors = PoracodeTheme.colors
                PoracodeListRow(onClick = onOpenFullTextSearch) {
                    Icon(
                        imageVector = PoracodeIcons.Search,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = colors.muted,
                    )
                    Text(
                        text = stringResource(R.string.home_search_messages_action),
                        style = MaterialTheme.typography.labelLarge,
                        color = colors.foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Icon(
                        imageVector = PoracodeIcons.KeyboardArrowRight,
                        contentDescription = null,
                        modifier = Modifier.size(14.dp),
                        tint = colors.muted,
                    )
                }
            }
        }
    }

    if (showThreads && hasMatchingThreads && (matchingProjects.isNotEmpty() || showMessages)) {
        item(key = "search-threads-header", contentType = "section-header") {
            PoracodeSectionLabel(
                text = stringResource(R.string.home_search_threads_section),
                modifier = Modifier.padding(top = 6.dp, bottom = 2.dp),
            )
        }
    }
}
