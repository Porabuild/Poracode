package com.poracode.app.ui.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.ui.richchat.RichChatSkillReference
import com.poracode.app.ui.richchat.RichChatSlashCommandOption

internal val ThreadConfigSaver: Saver<ThreadConfig, String> = Saver(
    save = { RemoteJson.encodeToString(ThreadConfig.serializer(), it) },
    restore = {
        runCatching { RemoteJson.decodeFromString(ThreadConfig.serializer(), it) }
            .getOrDefault(ThreadConfig())
    },
)

internal fun String.toPresentationMode(): ThreadPresentationMode = when (this) {
    ThreadPresentationMode.Terminal.wireValue -> ThreadPresentationMode.Terminal
    else -> ThreadPresentationMode.Gui
}

internal fun resolveQuickComposeSkillSuggestions(
    prompt: String,
    selectionStart: Int,
    selectionEnd: Int,
    slashCommands: List<HomeQuickComposeSlashCommand>,
): Pair<RichChatSkillReference?, List<RichChatSlashCommandOption>> {
    val skillReference = RichChatSkillReference.atCaret(prompt, selectionStart, selectionEnd)
    val suggestions = if (skillReference == null) {
        emptyList()
    } else {
        slashCommands.mapNotNull { command ->
            command.skill?.takeIf { it.name.contains(skillReference.query, ignoreCase = true) }
                ?.let { skill ->
                    RichChatSlashCommandOption(
                        command.id,
                        skill.name,
                        command.label,
                        command.description,
                        command.argumentHint,
                        skill,
                    )
                }
        }.take(6)
    }
    return skillReference to suggestions
}

internal fun resolveQuickComposeModelSummary(
    catalog: HomeQuickComposeCatalog?,
    configuration: ThreadConfig,
): String = catalog?.let { current ->
    buildList {
        current.modelLabel(configuration.model).takeIf { it.isNotBlank() }?.let(::add)
        current.displayEffort(configuration)?.let { effort ->
            current.effortLabel(configuration.model, effort).takeIf { it.isNotBlank() }?.let(::add)
        }
    }.joinToString(" · ")
}?.ifBlank { null } ?: configuration.model.ifBlank { "default" }
