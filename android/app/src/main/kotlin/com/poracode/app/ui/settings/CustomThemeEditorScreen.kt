package com.poracode.app.ui.settings

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.model.RemoteJson
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeBannerTone
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeCenteredDetail
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.PoracodePaneHeader
import com.poracode.app.ui.components.PoracodeSegmentedControl
import com.poracode.app.ui.components.PoracodeStatusBanner
import com.poracode.app.ui.components.PoracodeSwitch
import com.poracode.app.ui.components.PoracodeTextField
import com.poracode.app.ui.components.rememberPredictiveBackModifier
import com.poracode.app.ui.theme.CustomThemeColorMath
import com.poracode.app.ui.theme.CustomThemeDocument
import com.poracode.app.ui.theme.CustomThemePalette
import com.poracode.app.ui.theme.NativeCustomTheme
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeTextStyles
import com.poracode.app.ui.theme.PoracodeTheme
import kotlinx.serialization.encodeToString

private val CustomThemePaletteSaver: Saver<CustomThemePalette, String> = Saver(
    save = { RemoteJson.encodeToString(it) },
    restore = { raw -> runCatching { RemoteJson.decodeFromString<CustomThemePalette>(raw) }.getOrNull() },
)

@Composable
internal fun CustomThemeEditorScreen(
    existing: NativeCustomTheme?,
    onSave: (NativeCustomTheme) -> Unit,
    onExport: ((CustomThemeDocument) -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val defaultName = stringResource(R.string.custom_theme_default_name)
    var name by rememberSaveable(existing?.id) {
        mutableStateOf(existing?.document?.label ?: defaultName)
    }
    var modeIndex by rememberSaveable(existing?.id) { mutableIntStateOf(1) }
    var lightPalette by rememberSaveable(existing?.id, stateSaver = CustomThemePaletteSaver) {
        mutableStateOf(existing?.document?.light ?: CustomThemePalette.DefaultLight)
    }
    var darkPalette by rememberSaveable(existing?.id, stateSaver = CustomThemePaletteSaver) {
        mutableStateOf(existing?.document?.dark ?: CustomThemePalette.DefaultDark)
    }
    var validationError by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    var pendingExportDoc by remember { mutableStateOf<CustomThemeDocument?>(null) }

    val exportLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.CreateDocument("application/json"),
    ) { uri ->
        val doc = pendingExportDoc
        pendingExportDoc = null
        if (uri == null || doc == null) return@rememberLauncherForActivityResult
        runCatching {
            val json = doc.exportJson()
            context.contentResolver.openOutputStream(uri)?.bufferedWriter(Charsets.UTF_8)?.use {
                it.write(json)
            }
        }
    }
    val triggerExport: (CustomThemeDocument) -> Unit = { doc ->
        if (onExport != null) {
            onExport(doc)
        } else {
            pendingExportDoc = doc
            exportLauncher.launch("${doc.label.trim().ifEmpty { "theme" }}.poracode-theme.json")
        }
    }

    val editingDark = modeIndex == 1
    val activePalette = if (editingDark) darkPalette else lightPalette
    val updatePalette: (CustomThemePalette) -> Unit = { updated ->
        validationError = false
        if (editingDark) darkPalette = updated else lightPalette = updated
    }
    val draftDocument = CustomThemeDocument(
        label = name,
        light = lightPalette,
        dark = darkPalette,
    )
    val previewColors = remember(activePalette, editingDark) {
        CustomThemeColorMath.toPoracodeColors(activePalette, isDark = editingDark)
    }
    val ratios = remember(activePalette, editingDark) {
        CustomThemeColorMath.ratios(activePalette, isDark = editingDark)
    }
    val backModifier = rememberPredictiveBackModifier(onBack = onCancel)

    Column(modifier = modifier.fillMaxSize().then(backModifier)) {
        PoracodePaneHeader(
            title = stringResource(
                if (existing == null) R.string.custom_theme_create
                else R.string.custom_theme_edit,
            ),
            horizontalPadding = 6.dp,
            leading = {
                PoracodeIconButton(
                    icon = PoracodeIcons.ArrowBack,
                    contentDescription = stringResource(R.string.back),
                    onClick = onCancel,
                )
            },
            trailing = {
                if (draftDocument.isValid()) {
                    PoracodeIconButton(
                        icon = PoracodeIcons.Download,
                        contentDescription = stringResource(R.string.custom_theme_export),
                        onClick = { triggerExport(draftDocument) },
                    )
                }
            },
        )
        PoracodeCenteredDetail(modifier = Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().imePadding(),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                item("name") {
                    SettingsCard {
                        PoracodeTextField(
                            value = name,
                            onValueChange = { name = it; validationError = false },
                            label = { Text(stringResource(R.string.custom_theme_name)) },
                            singleLine = true,
                        )
                        PoracodeSegmentedControl(
                            options = listOf(
                                stringResource(R.string.settings_appearance_light),
                                stringResource(R.string.settings_appearance_dark),
                            ),
                            selectedIndex = modeIndex,
                            onSelect = { modeIndex = it },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                item("preview") {
                    CustomThemePreviewCard(
                        colors = previewColors,
                        themeName = name.ifBlank { defaultName },
                    )
                }
                item("contrast") {
                    CustomThemeContrastCard(ratios)
                }
                item("colors") {
                    SettingsCard {
                        Text(
                            stringResource(R.string.custom_theme_hex_hint),
                            style = PoracodeTextStyles.rowDescription,
                            color = PoracodeTheme.colors.muted,
                        )
                        CustomThemePalette.Field.entries.forEach { field ->
                            CustomThemeHexFieldRow(
                                label = stringResource(field.labelRes()),
                                value = activePalette[field].orEmpty(),
                                placeholder = if (field.required) {
                                    "#000000"
                                } else {
                                    stringResource(R.string.custom_theme_automatic)
                                },
                                onValueChange = { updated ->
                                    updatePalette(activePalette.withField(field, updated))
                                },
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                stringResource(R.string.custom_theme_sidebar_fill),
                                style = MaterialTheme.typography.bodySmall,
                                color = PoracodeTheme.colors.foreground,
                                modifier = Modifier.weight(1f),
                            )
                            PoracodeSwitch(
                                checked = activePalette.sidebarFill == true,
                                onCheckedChange = { checked ->
                                    updatePalette(activePalette.copy(sidebarFill = checked))
                                },
                            )
                        }
                    }
                }
                if (validationError) {
                    item("error") {
                        PoracodeStatusBanner(
                            message = stringResource(R.string.custom_theme_validation_error),
                            tone = PoracodeBannerTone.Danger,
                        )
                    }
                }
                item("actions") {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (onDelete != null) {
                            PoracodeActionButton(
                                label = stringResource(R.string.custom_theme_delete),
                                variant = PoracodeButtonVariant.DangerOutlined,
                                onClick = { confirmDelete = true },
                                modifier = Modifier.weight(1f),
                            )
                        }
                        PoracodeActionButton(
                            label = stringResource(R.string.custom_theme_save_apply),
                            variant = PoracodeButtonVariant.PrimaryNeutral,
                            onClick = {
                                if (!draftDocument.isValid()) {
                                    validationError = true
                                } else {
                                    val target = existing?.copy(document = draftDocument)
                                        ?: NativeCustomTheme(document = draftDocument)
                                    onSave(target)
                                }
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }

    if (confirmDelete && onDelete != null) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text(stringResource(R.string.custom_theme_delete_title)) },
            text = {
                Text(
                    stringResource(
                        R.string.custom_theme_delete_message,
                        name.ifBlank { defaultName },
                    ),
                )
            },
            confirmButton = {
                PoracodeActionButton(
                    label = stringResource(R.string.custom_theme_delete),
                    variant = PoracodeButtonVariant.DangerOutlined,
                    onClick = {
                        confirmDelete = false
                        onDelete()
                    },
                )
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) {
                    Text(stringResource(R.string.cancel_pair_button))
                }
            },
        )
    }
}
