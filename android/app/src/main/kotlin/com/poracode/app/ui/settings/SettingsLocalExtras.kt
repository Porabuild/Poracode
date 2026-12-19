package com.poracode.app.ui.settings

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class SettingsLocalExtrasState(
    val homeScopeEnabled: Boolean = true,
    val newsLineEnabled: Boolean = true,
    val activityHighlightsEnabled: Boolean = true,
    val collapseTerminalComposer: Boolean = false,
    val defaultCreatePrAction: String = CREATE_PR,
    val voiceLanguage: String = "en",
    val voiceMicrophoneId: String = "",
    val showEstimatedUsageCost: Boolean = true,
    val threadFollowUpBehavior: String = FOLLOW_UP_STEER,
    val threadRemoveAction: String = REMOVE_ARCHIVE,
    val confirmDeleteThreads: Boolean = true,
) {
    companion object {
        const val CREATE_PR = "create"
        const val CREATE_DRAFT_PR = "create-draft"
        const val CREATE_AND_MERGE = "create-and-merge"
        const val FOLLOW_UP_STEER = "steer"
        const val FOLLOW_UP_QUEUE = "queue"
        const val REMOVE_ARCHIVE = "archive"
        const val REMOVE_DELETE = "delete"
    }
}

/**
 * Device-local preference store for Phase 2 UI/UX parity toggles owned inside `ui/settings`.
 */
internal class SettingsLocalExtrasStore private constructor(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val mutableState = MutableStateFlow(readState())
    val state: StateFlow<SettingsLocalExtrasState> = mutableState.asStateFlow()

    private fun readState(): SettingsLocalExtrasState = SettingsLocalExtrasState(
        homeScopeEnabled = prefs.getBoolean(KEY_HOME_SCOPE, true),
        newsLineEnabled = prefs.getBoolean(KEY_NEWS_LINE, true),
        activityHighlightsEnabled = prefs.getBoolean(KEY_ACTIVITY_HIGHLIGHTS, true),
        collapseTerminalComposer = prefs.getBoolean(KEY_COLLAPSE_TERMINAL_COMPOSER, false),
        defaultCreatePrAction = prefs.getString(KEY_CREATE_PR_ACTION, SettingsLocalExtrasState.CREATE_PR)
            ?: SettingsLocalExtrasState.CREATE_PR,
        voiceLanguage = prefs.getString(KEY_VOICE_LANGUAGE, "en") ?: "en",
        voiceMicrophoneId = prefs.getString(KEY_VOICE_MIC, "") ?: "",
        showEstimatedUsageCost = prefs.getBoolean(KEY_SHOW_ESTIMATED_COST, true),
        threadFollowUpBehavior = prefs.getString(KEY_FOLLOW_UP, SettingsLocalExtrasState.FOLLOW_UP_STEER)
            ?: SettingsLocalExtrasState.FOLLOW_UP_STEER,
        threadRemoveAction = prefs.getString(KEY_REMOVE_ACTION, SettingsLocalExtrasState.REMOVE_ARCHIVE)
            ?: SettingsLocalExtrasState.REMOVE_ARCHIVE,
        confirmDeleteThreads = prefs.getBoolean(KEY_CONFIRM_DELETE, true),
    )

    private fun mutate(transform: (SettingsLocalExtrasState) -> SettingsLocalExtrasState) {
        val next = transform(mutableState.value)
        mutableState.value = next
        prefs.edit {
            putBoolean(KEY_HOME_SCOPE, next.homeScopeEnabled)
            putBoolean(KEY_NEWS_LINE, next.newsLineEnabled)
            putBoolean(KEY_ACTIVITY_HIGHLIGHTS, next.activityHighlightsEnabled)
            putBoolean(KEY_COLLAPSE_TERMINAL_COMPOSER, next.collapseTerminalComposer)
            putString(KEY_CREATE_PR_ACTION, next.defaultCreatePrAction)
            putString(KEY_VOICE_LANGUAGE, next.voiceLanguage)
            putString(KEY_VOICE_MIC, next.voiceMicrophoneId)
            putBoolean(KEY_SHOW_ESTIMATED_COST, next.showEstimatedUsageCost)
            putString(KEY_FOLLOW_UP, next.threadFollowUpBehavior)
            putString(KEY_REMOVE_ACTION, next.threadRemoveAction)
            putBoolean(KEY_CONFIRM_DELETE, next.confirmDeleteThreads)
        }
    }

    fun setHomeScopeEnabled(value: Boolean) = mutate { it.copy(homeScopeEnabled = value) }
    fun setNewsLineEnabled(value: Boolean) = mutate { it.copy(newsLineEnabled = value) }
    fun setActivityHighlightsEnabled(value: Boolean) = mutate { it.copy(activityHighlightsEnabled = value) }
    fun setCollapseTerminalComposer(value: Boolean) = mutate { it.copy(collapseTerminalComposer = value) }
    fun setDefaultCreatePrAction(value: String) = mutate { it.copy(defaultCreatePrAction = value) }
    fun setVoiceLanguage(value: String) = mutate { it.copy(voiceLanguage = value) }
    fun setVoiceMicrophoneId(value: String) = mutate { it.copy(voiceMicrophoneId = value) }
    fun setShowEstimatedUsageCost(value: Boolean) = mutate { it.copy(showEstimatedUsageCost = value) }
    fun setThreadFollowUpBehavior(value: String) = mutate { it.copy(threadFollowUpBehavior = value) }
    fun setThreadRemoveAction(value: String) = mutate { it.copy(threadRemoveAction = value) }
    fun setConfirmDeleteThreads(value: Boolean) = mutate { it.copy(confirmDeleteThreads = value) }

    companion object {
        private const val PREFS_NAME = "poracode_settings_extras"
        private const val KEY_HOME_SCOPE = "home_scope_enabled"
        private const val KEY_NEWS_LINE = "news_line_enabled"
        private const val KEY_ACTIVITY_HIGHLIGHTS = "activity_highlights_enabled"
        private const val KEY_COLLAPSE_TERMINAL_COMPOSER = "collapse_terminal_composer"
        private const val KEY_CREATE_PR_ACTION = "default_create_pr_action"
        private const val KEY_VOICE_LANGUAGE = "voice_language"
        private const val KEY_VOICE_MIC = "voice_microphone_id"
        private const val KEY_SHOW_ESTIMATED_COST = "show_estimated_usage_cost"
        private const val KEY_FOLLOW_UP = "thread_follow_up_behavior"
        private const val KEY_REMOVE_ACTION = "thread_remove_action"
        private const val KEY_CONFIRM_DELETE = "confirm_delete_threads"

        @Volatile
        private var instance: SettingsLocalExtrasStore? = null

        fun get(context: Context): SettingsLocalExtrasStore =
            instance ?: synchronized(this) {
                instance ?: SettingsLocalExtrasStore(context).also { instance = it }
            }
    }
}

@Composable
internal fun rememberSettingsLocalExtrasStore(): SettingsLocalExtrasStore {
    val context = LocalContext.current
    return remember(context) { SettingsLocalExtrasStore.get(context) }
}
