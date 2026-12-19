package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.protocol.forge.ForgeReviewOperation
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

private const val REVIEWER_SEARCH_DEBOUNCE_MS = 300L
private val SHEET_LIST_MAX_HEIGHT = 320.dp

/** Multi-select over the host's label candidates; saving sends only the add/remove deltas. */
@Composable
internal fun LabelEditorSheet(
    current: List<PullRequestLabelRow>,
    metadata: ReviewMetadataActions,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val currentNames = remember(current) { current.map { it.name } }
    var selectedList by rememberSaveable { mutableStateOf(currentNames) }
    val selected = selectedList.toSet()
    var candidates by remember { mutableStateOf<List<PullRequestLabelRow>?>(null) }
    var truncated by remember { mutableStateOf(false) }
    var loadFailed by remember { mutableStateOf(false) }
    var saveFailed by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        val result = metadata.candidates(ForgeReviewOperation.ListPrLabelCandidates, emptyMap())
        loadFailed = result == null
        truncated = result.truncated()
        candidates = (result as? JsonObject)?.labelRows().orEmpty()
    }
    // Current labels stay listed (and removable) even when the bounded candidate read omits them.
    val options = remember(candidates, current) {
        val loaded = candidates.orEmpty()
        current.filter { label -> loaded.none { it.name == label.name } } + loaded
    }
    val (add, remove) = labelDelta(currentNames, selected)
    val colors = PoracodeTheme.colors

    MetadataSheetFrame(R.string.forge_review_edit_labels, onDismiss) {
        if (candidates == null) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (loadFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.forge_review_candidates_failed),
                tone = PoracodeBannerTone.Danger,
            )
        }
        if (truncated) {
            Text(
                stringResource(R.string.forge_review_labels_truncated),
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        }
        LazyColumn(Modifier.heightIn(max = SHEET_LIST_MAX_HEIGHT)) {
            items(options, key = { it.name }) { label ->
                val checked = label.name in selected
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .toggleable(checked, enabled = !saving, role = Role.Checkbox) { isChecked ->
                            selectedList = if (isChecked) {
                                (selected + label.name).toList()
                            } else {
                                (selected - label.name).toList()
                            }
                        }
                        .padding(vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked, null, enabled = !saving)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        PullRequestLabelChip(label)
                        label.description?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                        }
                    }
                }
            }
        }
        if (saveFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.forge_review_metadata_failed),
                tone = PoracodeBannerTone.Danger,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PoracodeActionButton(
                label = stringResource(R.string.git_cancel),
                onClick = onDismiss,
                variant = PoracodeButtonVariant.Outlined,
                modifier = Modifier.weight(1f),
            )
            PoracodeActionButton(
                label = stringResource(R.string.remote_integrations_save),
                onClick = {
                    saving = true
                    saveFailed = false
                    scope.launch {
                        val accepted = metadata.write(
                            ForgeReviewOperation.SetPrLabels,
                            labelWriteFields(add, remove),
                        )
                        saving = false
                        if (accepted) onDismiss() else saveFailed = true
                    }
                },
                variant = PoracodeButtonVariant.PrimaryNeutral,
                enabled = metadata.enabled && !saving && (add.isNotEmpty() || remove.isNotEmpty()),
                modifier = Modifier.weight(1f),
            )
        }
    }
}

/** Search the host's reviewer candidates, add one, or remove an already requested reviewer. */
@Composable
internal fun ReviewerEditorSheet(
    requested: List<PullRequestReviewerRow>,
    metadata: ReviewMetadataActions,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var query by rememberSaveable { mutableStateOf("") }
    var candidates by remember { mutableStateOf<List<PullRequestReviewerRow>?>(null) }
    var truncated by remember { mutableStateOf(false) }
    var loadFailed by remember { mutableStateOf(false) }
    var writeFailed by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(query) {
        if (query.isNotEmpty()) delay(REVIEWER_SEARCH_DEBOUNCE_MS)
        val result = metadata.candidates(
            ForgeReviewOperation.ListPrReviewerCandidates,
            reviewerQueryFields(query),
        )
        loadFailed = result == null
        truncated = result.truncated()
        candidates = (result as? JsonObject)?.reviewerRows("reviewers").orEmpty()
    }
    fun write(add: List<PullRequestReviewerRow>, remove: List<PullRequestReviewerRow>) {
        busy = true
        writeFailed = false
        scope.launch {
            writeFailed = !metadata.write(
                ForgeReviewOperation.RequestPrReviewers,
                reviewerWriteFields(add, remove),
            )
            busy = false
        }
    }
    val requestedIds = requested.map { it.id }.toSet()
    val available = candidates.orEmpty().filter { it.id !in requestedIds }
    val colors = PoracodeTheme.colors

    MetadataSheetFrame(R.string.forge_review_request_review, onDismiss) {
        if (requested.isNotEmpty()) {
            SectionHeader(stringResource(R.string.forge_review_requested_reviewers))
            requested.forEach { reviewer ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ReviewerLine(reviewer, Modifier.weight(1f))
                    TextButton(
                        onClick = { write(emptyList(), listOf(reviewer)) },
                        enabled = metadata.enabled && !busy,
                    ) {
                        Text(stringResource(R.string.forge_review_reviewer_remove))
                    }
                }
            }
        }
        PoracodeTextField(
            value = query,
            onValueChange = { query = it.take(MAX_REVIEWER_QUERY) },
            label = { Text(stringResource(R.string.forge_review_reviewer_search)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        if (candidates == null || busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (loadFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.forge_review_candidates_failed),
                tone = PoracodeBannerTone.Danger,
            )
        }
        if (writeFailed) {
            PoracodeStatusBanner(
                message = stringResource(R.string.forge_review_metadata_failed),
                tone = PoracodeBannerTone.Danger,
            )
        }
        if (candidates != null && !loadFailed && available.isEmpty()) {
            Text(
                stringResource(R.string.forge_review_reviewers_none),
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
            )
        }
        LazyColumn(Modifier.heightIn(max = SHEET_LIST_MAX_HEIGHT)) {
            items(available, key = { it.id }) { reviewer ->
                Row(
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ReviewerLine(reviewer, Modifier.weight(1f))
                    PoracodeActionButton(
                        label = stringResource(R.string.forge_review_reviewer_add),
                        onClick = { write(listOf(reviewer), emptyList()) },
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = metadata.enabled && !busy,
                    )
                }
            }
        }
        if (truncated) {
            Text(
                stringResource(R.string.forge_review_reviewers_truncated),
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
            )
        }
        PoracodeActionButton(
            label = stringResource(R.string.forge_review_done),
            onClick = onDismiss,
            variant = PoracodeButtonVariant.Outlined,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun MetadataSheetFrame(
    title: Int,
    onDismiss: () -> Unit,
    content: @Composable () -> Unit,
) {
    PoracodeSheet(
        onDismissRequest = onDismiss,
        title = stringResource(title),
        skipPartiallyExpanded = true,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            content()
        }
    }
}
