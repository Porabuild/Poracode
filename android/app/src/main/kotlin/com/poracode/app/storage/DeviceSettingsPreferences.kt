package com.poracode.app.storage

import android.content.Context
import androidx.core.content.edit
import com.poracode.app.model.RemoteJson
import java.util.Locale
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString

enum class DeviceAppearanceMode { System, Light, Dark }
enum class UsageDisplayMode(val wireId: String) {
    Used("used"),
    Remaining("remaining"),
    ;

    companion object {
        fun fromWireId(id: String?): UsageDisplayMode =
            entries.firstOrNull { it.wireId == id } ?: Used
    }
}
enum class TerminalFontChoice(val wireId: String) {
    SystemMonospace("system"),
    GeistMono("geist-mono"),
    ;

    companion object {
        fun fromWireId(id: String?): TerminalFontChoice =
            entries.firstOrNull { it.wireId == id } ?: SystemMonospace
    }
}
enum class HomeShortcut { PullRequests, GithubActions, Schedules }

/**
 * Pinnable settings destinations for the split sidebar footer and More sheet,
 * mirroring iOS `HomeShortcutID.settings(...)` while keeping the v2 core
 * [HomeShortcut] list intact.
 */
enum class PinnedSettingsShortcut(val wireId: String) {
    Usage("settings:usage"),
    Profile("settings:profile"),
    Agents("settings:agents"),
    Appearance("settings:appearance"),
    Environments("settings:environments"),
    GlobalMcp("settings:globalMcp"),
    ArchivedThreads("settings:archivedThreads"),
    Notifications("settings:notifications"),
    Terminal("settings:terminal"),
    Git("settings:git"),
    ;

    companion object {
        fun fromWireId(id: String): PinnedSettingsShortcut? =
            entries.firstOrNull { it.wireId == id }
    }
}
enum class ContentLanguage(val languageTag: String?) {
    MatchApp(null),
    English("en"),
    Spanish("es"),
    Russian("ru"),
    Ukrainian("uk"),
    SimplifiedChinese("zh-CN"),
    Japanese("ja"),
    BrazilianPortuguese("pt-BR"),
    German("de"),
    French("fr"),
    Korean("ko"),
    Polish("pl"),
    Vietnamese("vi"),
    Turkish("tr"),
    ;

    fun displayName(locale: Locale): String = languageTag?.let {
        Locale.forLanguageTag(it).getDisplayName(locale)
    }.orEmpty()

    fun modelLanguageName(deviceLocale: Locale = Locale.getDefault()): String? {
        val resolved = if (this == MatchApp) fromLocale(deviceLocale) else this
        return resolved.takeUnless { it == English }?.englishName
    }

    private val englishName: String get() = when (this) {
        MatchApp, English -> "English"
        Spanish -> "Spanish"
        Russian -> "Russian"
        Ukrainian -> "Ukrainian"
        SimplifiedChinese -> "Simplified Chinese"
        Japanese -> "Japanese"
        BrazilianPortuguese -> "Brazilian Portuguese"
        German -> "German"
        French -> "French"
        Korean -> "Korean"
        Polish -> "Polish"
        Vietnamese -> "Vietnamese"
        Turkish -> "Turkish"
    }

    companion object {
        fun fromLocale(locale: Locale): ContentLanguage {
            val exact = entries.firstOrNull {
                it.languageTag?.equals(locale.toLanguageTag(), ignoreCase = true) == true
            }
            if (exact != null) return exact
            val matches = entries.filter { it.languageTag?.substringBefore('-') == locale.language }
            return matches.singleOrNull() ?: English
        }
    }
}

