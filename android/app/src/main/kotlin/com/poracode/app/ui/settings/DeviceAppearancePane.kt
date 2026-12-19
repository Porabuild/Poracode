package com.poracode.app.ui.settings

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.storage.DeviceAppearanceMode
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodeListRow
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeSheet
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.theme.CustomThemeStore
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import com.poracode.app.ui.theme.PoracodeThemePresets
import com.poracode.app.ui.theme.normalizeThemeId
import com.poracode.app.ui.theme.toThemePreset

@Composable
internal fun DeviceAppearancePane(
    state: DeviceSettingsState,
    preferences: DeviceSettingsPreferences,
    customThemes: CustomThemeStore? = null,
    onCreateCustomTheme: () -> Unit = {},
    onEditCustomTheme: (String) -> Unit = {},
) {
    val context = LocalContext.current
    val customThemeState = customThemes?.state?.collectAsStateWithLifecycle()?.value
    val customList = customThemeState?.themes.orEmpty()
    var showThemePicker by rememberSaveable { mutableStateOf(false) }
    var importError by rememberSaveable { mutableStateOf(false) }

    val importLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null || customThemes == null) return@rememberLauncherForActivityResult
        val raw = runCatching {
            context.contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
        }.getOrNull()
        if (raw == null) {
            importError = true
            return@rememberLauncherForActivityResult
        }
        customThemes.importJson(raw).fold(
            onSuccess = { saved ->
                importError = false
                preferences.setThemeId(saved.id)
            },
            onFailure = { importError = true },
        )
    }

    val selectedPreset = customList.firstOrNull { it.id == state.themeId }?.toThemePreset()
        ?: PoracodeThemePresets.firstOrNull { it.id == normalizeThemeId(state.themeId) }
        ?: PoracodeThemePresets.first()

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item {
            SettingsCard {
                Text(
                    stringResource(R.string.settings_appearance_mode),
                    style = PoracodeTextStyles.sheetTitle,
                    color = PoracodeTheme.colors.foreground,
                )
                Text(
                    stringResource(R.string.settings_appearance_mode_description),
                    style = PoracodeTextStyles.rowDescription,
                    color = PoracodeTheme.colors.muted,
                )
                PoracodeSegmentedControl(
                    options = DeviceAppearanceMode.entries.map { mode ->
                        stringResource(
                            when (mode) {
                                DeviceAppearanceMode.System -> R.string.settings_appearance_system
                                DeviceAppearanceMode.Light -> R.string.settings_appearance_light
                                DeviceAppearanceMode.Dark -> R.string.settings_appearance_dark
                            },
                        )
                    },
                    selectedIndex = DeviceAppearanceMode.entries.indexOf(state.appearanceMode),
                    onSelect = { preferences.setAppearanceMode(DeviceAppearanceMode.entries[it]) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        item {
            SettingsSection(title = stringResource(R.string.settings_theme)) {
                ThemePresetRow(
                    preset = selectedPreset,
                    selected = false,
                    onSelect = { showThemePicker = true },
                    trailingChevron = true,
                )
            }
        }
        if (customThemes != null) {
            item {
                SettingsSection(title = stringResource(R.string.custom_theme_section)) {
                    customList.forEach { custom ->
                        val preset = custom.toThemePreset()
                        PoracodeListRow(
                            onClick = { preferences.setThemeId(custom.id) },
                            containerColor = Color.Transparent,
                            contentPadding = PaddingValues(horizontal = 4.dp, vertical = 6.dp),
                        ) {
                            ThemeSwatch(preset)
                            Text(
                                preset.label,
                                Modifier.weight(1f),
                                style = PoracodeTextStyles.rowTitle,
                                color = PoracodeTheme.colors.foreground,
                                maxLines = 1,
                            )
                            if (state.themeId == custom.id) {
                                Icon(
                                    PoracodeIcons.Check,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                    tint = PoracodeTheme.colors.foreground,
                                )
                            }
                            if (customThemeState?.canEdit != false) {
                                PoracodeIconButton(
                                    icon = PoracodeIcons.Edit,
                                    contentDescription = stringResource(R.string.custom_theme_edit),
                                    onClick = { onEditCustomTheme(custom.id) },
                                    tint = PoracodeTheme.colors.muted,
                                    iconSize = 16.dp,
                                )
                            }
                        }
                    }
                    if (importError) {
                        PoracodeStatusBanner(
                            message = stringResource(R.string.custom_theme_import_error),
                            tone = PoracodeBannerTone.Danger,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        PoracodeActionButton(
                            label = stringResource(R.string.custom_theme_create),
                            icon = PoracodeIcons.Add,
                            variant = PoracodeButtonVariant.Tonal,
                            onClick = onCreateCustomTheme,
                            enabled = customThemeState?.canEdit != false &&
                                customList.size < CustomThemeStore.MAX_CUSTOM_THEMES,
                            modifier = Modifier.weight(1f),
                        )
                        PoracodeActionButton(
                            label = stringResource(R.string.custom_theme_import),
                            icon = PoracodeIcons.Upload,
                            variant = PoracodeButtonVariant.Outlined,
                            onClick = { importLauncher.launch(arrayOf("application/json", "*/*")) },
                            enabled = customThemeState?.canEdit != false &&
                                customList.size < CustomThemeStore.MAX_CUSTOM_THEMES,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        item {
            SettingsCard {
                AppearanceTextSizeRow(
                    value = state.chatTextSizeSp,
                    onChange = preferences::setChatTextSizeSp,
                )
            }
        }
        item {
            SettingsCard {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_appearance_colorful_project_badges),
                    description = stringResource(R.string.settings_appearance_colorful_project_badges_description),
                    checked = state.colorfulProjectBadges,
                    onChange = preferences::setColorfulProjectBadges,
                )
                HorizontalDivider(color = PoracodeTheme.colors.hairlineSoft)
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_appearance_translucent_sidebar),
                    description = stringResource(R.string.settings_appearance_translucent_sidebar_description),
                    checked = state.translucentSidebar,
                    onChange = preferences::setTranslucentSidebar,
                )
            }
        }
    }
    if (showThemePicker) {
        PoracodeSheet(
            onDismissRequest = { showThemePicker = false },
            title = stringResource(R.string.settings_theme),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 520.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                customList.forEach { custom ->
                    ThemePresetRow(
                        preset = custom.toThemePreset(),
                        selected = state.themeId == custom.id,
                        onSelect = {
                            preferences.setThemeId(custom.id)
                            showThemePicker = false
                        },
                    )
                }
                PoracodeThemePresets.forEach { preset ->
                    ThemePresetRow(
                        preset = preset,
                        selected = state.themeId == preset.id ||
                            (customList.none { it.id == state.themeId } &&
                                normalizeThemeId(state.themeId) == preset.id),
                        onSelect = {
                            preferences.setThemeId(preset.id)
                            showThemePicker = false
                        },
                    )
                }
            }
        }
    }
}
