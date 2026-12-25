package com.poracode.app.ui.repositories

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.repositories.RepositoryBranch
import com.poracode.app.model.repositories.RepositoryBranchRef
import com.poracode.app.session.repositories.RepositoryBranches
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun ColumnScope.RepositoryBranchList(
    title: String,
    branches: RepositoryBranches?,
    selected: String,
    onBack: () -> Unit,
    onSelect: (String) -> Unit,
    onRetry: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    RepositorySheetHeader(title, onBack)
    val list = branches?.list
    LazyColumn(
        Modifier.weight(1f, fill = false).fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
    ) {
        item("search") {
            RepositorySearchField(query, { query = it }, stringResource(R.string.repositories_search_branches))
        }
        when {
            list != null -> {
                val local = list.branches.filter { !it.isRemote }
                val names = local.mapTo(HashSet()) { it.name }
                // A branch that also exists here is listed once.
                val remote = list.branches.filter { it.isRemote && it.name !in names }
                branchSection(R.string.repositories_local, local, query, selected, onSelect)
                branchSection(R.string.repositories_remote, remote, query, selected, onSelect)
            }
            branches?.hasReadError == true -> item("failed") {
                RepositoryNote(stringResource(R.string.repositories_could_not_read_branches))
                PoracodeActionButton(stringResource(R.string.repositories_try_again), onRetry)
            }
            else -> item("loading") {
                CircularProgressIndicator(
                    Modifier.padding(12.dp).size(20.dp),
                    color = PoracodeTheme.colors.muted,
                    strokeWidth = 2.dp,
                )
            }
        }
    }
}

private fun LazyListScope.branchSection(
    title: Int,
    branches: List<RepositoryBranch>,
    query: String,
    selected: String,
    onSelect: (String) -> Unit,
) {
    val matching = branches.filter { it.name.contains(query.trim(), ignoreCase = true) }
    if (matching.isEmpty()) return
    item("title-$title") {
        Text(
            stringResource(title),
            Modifier.padding(start = 4.dp, top = 8.dp).semantics { heading() },
            style = PoracodeTextStyles.sectionLabel,
            color = PoracodeTheme.colors.muted,
        )
    }
    items(matching, key = { "$title:${it.remote}:${it.name}" }) { branch ->
        BranchRow(branch.name, isSelected = branch.name == selected, detail = null) {
            onSelect(RepositoryBranchRef.qualifiedName(branch) ?: branch.name)
        }
    }
}

@Composable
private fun BranchRow(name: String, isSelected: Boolean, detail: String?, onClick: () -> Unit) {
    PoracodeListRow(
        modifier = Modifier.selectable(isSelected, role = Role.RadioButton, onClick = onClick),
        selected = isSelected,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                name,
                style = MaterialTheme.typography.labelLarge,
                color = PoracodeTheme.colors.foreground,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            if (detail != null) {
                Text(detail, style = PoracodeTextStyles.rowDescription, color = PoracodeTheme.colors.muted)
            }
        }
        if (isSelected) RepositoryRowIcon(PoracodeIcons.Check)
    }
}

@Composable
internal fun ColumnScope.SharedBranchList(
    branches: List<Pair<String, Int>>,
    total: Int,
    onBack: () -> Unit,
    onSelect: (String) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val resources = LocalResources.current
    RepositorySheetHeader(stringResource(R.string.repositories_use_one_branch), onBack)
    LazyColumn(
        Modifier.weight(1f, fill = false).fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(PoracodeMetrics.rowGap),
    ) {
        item("search") {
            RepositorySearchField(query, { query = it }, stringResource(R.string.repositories_search_branches))
        }
        items(branches.filter { it.first.contains(query.trim(), ignoreCase = true) }, key = { it.first }) { (name, count) ->
            BranchRow(
                name,
                isSelected = false,
                detail = resources.getQuantityString(R.plurals.repositories_in_repositories, total, count, total),
            ) { onSelect(name) }
        }
    }
}
