package com.poracode.app.ui.richchat

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.poracode.app.R
import com.poracode.app.ui.components.PoracodeCircleButton
import com.poracode.app.ui.theme.PoracodeIcons
import kotlinx.coroutines.launch

/** Keep the jump-to-bottom control anchored at bottom-end above the composer so it never covers transcript text. */
@Composable
internal fun RichTimelineScrollContainer(
    listState: LazyListState,
    initialScrollComplete: Boolean,
    modifier: Modifier = Modifier,
    bottomOverlayClearance: Dp = 0.dp,
    content: @Composable () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var followsBottom by remember(listState) { mutableStateOf(true) }
    val showJumpToBottom by remember(listState, initialScrollComplete) {
        derivedStateOf { initialScrollComplete && listState.canScrollForward }
    }
    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress to listState.canScrollForward }.collect { (scrolling, canScrollForward) ->
            if (scrolling || !canScrollForward) followsBottom = !canScrollForward
        }
    }
    LaunchedEffect(initialScrollComplete, bottomOverlayClearance) {
        if (initialScrollComplete && followsBottom) {
            val lastIndex = listState.layoutInfo.totalItemsCount - 1
            if (lastIndex >= 0) listState.scrollToItem(lastIndex)
        }
    }
    BoxWithConstraints(modifier.fillMaxSize()) {
        content()
        if (showJumpToBottom && maxHeight >= 180.dp) {
            PoracodeCircleButton(
                icon = PoracodeIcons.ArrowDown,
                contentDescription = stringResource(R.string.rich_chat_scroll_to_bottom),
                onClick = {
                    followsBottom = true
                    scope.launch {
                        val lastIndex = listState.layoutInfo.totalItemsCount - 1
                        if (lastIndex >= 0) listState.animateScrollToItem(lastIndex)
                    }
                },
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 12.dp, bottom = bottomOverlayClearance + 12.dp),
            )
        }
    }
}
