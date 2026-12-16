package com.poracode.app.ui.richchat

import androidx.compose.runtime.staticCompositionLocalOf

/**
 * Handles chat links in-app when applicable. Returns true when consumed;
 * false keeps the regular system-browser flow.
 */
internal fun interface ChatLinkOpener {
    fun open(url: String): Boolean
}

internal val LocalChatLinkOpener = staticCompositionLocalOf<ChatLinkOpener?> { null }