data class DeviceSettingsState(
    val appearanceMode: DeviceAppearanceMode = DeviceAppearanceMode.System,
    /** Selected theme preset id, identical to the PWA/iOS ids (e.g. "default", "dracula"). */
    val themeId: String = DEFAULT_THEME_ID,
    val chatTextSizeSp: Int = DEFAULT_CHAT_TEXT_SIZE_SP,
    val agentTerminalTextSizeSp: Int = DEFAULT_TERMINAL_TEXT_SIZE_SP,
    val projectTerminalTextSizeSp: Int = DEFAULT_TERMINAL_TEXT_SIZE_SP,
    val terminalFont: TerminalFontChoice = TerminalFontChoice.SystemMonospace,
    val homeShortcutOrder: List<HomeShortcut> = HomeShortcut.entries,
    val hiddenHomeShortcuts: Set<HomeShortcut> = setOf(HomeShortcut.GithubActions),
    val pinnedSettingsShortcuts: List<PinnedSettingsShortcut> = emptyList(),
    val sidebarWidthDp: Int = 0,
    val inspectorWidthDp: Int = 0,
    val contentLanguage: ContentLanguage = ContentLanguage.MatchApp,
    val notificationsEnabled: Boolean = true,
    val notificationSoundEnabled: Boolean = true,
    val foregroundNotificationsEnabled: Boolean = true,
    val notifyDone: Boolean = true,
    val notifyNeedsAttention: Boolean = true,
    val notifyError: Boolean = true,
    val showDictationButton: Boolean = true,
    val voiceBackend: String = "hex",
    val usageDisplayMode: UsageDisplayMode = UsageDisplayMode.Used,
    val openGithubPullRequestsInPoracode: Boolean = true,
    val colorfulProjectBadges: Boolean = false,
    val translucentSidebar: Boolean = true,
) {
    companion object {
        const val DEFAULT_THEME_ID = "default"
        const val DEFAULT_TERMINAL_TEXT_SIZE_SP = 13
        const val DEFAULT_CHAT_TEXT_SIZE_SP = 14
        const val MIN_TERMINAL_TEXT_SIZE_SP = 8
        const val MAX_TERMINAL_TEXT_SIZE_SP = 20
    }
}

@Serializable
private data class DeviceSettingsDocument(
    val version: Int,
    val appearanceMode: String = DeviceAppearanceMode.System.name,
    val themeId: String? = null,
    val chatTextSizeSp: Int = DeviceSettingsState.DEFAULT_CHAT_TEXT_SIZE_SP,
    val agentTerminalTextSizeSp: Int = DeviceSettingsState.DEFAULT_TERMINAL_TEXT_SIZE_SP,
    val projectTerminalTextSizeSp: Int = DeviceSettingsState.DEFAULT_TERMINAL_TEXT_SIZE_SP,
    val terminalFont: String = TerminalFontChoice.SystemMonospace.wireId,
    val homeShortcutOrder: List<String> = HomeShortcut.entries.map(HomeShortcut::name),
    val hiddenHomeShortcuts: List<String> = listOf(HomeShortcut.GithubActions.name),
    val pinnedSettingsShortcuts: List<String> = emptyList(),
    val sidebarWidthDp: Int = 0,
    val inspectorWidthDp: Int = 0,
    val contentLanguage: String = ContentLanguage.MatchApp.name,
    val notificationsEnabled: Boolean = true,
    val notificationSoundEnabled: Boolean = true,
    val foregroundNotificationsEnabled: Boolean = true,
    val notifyDone: Boolean = true,
    val notifyNeedsAttention: Boolean = true,
    val notifyError: Boolean = true,
    val showDictationButton: Boolean = true,
    val voiceBackend: String = "hex",
    val usageDisplayMode: String = UsageDisplayMode.Used.wireId,
    val openGithubPullRequestsInPoracode: Boolean = true,
    val colorfulProjectBadges: Boolean = false,
    val translucentSidebar: Boolean = true,
)

interface DeviceSettingsDocumentStore {
    fun read(): String?
    fun write(document: String)
}

class SharedPreferencesDeviceSettingsDocumentStore(context: Context) : DeviceSettingsDocumentStore {
    private val preferences = context.getSharedPreferences(FILE_NAME, Context.MODE_PRIVATE)

    override fun read(): String? = preferences.getString(DOCUMENT_KEY, null)

    override fun write(document: String) {
        preferences.edit { putString(DOCUMENT_KEY, document) }
    }

    companion object {
        const val FILE_NAME = "poracode_device_settings"
        private const val DOCUMENT_KEY = "document"
    }
}

