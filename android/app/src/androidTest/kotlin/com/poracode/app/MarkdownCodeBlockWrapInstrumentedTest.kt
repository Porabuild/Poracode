package com.poracode.app

import android.content.ClipboardManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.ScrollAxisRange
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.poracode.app.ui.richchat.MarkdownCodeBlock
import com.poracode.app.ui.richchat.RichMarkdownBlock
import com.poracode.app.ui.theme.PoracodeTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Transcript fences default to wrapping and expose an accessible wrap toggle;
 * turning it off scrolls only the code line, leaving the card and toolbar fixed.
 */
@RunWith(AndroidJUnit4::class)
class MarkdownCodeBlockWrapInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val wrapLabel get() = context.getString(R.string.rich_chat_wrap_lines)
    private val copyLabel get() = context.getString(R.string.rich_chat_copy_code)

    @Test
    fun wrapToggleDefaultsOnAndExposesSwitchState() {
        setBlock()
        compose.onNodeWithContentDescription(wrapLabel)
            .assertIsDisplayed()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.On))
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
            .performClick()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.Off))
    }

    @Test
    fun wrappedCodeIsTallerThanUnwrappedCode() {
        setBlock()
        val wrapped = compose.onNodeWithText(CODE, useUnmergedTree = true)
            .assertIsDisplayed()
            .getUnclippedBoundsInRoot()
        assertTrue("wrapped width ${wrapped.width}", wrapped.width <= CARD_WIDTH)

        compose.onNodeWithContentDescription(wrapLabel).performClick()
        val unwrapped = compose.onNodeWithText(CODE, useUnmergedTree = true)
            .getUnclippedBoundsInRoot()
        assertTrue("wrapped height ${wrapped.height}", wrapped.height > unwrapped.height)
    }

    @Test
    fun unwrappedCodeScrollsOnGestureWhileToolbarStaysFixed() {
        setBlock()
        compose.onNodeWithContentDescription(wrapLabel).performClick()
        val toolbarBefore = compose.onNodeWithContentDescription(wrapLabel).getUnclippedBoundsInRoot()
        val copyBefore = compose.onNodeWithContentDescription(copyLabel).getUnclippedBoundsInRoot()

        val scrollable = compose.onNode(hasScrollAction(), useUnmergedTree = true)
        val range = horizontalRange(scrollable)
        assertTrue("no horizontal overflow", range.maxValue() > 0f)
        assertEquals(0f, range.value(), 0.5f)

        scrollable.performTouchInput { swipeLeft() }
        compose.waitForIdle()

        val overflow = range.maxValue()
        val offset = horizontalRange(scrollable).value()
        val toolbarAfter = compose.onNodeWithContentDescription(wrapLabel).getUnclippedBoundsInRoot()
        val copyAfter = compose.onNodeWithContentDescription(copyLabel).getUnclippedBoundsInRoot()
        println(
            "MARKDOWN_WRAP_SCROLL overflow=$overflow before=0.0 after=$offset " +
                "toolbarBefore=$toolbarBefore toolbarAfter=$toolbarAfter " +
                "copyBefore=$copyBefore copyAfter=$copyAfter",
        )
        assertTrue("offset $offset", offset > 0f)
        assertSameBounds(toolbarBefore, toolbarAfter)
        assertSameBounds(copyBefore, copyAfter)
    }

    @Test
    fun fencesKeepIndependentWrapStateAndCopyActions() {
        compose.setContent {
            PoracodeTheme {
                Box(Modifier.width(CARD_WIDTH)) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        MarkdownCodeBlock(RichMarkdownBlock.Code("kotlin", FIRST_CODE))
                        MarkdownCodeBlock(RichMarkdownBlock.Code("kotlin", SECOND_CODE))
                    }
                }
            }
        }
        val toggles = compose.onAllNodesWithContentDescription(wrapLabel)
        toggles.assertCountEquals(2)
        compose.onAllNodesWithContentDescription(copyLabel).assertCountEquals(2)

        toggles[0].performClick()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.Off))
        toggles[1].assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.On))

        val clipboard = requireNotNull(context.getSystemService(ClipboardManager::class.java))
        compose.onAllNodesWithContentDescription(copyLabel)[0].performClick()
        compose.waitForIdle()
        assertEquals(FIRST_CODE, clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        compose.onNodeWithText(SECOND_CODE, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun embeddedCodeWithoutCopyActionHasNoToggle() {
        compose.setContent {
            PoracodeTheme {
                Box(Modifier.width(CARD_WIDTH)) {
                    MarkdownCodeBlock(
                        RichMarkdownBlock.Code("html", "<div>preview</div>"),
                        showsCopyAction = false,
                    )
                }
            }
        }
        compose.onNodeWithContentDescription(wrapLabel).assertDoesNotExist()
        compose.onNodeWithContentDescription(
            context.getString(R.string.rich_chat_copy_code),
        ).assertDoesNotExist()
    }

    private fun horizontalRange(node: SemanticsNodeInteraction): ScrollAxisRange =
        node.fetchSemanticsNode().config.getOrNull(SemanticsProperties.HorizontalScrollAxisRange)
            ?: error("Missing horizontal scroll semantics")

    private fun assertSameBounds(before: DpRect, after: DpRect) {
        assertEquals(before.left.value, after.left.value, 0.5f)
        assertEquals(before.top.value, after.top.value, 0.5f)
        assertEquals(before.width.value, after.width.value, 0.5f)
        assertEquals(before.height.value, after.height.value, 0.5f)
    }

    private fun setBlock() {
        compose.setContent {
            PoracodeTheme {
                Box(Modifier.width(CARD_WIDTH)) {
                    MarkdownCodeBlock(RichMarkdownBlock.Code("kotlin", CODE))
                }
            }
        }
    }

    private companion object {
        val CARD_WIDTH = 320.dp
        const val CODE =
            "val message = \"This deliberately long line proves the fence wraps at the card edge when enabled\""
        const val FIRST_CODE =
            "val first = \"The first fence keeps its own wrap state and copy text across the toolbar\""
        const val SECOND_CODE =
            "val second = \"The second fence stays wrapped when the first fence is toggled off\""
    }
}
