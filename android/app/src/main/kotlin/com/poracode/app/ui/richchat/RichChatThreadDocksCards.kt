package com.poracode.app.ui.richchat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.chat.RichChatFileRef
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private const val DOCK_LIST_PREVIEW_LIMIT = 5

internal fun extractThreadDeliverableFiles(items: List<RichRuntimeItem>): List<RichChatFileRef> {
    val seen = LinkedHashMap<String, RichChatFileRef>()
    items.forEach { item ->
        RichChatUiLogic.chatFiles(item).forEach { ref ->
            if (!isVideoFileRef(ref)) {
                seen[ref.path] = ref
            }
        }
    }
    return seen.values.toList()
}

internal fun extractThreadVideoFiles(items: List<RichRuntimeItem>): List<RichChatFileRef> {
    val seen = LinkedHashMap<String, RichChatFileRef>()
    items.forEach { item ->
        RichChatUiLogic.chatFiles(item).forEach { ref ->
            if (isVideoFileRef(ref)) {
                seen[ref.path] = ref
            }
        }
    }
    return seen.values.toList()
}

internal fun extractThreadTouchedArtifactPaths(items: List<RichRuntimeItem>): List<String> {
    val seen = LinkedHashSet<String>()
    items.asReversed().forEach { item ->
        if (item.type != RichItemTypes.FILE_CHANGE && item.type != RichItemTypes.TOOL_CALL) return@forEach
        val payload = item.payload as? JsonObject ?: return@forEach
        val path = listOf("path", "filePath", "file_path", "targetPath").firstNotNullOfOrNull { key ->
            (payload[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.trim()?.takeIf(String::isNotEmpty)
        } ?: ((payload["arguments"] as? JsonObject) ?: (payload["args"] as? JsonObject))?.let { args ->
            listOf("path", "filePath", "file_path", "target_file").firstNotNullOfOrNull { key ->
                (args[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.trim()?.takeIf(String::isNotEmpty)
            }
        }
        if (path != null) seen += path
    }
    return seen.toList()
}

/**
 * Desktop-parity `ThreadCrewDock` card showing the thread's configured crew roles
 * in the Right Panel Thread Info tab.
 */
@Composable
internal fun RichChatCrewInspectorCard(
    crew: ReadOnlyCrew?,
    threadId: String,
    modifier: Modifier = Modifier,
) {
    if (crew == null || crew.roles.isEmpty()) return
    val colors = PoracodeTheme.colors
    var expanded by rememberSaveable(threadId) { mutableStateOf(false) }
    PoracodeCard(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { expanded = !expanded },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(PoracodeIcons.Groups, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.muted)
            Text(
                crew.name.ifBlank { stringResource(R.string.rich_chat_crew) },
                style = PoracodeTextStyles.sheetTitle,
                color = colors.foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                crew.helperCount.toString(),
                style = PoracodeTextStyles.monoMeta,
                color = colors.muted,
            )
            Icon(
                if (expanded) PoracodeIcons.ExpandMore else PoracodeIcons.KeyboardArrowRight,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = colors.muted,
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(Modifier.padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                crew.roles.forEachIndexed { index, role ->
                    if (index > 0) HorizontalDivider(color = colors.hairlineSoft)
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                if (role.parallel > 1) "${role.label} ×${role.parallel}" else role.label,
                                style = PoracodeTextStyles.rowDescription.copy(fontWeight = FontWeight.Medium),
                                color = colors.foreground,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                listOfNotNull(
                                    role.agentKind.substringBefore(':'),
                                    role.model,
                                    role.effort,
                                ).joinToString(" · "),
                                style = PoracodeTextStyles.monoMeta,
                                color = colors.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Desktop-parity `ThreadFilesDock` card listing deliverable/attached chat files
 * (default collapsed, 5-item cap + `Show N more`).
 */
@Composable
internal fun RichChatFilesDockCard(
    items: List<RichRuntimeItem>,
    threadId: String,
    modifier: Modifier = Modifier,
) {
    val files = remember(items) { extractThreadDeliverableFiles(items) }
    if (files.isEmpty()) return
    val colors = PoracodeTheme.colors
    var expanded by rememberSaveable(threadId) { mutableStateOf(false) }
    var showAll by rememberSaveable(threadId) { mutableStateOf(false) }
    val visible = if (showAll || files.size <= DOCK_LIST_PREVIEW_LIMIT) files else files.take(DOCK_LIST_PREVIEW_LIMIT)

    PoracodeCard(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { expanded = !expanded },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(PoracodeIcons.AttachFile, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.muted)
            Text(
                stringResource(R.string.rich_chat_files_dock_title),
                style = PoracodeTextStyles.sheetTitle,
                color = colors.foreground,
                modifier = Modifier.weight(1f),
            )
            Text(files.size.toString(), style = PoracodeTextStyles.monoMeta, color = colors.muted)
            Icon(
                if (expanded) PoracodeIcons.ExpandMore else PoracodeIcons.KeyboardArrowRight,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = colors.muted,
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(Modifier.padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                visible.forEach { ref -> RichChatFileCard(ref) }
                if (!showAll && files.size > DOCK_LIST_PREVIEW_LIMIT) {
                    Text(
                        stringResource(R.string.rich_chat_show_n_more, files.size - DOCK_LIST_PREVIEW_LIMIT),
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                        color = colors.muted,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(role = Role.Button) { showAll = true }
                            .padding(vertical = 4.dp, horizontal = 4.dp),
                    )
                }
            }
        }
    }
}

/**
 * Desktop-parity `ThreadArtifactsDock` card listing workspace files touched or
 * modified in this thread (default collapsed, 5-item cap + `Show N more`).
 */
@Composable
internal fun RichChatArtifactsDockCard(
    items: List<RichRuntimeItem>,
    threadId: String,
    modifier: Modifier = Modifier,
) {
    val paths = remember(items) { extractThreadTouchedArtifactPaths(items) }
    if (paths.isEmpty()) return
    val colors = PoracodeTheme.colors
    val context = LocalContext.current
    val copyLabel = stringResource(R.string.rich_chat_copy_value)
    var expanded by rememberSaveable(threadId) { mutableStateOf(false) }
    var showAll by rememberSaveable(threadId) { mutableStateOf(false) }
    val visible = if (showAll || paths.size <= DOCK_LIST_PREVIEW_LIMIT) paths else paths.take(DOCK_LIST_PREVIEW_LIMIT)

    PoracodeCard(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { expanded = !expanded },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(PoracodeIcons.InsertDriveFile, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.muted)
            Text(
                stringResource(R.string.rich_chat_artifacts_dock_title),
                style = PoracodeTextStyles.sheetTitle,
                color = colors.foreground,
                modifier = Modifier.weight(1f),
            )
            Text(paths.size.toString(), style = PoracodeTextStyles.monoMeta, color = colors.muted)
            Icon(
                if (expanded) PoracodeIcons.ExpandMore else PoracodeIcons.KeyboardArrowRight,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = colors.muted,
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(Modifier.padding(top = 4.dp)) {
                visible.forEachIndexed { index, path ->
                    if (index > 0) HorizontalDivider(color = colors.hairlineSoft)
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            path,
                            style = PoracodeTextStyles.monoMeta,
                            color = colors.foreground,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        PoracodeIconButton(
                            icon = PoracodeIcons.ContentCopy,
                            contentDescription = "$copyLabel $path",
                            iconSize = 13.dp,
                            tint = colors.muted,
                            onClick = { copyToClipboard(context, path, path) },
                        )
                    }
                }
                if (!showAll && paths.size > DOCK_LIST_PREVIEW_LIMIT) {
                    Spacer(Modifier.size(4.dp))
                    Text(
                        stringResource(R.string.rich_chat_show_n_more, paths.size - DOCK_LIST_PREVIEW_LIMIT),
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                        color = colors.muted,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(role = Role.Button) { showAll = true }
                            .padding(vertical = 4.dp, horizontal = 4.dp),
                    )
                }
            }
        }
    }
}
