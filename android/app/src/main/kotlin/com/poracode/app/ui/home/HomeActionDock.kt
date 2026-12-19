package com.poracode.app.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeIconButton
import com.poracode.app.ui.components.poracodeFloatingSurface
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeMetrics
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

/**
 * The PWA's floating bottom row: search lower leading, the "Plan, ask, build…"
 * capsule in the middle (preserving unsent draft preview + inline send), and
 * More lower trailing.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun HomeActionDock(
    newThreadEnabled: Boolean,
    searchVisible: Boolean,
    searchText: String,
    onSearchTextChange: (String) -> Unit,
    onToggleSearch: () -> Unit,
    onNewThread: () -> Unit,
    onMore: () -> Unit,
    modifier: Modifier = Modifier,
    draftPreview: String = "",
    onQuickSendDraft: (() -> Unit)? = null,
) {
    val colors = PoracodeTheme.colors
    val shape = RoundedCornerShape(PoracodeRadius.sheet)
    val hasDraft = draftPreview.isNotBlank()
    Box(
        modifier = modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .imePadding()
            .padding(
                start = PoracodeMetrics.pageInline,
                end = PoracodeMetrics.pageInline,
                bottom = PoracodeMetrics.floatingBottom,
                top = 8.dp,
            ),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 560.dp)
                .height(52.dp)
                .poracodeFloatingSurface(shape = shape)
                .padding(horizontal = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            PoracodeIconButton(
                icon = if (searchVisible) PoracodeIcons.Close else PoracodeIcons.Search,
                contentDescription = stringResource(R.string.home_search_threads),
                onClick = onToggleSearch,
                tint = if (searchVisible) colors.foreground else colors.muted,
            )
            if (searchVisible) {
                HomeSearchField(
                    value = searchText,
                    onValueChange = onSearchTextChange,
                    modifier = Modifier.weight(1f),
                )
            } else {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .height(48.dp)
                        .combinedClickable(
                            enabled = newThreadEnabled,
                            role = Role.Button,
                            onClick = onNewThread,
                        ),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .height(38.dp)
                            .clip(RoundedCornerShape(PoracodeRadius.control))
                            .background(colors.fieldBackground)
                            .padding(
                                start = 12.dp,
                                end = if (hasDraft && onQuickSendDraft != null) 4.dp else 12.dp,
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            if (hasDraft) draftPreview else stringResource(R.string.home_quick_compose_prompt),
                            style = MaterialTheme.typography.bodyMedium,
                            color = when {
                                !newThreadEnabled -> colors.muted.copy(alpha = 0.5f)
                                hasDraft -> colors.foreground
                                else -> colors.muted
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (hasDraft && newThreadEnabled && onQuickSendDraft != null) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(28.dp)
                                    .clip(CircleShape)
                                    .background(colors.accentSoft)
                                    .combinedClickable(role = Role.Button, onClick = onQuickSendDraft),
                            ) {
                                Icon(
                                    PoracodeIcons.ArrowUpward,
                                    contentDescription = stringResource(R.string.home_start),
                                    tint = colors.foreground,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                    }
                }
            }
            PoracodeIconButton(
                icon = PoracodeIcons.MoreHoriz,
                contentDescription = stringResource(R.string.home_more),
                onClick = onMore,
                tint = colors.muted,
            )
        }
    }
}

@Composable
private fun HomeSearchField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val focusRequester = remember { FocusRequester() }
    val label = stringResource(R.string.home_search_threads)
    LaunchedEffect(Unit) { focusRequester.requestFocus() }
    Row(
        modifier
            .height(38.dp)
            .clip(RoundedCornerShape(PoracodeRadius.control))
            .background(colors.fieldBackground)
            .padding(horizontal = 12.dp)
            .semantics { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (value.isEmpty()) {
                Text(
                    label,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.fieldPlaceholder,
                    maxLines = 1,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.foreground),
                cursorBrush = SolidColor(colors.foreground),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester),
            )
        }
    }
}
