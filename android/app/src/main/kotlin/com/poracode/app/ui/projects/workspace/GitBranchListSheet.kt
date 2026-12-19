package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeTagChip
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * Browsable Git branch list reached from the workspace Git tab, with per-row switch/delete
 * actions. The host already returns this data via `gitListBranches`; this sheet renders it
 * directly instead of requiring the free-text branch field.
 */
@Composable
internal fun GitBranchListSheet(
    branchList: GitBranchListResult?,
    enabled: Boolean,
    onSwitch: (String) -> Unit,
    onDelete: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.git_branch_section),
        skipPartiallyExpanded = true,
    ) {
        val branches = branchList?.branches.orEmpty()
        if (branches.isEmpty()) {
            Text(
                stringResource(R.string.git_branch_list_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = PoracodeTheme.colors.muted,
                modifier = Modifier.padding(vertical = 12.dp),
            )
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                items(branches, key = { "${it.name}:${it.isRemote}" }) { branch ->
                    GitBranchRow(branch, enabled, onSwitch, onDelete)
                }
            }
        }
        PoracodeActionButton(
            label = stringResource(R.string.git_close_sheet),
            onClick = onDismiss,
            variant = PoracodeButtonVariant.Outlined,
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
        )
    }
}

@Composable
private fun GitBranchRow(
    branch: GitBranchInfo,
    enabled: Boolean,
    onSwitch: (String) -> Unit,
    onDelete: (String) -> Unit,
) {
    val colors = PoracodeTheme.colors
    PoracodeListRow(
        selected = branch.current,
        enabled = enabled && !branch.current,
        onClick = if (!branch.current) {
            { onSwitch(branch.name) }
        } else {
            null
        },
        onClickLabel = if (!branch.current) {
            stringResource(R.string.git_branch_switch_action, branch.name)
        } else {
            null
        },
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    branch.name,
                    modifier = Modifier.weight(1f, fill = false),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (branch.current) {
                    PoracodeTagChip(
                        text = stringResource(R.string.git_branch_current_badge),
                        selected = true,
                    )
                } else if (branch.isRemote) {
                    PoracodeTagChip(text = stringResource(R.string.git_branch_remote_badge))
                }
            }
            Text(
                branch.commit.take(7),
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        }
        if (!branch.current) {
            PoracodeIconButton(
                icon = PoracodeIcons.SwapHoriz,
                contentDescription = stringResource(R.string.git_branch_switch_action, branch.name),
                onClick = { onSwitch(branch.name) },
                enabled = enabled,
            )
        }
        if (!branch.current && !branch.isRemote) {
            PoracodeIconButton(
                icon = PoracodeIcons.DeleteOutline,
                contentDescription = stringResource(R.string.git_branch_delete_action, branch.name),
                onClick = { onDelete(branch.name) },
                enabled = enabled,
                tint = colors.danger,
            )
        }
    }
}
