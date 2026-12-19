package com.poracode.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.poracode.app.R
import com.poracode.app.model.settings.HostSettingsPatch
import com.poracode.app.model.settings.HostSettingsSnapshot
import com.poracode.app.session.settings.SettingsHostInformationEntry
import com.poracode.app.session.settings.SettingsInformationSlot
import com.poracode.app.storage.DeviceSettingsPreferences
import com.poracode.app.storage.DeviceSettingsState
import com.poracode.app.ui.components.PoracodeActionButton
import com.poracode.app.ui.components.PoracodeButtonVariant
import com.poracode.app.ui.components.PoracodeStepperRow
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/**
 * Host + Device Git settings matching Desktop/PWA `GitSettings.tsx`:
 * - This device: Default Create PR action
 * - Host: Default PR automation + Merge method
 */
@Composable
internal fun SettingsGitPane(
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    leaseKey: String?,
    onSaveHost: (HostSettingsPatch) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()
    val baseline = projectWorkspace(entry?.settings)
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)

    var prAutomation by rememberSaveable(leaseKey) {
        mutableStateOf(baseline?.prAutomationDefault ?: SettingsWorkspaceDraft.PR_AUTOMATION_OFF)
    }
    var prMergeMethod by rememberSaveable(leaseKey) {
        mutableStateOf(baseline?.prMergeMethod ?: SettingsWorkspaceDraft.PR_MERGE_METHOD_MERGE)
    }
    var syncedKey by rememberSaveable(leaseKey) { mutableStateOf("") }
    val baselineKey = baseline?.let { "${it.prAutomationDefault}|${it.prMergeMethod}" }.orEmpty()
    LaunchedEffect(baselineKey) {
        if (baseline != null && baselineKey != syncedKey) {
            prAutomation = baseline.prAutomationDefault
            prMergeMethod = baseline.prMergeMethod
            syncedKey = baselineKey
        }
    }

    val hostEnabled = access.canWrite && !mutation.settingsSaving && baseline != null
    val hostDirty = baseline != null &&
        (prAutomation != baseline.prAutomationDefault || prMergeMethod != baseline.prMergeMethod)

    LazyColumn(
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "git-device") {
            SettingsSection(stringResource(R.string.settings_git_this_device)) {
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_git_default_create_pr),
                    value = extras.defaultCreatePrAction,
                    options = listOf(
                        SettingsLocalExtrasState.CREATE_PR to stringResource(R.string.settings_git_create_pr),
                        SettingsLocalExtrasState.CREATE_DRAFT_PR to stringResource(R.string.settings_git_create_draft_pr),
                        SettingsLocalExtrasState.CREATE_AND_MERGE to stringResource(R.string.settings_git_create_and_merge),
                    ),
                    enabled = true,
                    onSelect = extrasStore::setDefaultCreatePrAction,
                )
            }
        }
        if (loading) item(key = "git-loading") { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item(key = "git-failure") { SettingsFailure(failure, onRetry) }
        if (baseline != null) {
            item(key = "git-host") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SettingsSection(stringResource(R.string.settings_git_host_section)) {
                        SettingsDropdownRow(
                            label = stringResource(R.string.settings_workspace_default_action),
                            value = prAutomation,
                            options = listOf(
                                SettingsWorkspaceDraft.PR_AUTOMATION_OFF to stringResource(R.string.settings_workspace_action_off),
                                SettingsWorkspaceDraft.PR_AUTOMATION_FIX to stringResource(R.string.settings_workspace_action_fix),
                                SettingsWorkspaceDraft.PR_AUTOMATION_MERGE to stringResource(R.string.settings_workspace_action_merge),
                            ),
                            enabled = hostEnabled,
                        ) { prAutomation = it }
                        SettingsDropdownRow(
                            label = stringResource(R.string.settings_workspace_merge_method),
                            value = prMergeMethod,
                            options = listOf(
                                SettingsWorkspaceDraft.PR_MERGE_METHOD_MERGE to stringResource(R.string.settings_workspace_merge_method_merge),
                                SettingsWorkspaceDraft.PR_MERGE_METHOD_SQUASH to stringResource(R.string.settings_workspace_merge_method_squash),
                                SettingsWorkspaceDraft.PR_MERGE_METHOD_REBASE to stringResource(R.string.settings_workspace_merge_method_rebase),
                            ),
                            enabled = hostEnabled,
                        ) { prMergeMethod = it }
                    }
                    PoracodeActionButton(
                        label = stringResource(
                            if (mutation.settingsSaving) R.string.settings_saving
                            else R.string.settings_save_preferences,
                        ),
                        variant = PoracodeButtonVariant.PrimaryNeutral,
                        enabled = hostEnabled && hostDirty,
                        onClick = {
                            val fields = buildJsonObject {
                                if (prAutomation != baseline.prAutomationDefault) {
                                    put("prAutomationDefault", prAutomation)
                                }
                                if (prMergeMethod != baseline.prMergeMethod) {
                                    put("prMergeMethod", prMergeMethod)
                                }
                            }
                            if (fields.isNotEmpty()) onSaveHost(HostSettingsPatch.from(fields))
                        },
                        modifier = Modifier.align(Alignment.End),
                    )
                    if (!access.canWrite) {
                        Text(
                            stringResource(R.string.settings_write_denied),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    SettingsMutationMessage(mutation.settingsOutcome)
                }
            }
        }
    }
}

