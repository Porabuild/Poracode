package com.poracode.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.BuildConfig
import com.poracode.app.R
import com.poracode.app.storage.ContentLanguage
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.storage.TerminalFontChoice
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun DeviceGeneralPane(
    state: DeviceSettingsState,
    preferences: DeviceSettingsPreferences,
) {
    val locale = LocalConfiguration.current.locales[0]
    val language = locale.getDisplayName(locale)
    val colors = PoracodeTheme.colors
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()
    val contentLanguageOptions = ContentLanguage.entries.map { entry ->
        val label = if (entry == ContentLanguage.MatchApp) {
            stringResource(R.string.settings_content_language_match_app)
        } else {
            entry.displayName(locale)
        }
        entry.name to label
    }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "general-info") {
            SettingsCard {
                SettingsValueRow(stringResource(R.string.settings_app_language), language)
                SettingsValueRow(
                    stringResource(R.string.settings_app_version),
                    BuildConfig.VERSION_NAME,
                )
                Text(
                    stringResource(R.string.settings_language_system_description),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                )
            }
        }
        item(key = "general-commit-language") {
            SettingsSection(stringResource(R.string.settings_general_commit_pr_language)) {
                Text(
                    stringResource(R.string.settings_content_language_description),
                    style = PoracodeTextStyles.rowDescription,
                    color = colors.muted,
                )
                SettingsDropdownRow(
                    label = null,
                    value = state.contentLanguage.name,
                    options = contentLanguageOptions,
                    enabled = true,
                    onSelect = { selectedName ->
                        ContentLanguage.entries.firstOrNull { it.name == selectedName }
                            ?.let(preferences::setContentLanguage)
                    },
                )
            }
        }
        item(key = "general-home-news") {
            SettingsCard {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_general_home_scope),
                    checked = extras.homeScopeEnabled,
                    onChange = extrasStore::setHomeScopeEnabled,
                    description = stringResource(R.string.settings_general_home_scope_description),
                )
                HorizontalDivider(color = colors.hairlineSoft)
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_general_news_line),
                    checked = extras.newsLineEnabled,
                    onChange = extrasStore::setNewsLineEnabled,
                    description = stringResource(R.string.settings_general_news_line_description),
                )
                HorizontalDivider(color = colors.hairlineSoft)
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_general_activity_highlights),
                    checked = extras.activityHighlightsEnabled,
                    onChange = extrasStore::setActivityHighlightsEnabled,
                    enabled = extras.newsLineEnabled,
                    description = stringResource(R.string.settings_general_activity_highlights_description),
                )
            }
        }
        item(key = "general-shortcuts") {
            HomeShortcutSettingsSection(state, preferences)
        }
    }
}

@Composable
internal fun DeviceTerminalPane(
    state: DeviceSettingsState,
    preferences: DeviceSettingsPreferences,
) {
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()
    val colors = PoracodeTheme.colors
    val previewShape = RoundedCornerShape(PoracodeRadius.chip)

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "terminal-behavior") {
            SettingsCard {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_terminal_collapse_composer),
                    checked = extras.collapseTerminalComposer,
                    onChange = extrasStore::setCollapseTerminalComposer,
                    description = stringResource(R.string.settings_terminal_collapse_composer_description),
                )
            }
        }
        item(key = "terminal-sizes") {
            SettingsCard {
                SettingsStepperRow(
                    stringResource(R.string.settings_agent_terminal_size),
                    state.agentTerminalTextSizeSp,
                    preferences::setAgentTerminalTextSizeSp,
                )
                HorizontalDivider(color = colors.hairlineSoft)
                SettingsStepperRow(
                    stringResource(R.string.settings_project_terminal_size),
                    state.projectTerminalTextSizeSp,
                    preferences::setProjectTerminalTextSizeSp,
                )
            }
        }
        item(key = "terminal-font") {
            SettingsSection(stringResource(R.string.settings_terminal_font)) {
                SettingsChoiceRow(
                    label = stringResource(R.string.settings_terminal_font_system),
                    selected = state.terminalFont == TerminalFontChoice.SystemMonospace,
                    onClick = { preferences.setTerminalFont(TerminalFontChoice.SystemMonospace) },
                )
                HorizontalDivider(color = colors.hairlineSoft)
                SettingsChoiceRow(
                    label = stringResource(R.string.settings_terminal_font_geist_mono),
                    selected = state.terminalFont == TerminalFontChoice.GeistMono,
                    onClick = { preferences.setTerminalFont(TerminalFontChoice.GeistMono) },
                )
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        stringResource(R.string.settings_terminal_font_preview),
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.muted,
                    )
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(previewShape)
                            .background(colors.background)
                            .border(1.dp, colors.hairlineSoft, previewShape)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                    ) {
                        Text(
                            text = "Aa Bb 0123456789",
                            fontFamily = FontFamily.Monospace,
                            fontSize = state.agentTerminalTextSizeSp.sp,
                            color = colors.foreground,
                        )
                    }
                }
            }
        }
    }
}
