package com.poracode.app.ui.richchat

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.theme.PoracodeIcons
import com.poracode.app.ui.theme.PoracodeRadius
import com.poracode.app.ui.theme.PoracodeTheme

@Composable
internal fun InspectorTabButton(
    tab: RichChatRightPanelTab,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    val label = stringResource(tab.labelRes)
    Box(
        modifier = modifier
            .minimumInteractiveComponentSize()
            .height(44.dp)
            .clip(RoundedCornerShape(PoracodeRadius.control))
            .background(if (selected) colors.rowActive else Color.Transparent)
            .clickable(role = Role.Tab, onClick = onClick)
            .semantics {
                contentDescription = label
                this.selected = selected
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            tab.icon(),
            contentDescription = null,
            modifier = Modifier.size(17.dp),
            tint = if (selected) colors.foreground else colors.muted,
        )
    }
}

@Composable
internal fun InspectorOverflowButton(
    tabs: List<RichChatRightPanelTab>,
    activeTab: RichChatRightPanelTab,
    onSelect: (RichChatRightPanelTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PoracodeTheme.colors
    var expanded by remember { mutableStateOf(false) }
    val overflowSelected = activeTab in tabs
    val moreLabel = stringResource(R.string.home_more)
    Box(
        modifier = modifier
            .minimumInteractiveComponentSize()
            .height(44.dp)
            .clip(RoundedCornerShape(PoracodeRadius.control))
            .background(if (overflowSelected) colors.rowActive else Color.Transparent)
            .clickable(role = Role.Button, onClick = { expanded = true })
            .semantics {
                contentDescription = moreLabel
                selected = overflowSelected
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            if (overflowSelected) activeTab.icon() else PoracodeIcons.MoreHoriz,
            contentDescription = null,
            modifier = Modifier.size(17.dp),
            tint = if (overflowSelected) colors.foreground else colors.muted,
        )
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            tabs.forEach { tab ->
                DropdownMenuItem(
                    text = { Text(stringResource(tab.labelRes)) },
                    leadingIcon = {
                        Icon(
                            if (activeTab == tab) PoracodeIcons.Check else tab.icon(),
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        expanded = false
                        onSelect(tab)
                    },
                )
            }
        }
    }
}