internal data class SettingsThreadsHostDraft(
    val showAllPermissionModes: Boolean? = null,
    val staleThreadUnloadMinutes: Int? = null,
    val autoArchiveDoneAfterDays: Int? = null,
    val autoMarkDoneOnPrMerge: Boolean? = null,
) {
    companion object {
        fun from(snapshot: HostSettingsSnapshot?): SettingsThreadsHostDraft? {
            val raw = snapshot?.settings ?: return null
            return SettingsThreadsHostDraft(
                showAllPermissionModes = (raw["showAllPermissionModes"] as? JsonPrimitive)?.booleanOrNull,
                staleThreadUnloadMinutes = (raw["staleThreadUnloadMinutes"] as? JsonPrimitive)?.intOrNull,
                autoArchiveDoneAfterDays = (raw["autoArchiveDoneAfterDays"] as? JsonPrimitive)?.intOrNull,
                autoMarkDoneOnPrMerge = (raw["autoMarkDoneOnPrMerge"] as? JsonPrimitive)?.booleanOrNull,
            )
        }
    }
}

/**
 * Host + Device Threads settings matching Desktop/PWA `ThreadSettings.tsx`:
 * - This device: Follow-up behavior, Open GitHub PRs in Poracode, Default thread removal, Confirm delete
 * - Host: Show all permission modes, Unload idle threads, Auto-archive done threads, Mark done on PR merge
 */
