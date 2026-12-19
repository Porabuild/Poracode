package com.poracode.app.ui.projects.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.protocol.forge.ForgeReviewOperation
import com.poracode.app.session.projects.ForgeReviewEntry
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCard
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeSheetAction
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.theme.PoracodeTheme
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Composable
internal fun ForgeReviewGuidePane(
    entry: ForgeReviewEntry,
    writers: List<AgentStatusEntry>,
    canMutate: Boolean,
    mutate: (ForgeReviewOperation, Map<String, JsonElement>) -> Unit,
    refresh: suspend () -> Unit,
    openFile: (String) -> Unit,
    finish: () -> Unit,
    bottomClearance: Dp = 16.dp,
) {
    val document = entry.documents[ForgeReviewOperation.GetPrReviewGuide] as? JsonObject
    val guide = document?.get("guide") as? JsonObject
    val stops = guide?.objects("stops").orEmpty()
    val generating = document?.string("status") == "generating"
    val stale = document == null || document.boolean("stale") || !entry.matchesDisplayedDiff(document)
    var stopIndex by rememberSaveable(entry.source, entry.number, guide?.get("fingerprint")) {
        mutableIntStateOf(0)
    }
    val index = stopIndex.coerceIn(0, maxOf(0, stops.lastIndex))
    var writer by rememberSaveable(entry.source) { mutableStateOf("") }
    var model by rememberSaveable(entry.source) { mutableStateOf("") }
    var instructions by rememberSaveable(entry.source) { mutableStateOf("") }
    var choosingWriter by remember { mutableStateOf(false) }
    val uniqueWriters = remember(writers) { writers.distinctBy { it.kind } }
    val selectedWriter = uniqueWriters.firstOrNull { it.kind == writer } ?: uniqueWriters.firstOrNull()
    val colors = PoracodeTheme.colors

    LaunchedEffect(generating, entry.isCached) {
        while (generating && !entry.isCached) {
            delay(5000)
            refresh()
        }
    }

    Column(Modifier.fillMaxSize()) {
        LazyColumn(
            modifier = Modifier.weight(1f),
            contentPadding = PaddingValues(
                start = 16.dp,
                end = 16.dp,
                top = 12.dp,
                bottom = if (stops.isNotEmpty()) 16.dp else bottomClearance,
            ),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "configuration") {
                PoracodeCard(verticalSpacing = 10.dp) {
                    PoracodeActionButton(
                        label = selectedWriter?.label ?: stringResource(R.string.forge_review_writer),
                        onClick = { choosingWriter = true },
                        variant = PoracodeButtonVariant.Outlined,
                        enabled = !generating && !entry.mutating && uniqueWriters.isNotEmpty(),
                    )
                    PoracodeTextField(
                        value = model,
                        onValueChange = { model = it },
                        label = { Text(stringResource(R.string.forge_review_model)) },
                        enabled = !generating && !entry.mutating,
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeTextField(
                        value = instructions,
                        onValueChange = { instructions = it },
                        label = { Text(stringResource(R.string.forge_review_instructions)) },
                        enabled = !generating && !entry.mutating,
                        minLines = 2,
                        maxLines = 6,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    PoracodeActionButton(
                        label = stringResource(
                            if (guide == null) R.string.forge_review_write else R.string.forge_review_rewrite,
                        ),
                        onClick = {
                            val selected = selectedWriter ?: return@PoracodeActionButton
                            mutate(
                                ForgeReviewOperation.WritePrReviewGuide,
                                buildMap {
                                    put("agentKind", JsonPrimitive(selected.kind))
                                    put("instructions", JsonPrimitive(instructions))
                                    put("language", JsonPrimitive(Locale.getDefault().displayLanguage))
                                    if (model.isNotEmpty()) {
                                        put("selection", buildJsonObject { put("model", model) })
                                    }
                                },
                            )
                        },
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = canMutate && !generating && selectedWriter != null && instructions.length <= 16000,
                    )
                    if (selectedWriter == null) {
                        Text(
                            stringResource(R.string.forge_review_no_writer),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            }
            if (generating) {
                item(key = "generating") {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                        Text(
                            stringResource(R.string.forge_review_generating),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.muted,
                        )
                    }
                }
            }
            if (document?.string("status") == "failed") {
                item(key = "failed") {
                    PoracodeStatusBanner(
                        message = stringResource(R.string.forge_review_failed),
                        tone = PoracodeBannerTone.Danger,
                    )
                }
            }
            if (guide != null) {
                item(key = "summary") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (stale) {
                            PoracodeStatusBanner(
                                message = stringResource(R.string.forge_review_stale),
                                tone = PoracodeBannerTone.Warning,
                            )
                        }
                        SelectionContainer {
                            Text(
                                guide.string("summary"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.foreground,
                            )
                        }
                    }
                }
            }
            if (stops.isNotEmpty()) {
                item(key = "stop") {
                    val stop = stops[index]
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            stop.string("title"),
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.foreground,
                        )
                        if (stop.boolean("lookClosely")) {
                            PoracodeStatusBanner(
                                message = stringResource(R.string.forge_review_look_closely),
                                tone = PoracodeBannerTone.Warning,
                            )
                        }
                        SelectionContainer {
                            Text(
                                stop.string("body"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.foreground,
                            )
                        }
                        (stop["files"] as? JsonArray)?.forEach { file ->
                            val path = (file as? JsonPrimitive)?.content ?: return@forEach
                            TextButton(onClick = { openFile(path) }) {
                                Text(path, fontFamily = FontFamily.Monospace)
                            }
                        }
                        if (!stale) {
                            stop.objects("excerpts").forEach { excerpt ->
                                PoracodeCard(verticalSpacing = 6.dp) {
                                    Text(
                                        "${excerpt.string("path")}:${excerpt.long("startLine")}–${excerpt.long("endLine")}",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = colors.muted,
                                    )
                                    SelectionContainer {
                                        Text(
                                            excerpt.string("text"),
                                            style = MaterialTheme.typography.bodySmall,
                                            fontFamily = FontFamily.Monospace,
                                            color = colors.foreground,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if (stops.isNotEmpty()) {
            HorizontalDivider(color = colors.hairline)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, top = 10.dp, bottom = bottomClearance),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                PoracodeActionButton(
                    label = stringResource(R.string.forge_review_back),
                    onClick = { stopIndex = index - 1 },
                    variant = PoracodeButtonVariant.Outlined,
                    enabled = index > 0,
                )
                if (index < stops.lastIndex) {
                    PoracodeActionButton(
                        label = stringResource(R.string.forge_review_next),
                        onClick = { stopIndex = index + 1 },
                        variant = PoracodeButtonVariant.Tonal,
                    )
                } else {
                    PoracodeActionButton(
                        label = stringResource(R.string.forge_review_finish),
                        onClick = finish,
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = canMutate,
                    )
                }
            }
        }
    }

    if (choosingWriter) {
        PoracodeSheet(
            onDismissRequest = { choosingWriter = false },
            title = stringResource(R.string.forge_review_writer),
        ) {
            uniqueWriters.forEach { candidate ->
                PoracodeSheetAction(
                    label = candidate.label,
                    selected = candidate.kind == selectedWriter?.kind,
                    onClick = {
                        writer = candidate.kind
                        choosingWriter = false
                    },
                )
            }
        }
    }
}