/** Versioned device-local appearance and terminal preferences. */
class DeviceSettingsPreferences(
    private val store: DeviceSettingsDocumentStore,
) {
    private val mutableState = MutableStateFlow(DeviceSettingsState())
    val state: StateFlow<DeviceSettingsState> = mutableState.asStateFlow()
    private var preservesFutureDocument = false

    init {
        load()
    }

    fun setAppearanceMode(mode: DeviceAppearanceMode) = update {
        it.copy(appearanceMode = mode)
    }

    fun setThemeId(id: String) = update { it.copy(themeId = id) }

    fun setChatTextSizeSp(size: Int) = update { it.copy(chatTextSizeSp = size.clampTerminalSize()) }

    fun setAgentTerminalTextSizeSp(size: Int) = update {
        it.copy(agentTerminalTextSizeSp = size.clampTerminalSize())
    }

    fun setProjectTerminalTextSizeSp(size: Int) = update {
        it.copy(projectTerminalTextSizeSp = size.clampTerminalSize())
    }

    fun setTerminalFont(font: TerminalFontChoice) = update {
        it.copy(terminalFont = font)
    }

    fun setHomeShortcutVisible(shortcut: HomeShortcut, visible: Boolean) = update { state ->
        state.copy(
            hiddenHomeShortcuts = if (visible) {
                state.hiddenHomeShortcuts - shortcut
            } else {
                state.hiddenHomeShortcuts + shortcut
            },
        )
    }

    fun moveHomeShortcut(shortcut: HomeShortcut, offset: Int) = update { state ->
        val currentIndex = state.homeShortcutOrder.indexOf(shortcut)
        val nextIndex = (currentIndex + offset).coerceIn(state.homeShortcutOrder.indices)
        if (currentIndex < 0 || currentIndex == nextIndex) state else {
            val next = state.homeShortcutOrder.toMutableList()
            next.removeAt(currentIndex)
            next.add(nextIndex, shortcut)
            state.copy(homeShortcutOrder = next)
        }
    }

    fun setPinnedSettingsShortcutVisible(shortcut: PinnedSettingsShortcut, visible: Boolean) = update { state ->
        val next = if (visible) {
            if (shortcut in state.pinnedSettingsShortcuts) state.pinnedSettingsShortcuts
            else state.pinnedSettingsShortcuts + shortcut
        } else {
            state.pinnedSettingsShortcuts - shortcut
        }
        state.copy(pinnedSettingsShortcuts = next)
    }

    fun setSidebarWidthDp(widthDp: Int) = update {
        it.copy(sidebarWidthDp = widthDp.coerceIn(0, 480))
    }

    fun setInspectorWidthDp(widthDp: Int) = update {
        it.copy(inspectorWidthDp = widthDp.coerceIn(0, 520))
    }

    fun setContentLanguage(language: ContentLanguage) = update {
        it.copy(contentLanguage = language)
    }

    fun setNotificationsEnabled(enabled: Boolean) = update {
        it.copy(notificationsEnabled = enabled)
    }

    fun setNotificationSoundEnabled(enabled: Boolean) = update {
        it.copy(notificationSoundEnabled = enabled)
    }

    fun setForegroundNotificationsEnabled(enabled: Boolean) = update {
        it.copy(foregroundNotificationsEnabled = enabled)
    }

    fun setNotifyDone(enabled: Boolean) = update { it.copy(notifyDone = enabled) }
    fun setNotifyNeedsAttention(enabled: Boolean) = update {
        it.copy(notifyNeedsAttention = enabled)
    }
    fun setNotifyError(enabled: Boolean) = update { it.copy(notifyError = enabled) }
    fun setShowDictationButton(enabled: Boolean) = update { it.copy(showDictationButton = enabled) }
    fun setVoiceBackend(backend: String) = update { it.copy(voiceBackend = backend) }
    fun setUsageDisplayMode(mode: UsageDisplayMode) = update { it.copy(usageDisplayMode = mode) }
    fun setOpenGithubPullRequestsInPoracode(enabled: Boolean) = update {
        it.copy(openGithubPullRequestsInPoracode = enabled)
    }
    fun setColorfulProjectBadges(enabled: Boolean) = update {
        it.copy(colorfulProjectBadges = enabled)
    }
    fun setTranslucentSidebar(enabled: Boolean) = update {
        it.copy(translucentSidebar = enabled)
    }

    private fun update(transform: (DeviceSettingsState) -> DeviceSettingsState) {
        if (preservesFutureDocument) return
        val next = transform(mutableState.value)
        if (next == mutableState.value) return
        mutableState.value = next
        persist(next)
    }

    private fun load() {
        val raw = store.read()?.takeIf(String::isNotBlank) ?: return
        val document = runCatching {
            RemoteJson.decodeFromString(DeviceSettingsDocument.serializer(), raw)
        }.getOrNull() ?: return
        when {
            document.version in 1..DOCUMENT_VERSION -> mutableState.value = DeviceSettingsState(
                appearanceMode = DeviceAppearanceMode.entries.firstOrNull {
                    it.name == document.appearanceMode
                } ?: DeviceAppearanceMode.System,
                themeId = document.themeId ?: DeviceSettingsState.DEFAULT_THEME_ID,
                chatTextSizeSp = document.chatTextSizeSp.clampTerminalSize(),
                agentTerminalTextSizeSp = document.agentTerminalTextSizeSp.clampTerminalSize(),
                projectTerminalTextSizeSp = document.projectTerminalTextSizeSp.clampTerminalSize(),
                terminalFont = TerminalFontChoice.fromWireId(document.terminalFont),
                homeShortcutOrder = document.homeShortcutOrder.normalizedHomeShortcutOrder(),
                hiddenHomeShortcuts = document.hiddenHomeShortcuts.mapNotNullTo(mutableSetOf()) {
                    name -> HomeShortcut.entries.firstOrNull { it.name == name }
                },
                pinnedSettingsShortcuts = document.pinnedSettingsShortcuts
                    .mapNotNull(PinnedSettingsShortcut::fromWireId)
                    .distinct(),
                sidebarWidthDp = document.sidebarWidthDp.coerceIn(0, 480),
                inspectorWidthDp = document.inspectorWidthDp.coerceIn(0, 520),
                contentLanguage = ContentLanguage.entries.firstOrNull {
                    it.name == document.contentLanguage
                } ?: ContentLanguage.MatchApp,
                notificationsEnabled = document.notificationsEnabled,
                notificationSoundEnabled = document.notificationSoundEnabled,
                foregroundNotificationsEnabled = document.foregroundNotificationsEnabled,
                notifyDone = document.notifyDone,
                notifyNeedsAttention = document.notifyNeedsAttention,
                notifyError = document.notifyError,
                showDictationButton = document.showDictationButton,
                voiceBackend = document.voiceBackend,
                usageDisplayMode = UsageDisplayMode.fromWireId(document.usageDisplayMode),
                openGithubPullRequestsInPoracode = document.openGithubPullRequestsInPoracode,
                colorfulProjectBadges = document.colorfulProjectBadges,
                translucentSidebar = document.translucentSidebar,
            )
            document.version > DOCUMENT_VERSION -> preservesFutureDocument = true
            else -> Unit
        }
    }

    private fun persist(state: DeviceSettingsState) {
        val document = DeviceSettingsDocument(
            version = DOCUMENT_VERSION,
            appearanceMode = state.appearanceMode.name,
            themeId = state.themeId,
            chatTextSizeSp = state.chatTextSizeSp,
            agentTerminalTextSizeSp = state.agentTerminalTextSizeSp,
            projectTerminalTextSizeSp = state.projectTerminalTextSizeSp,
            terminalFont = state.terminalFont.wireId,
            homeShortcutOrder = state.homeShortcutOrder.map(HomeShortcut::name),
            hiddenHomeShortcuts = state.hiddenHomeShortcuts.map(HomeShortcut::name).sorted(),
            pinnedSettingsShortcuts = state.pinnedSettingsShortcuts.map(PinnedSettingsShortcut::wireId),
            sidebarWidthDp = state.sidebarWidthDp,
            inspectorWidthDp = state.inspectorWidthDp,
            contentLanguage = state.contentLanguage.name,
            notificationsEnabled = state.notificationsEnabled,
            notificationSoundEnabled = state.notificationSoundEnabled,
            foregroundNotificationsEnabled = state.foregroundNotificationsEnabled,
            notifyDone = state.notifyDone,
            notifyNeedsAttention = state.notifyNeedsAttention,
            notifyError = state.notifyError,
            showDictationButton = state.showDictationButton,
            voiceBackend = state.voiceBackend,
            usageDisplayMode = state.usageDisplayMode.wireId,
            openGithubPullRequestsInPoracode = state.openGithubPullRequestsInPoracode,
            colorfulProjectBadges = state.colorfulProjectBadges,
            translucentSidebar = state.translucentSidebar,
        )
        store.write(RemoteJson.encodeToString(document))
    }

    private fun Int.clampTerminalSize(): Int = coerceIn(
        DeviceSettingsState.MIN_TERMINAL_TEXT_SIZE_SP,
        DeviceSettingsState.MAX_TERMINAL_TEXT_SIZE_SP,
    )

    companion object {
        const val DOCUMENT_VERSION = 2
    }
}

private fun List<String>.normalizedHomeShortcutOrder(): List<HomeShortcut> {
    val configured = mapNotNull { name -> HomeShortcut.entries.firstOrNull { it.name == name } }
        .distinct()
    return configured + HomeShortcut.entries.filterNot(configured::contains)
}