@Composable
internal fun SettingsThreadsPane(
    localSettings: DeviceSettingsState,
    deviceSettings: DeviceSettingsPreferences,
    entry: SettingsHostInformationEntry?,
    access: SettingsUiAccess,
    mutation: SettingsMutationState,
    onSaveHost: (HostSettingsPatch) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val extrasStore = rememberSettingsLocalExtrasStore()
    val extras by extrasStore.state.collectAsStateWithLifecycle()
    val hostDraft = SettingsThreadsHostDraft.from(entry?.settings)
    val loading = SettingsInformationSlot.Settings in entry?.loading.orEmpty()
    val failure = entry?.failures?.get(SettingsInformationSlot.Settings)
    val hostEnabled = access.canWrite && !mutation.settingsSaving

    LazyColumn(
        modifier = modifier.fillMaxSize().padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "threads-device") {
            SettingsSection(stringResource(R.string.settings_git_this_device)) {
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_threads_follow_up),
                    value = extras.threadFollowUpBehavior,
                    options = listOf(
                        SettingsLocalExtrasState.FOLLOW_UP_STEER to stringResource(R.string.settings_threads_follow_up_steer),
                        SettingsLocalExtrasState.FOLLOW_UP_QUEUE to stringResource(R.string.settings_threads_follow_up_queue),
                    ),
                    enabled = true,
                    onSelect = extrasStore::setThreadFollowUpBehavior,
                )
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_open_github_pull_requests_in_poracode),
                    checked = localSettings.openGithubPullRequestsInPoracode,
                    onChange = deviceSettings::setOpenGithubPullRequestsInPoracode,
                    description = stringResource(R.string.settings_open_github_pull_requests_in_poracode_description),
                )
                SettingsDropdownRow(
                    label = stringResource(R.string.settings_threads_remove_action),
                    value = extras.threadRemoveAction,
                    options = listOf(
                        SettingsLocalExtrasState.REMOVE_ARCHIVE to stringResource(R.string.settings_threads_remove_archive),
                        SettingsLocalExtrasState.REMOVE_DELETE to stringResource(R.string.settings_threads_remove_delete),
                    ),
                    enabled = true,
                    onSelect = extrasStore::setThreadRemoveAction,
                )
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_threads_confirm_delete),
                    checked = extras.confirmDeleteThreads,
                    onChange = extrasStore::setConfirmDeleteThreads,
                )
            }
        }
        if (loading) item(key = "threads-loading") { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (failure != null) item(key = "threads-failure") { SettingsFailure(failure, onRetry) }
        if (hostDraft != null) {
            item(key = "threads-host") {
                SettingsSection(stringResource(R.string.settings_git_host_section)) {
                    SettingsSwitchRow(
                        label = stringResource(R.string.settings_agents_show_all_permission_modes),
                        description = stringResource(R.string.settings_agents_show_all_permission_modes_description),
                        checked = hostDraft.showAllPermissionModes ?: false,
                        enabled = hostEnabled,
                        onChange = { next ->
                            onSaveHost(HostSettingsPatch.from(buildJsonObject { put("showAllPermissionModes", next) }))
                        },
                    )
                    val unloadMinutes = hostDraft.staleThreadUnloadMinutes ?: 30
                    val unloadLabel = stringResource(R.string.settings_threads_unload_idle)
                    PoracodeStepperRow(
                        label = unloadLabel,
                        valueText = unloadMinutes.toString(),
                        canDecrement = unloadMinutes > 0,
                        canIncrement = unloadMinutes < 240,
                        onDecrement = {
                            val next = (unloadMinutes - 5).coerceAtLeast(0)
                            onSaveHost(HostSettingsPatch.from(buildJsonObject { put("staleThreadUnloadMinutes", next) }))
                        },
                        onIncrement = {
                            val next = (unloadMinutes + 5).coerceAtMost(240)
                            onSaveHost(HostSettingsPatch.from(buildJsonObject { put("staleThreadUnloadMinutes", next) }))
                        },
                        decrementContentDescription = stringResource(R.string.settings_stepper_decrease, unloadLabel),
                        incrementContentDescription = stringResource(R.string.settings_stepper_increase, unloadLabel),
                        enabled = hostEnabled,
                    )
                    val archiveDays = hostDraft.autoArchiveDoneAfterDays ?: 0
                    val archiveLabel = stringResource(R.string.settings_threads_auto_archive_days)
                    PoracodeStepperRow(
                        label = archiveLabel,
                        valueText = archiveDays.toString(),
                        canDecrement = archiveDays > 0,
                        canIncrement = archiveDays < 90,
                        onDecrement = {
                            val next = (archiveDays - 1).coerceAtLeast(0)
                            onSaveHost(HostSettingsPatch.from(buildJsonObject { put("autoArchiveDoneAfterDays", next) }))
                        },
                        onIncrement = {
                            val next = (archiveDays + 1).coerceAtMost(90)
                            onSaveHost(HostSettingsPatch.from(buildJsonObject { put("autoArchiveDoneAfterDays", next) }))
                        },
                        decrementContentDescription = stringResource(R.string.settings_stepper_decrease, archiveLabel),
                        incrementContentDescription = stringResource(R.string.settings_stepper_increase, archiveLabel),
                        enabled = hostEnabled,
                    )
                    SettingsSwitchRow(
                        label = stringResource(R.string.settings_threads_mark_done_pr_merge),
                        checked = hostDraft.autoMarkDoneOnPrMerge ?: false,
                        enabled = hostEnabled,
                        onChange = { next ->
                            onSaveHost(HostSettingsPatch.from(buildJsonObject { put("autoMarkDoneOnPrMerge", next) }))
                        },
                    )
                }
            }
        }
    }
}
