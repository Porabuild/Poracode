package com.poracode.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.findRootCoordinates
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.core.content.ContextCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import com.poracode.app.wirelab.WireLabArgs
import com.poracode.app.wirelab.WireLabControl
import java.io.FileInputStream
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Transcript image lightbox device journey against the shared wire-lab fixture; the Android
 * counterpart of the iOS `testTranscriptImageGalleryPagesAndRetainsSelectionAcrossDisplays`.
 *
 * The `transcript-image-gallery-ready` checkpoint finishes the primary fixture thread with the
 * caption "The transcript image is ready." and two inline PNG images. The journey opens the first,
 * then drives the real pager / thumbnail strip / swipe-down-to-close / zoom gestures through
 * Compose touch injection (the same pointer pipeline as a finger) and asserts the visible `N / M`
 * counter, so it uses only semantics the product already exposes.
 *
 * Evidence: shell-owned screenshots of the open lightbox at rest and mid swipe-down are left in
 * `/data/local/tmp` (Orchestrator clears app data after each test, not the shell's files).
 */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 37)
class Android37ImageLightboxInstrumentedTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val application get() = context.applicationContext as PoracodeApplication
    private lateinit var control: WireLabControl
    private var launchedActivity: MainActivity? = null

    private val caption = "The transcript image is ready."
    private val imageDescription = "Conversation image"

    @Before
    fun setup() {
        assertEquals(37, Build.VERSION.SDK_INT)
        control = WireLabControl(WireLabArgs.controlBaseUrl(), WireLabArgs.capability())
        application.session.cancelPendingPair()
        control.reset()
        control.checkpoint("transcript-image-gallery-ready")
    }

    @After
    fun tearDown() {
        launchedActivity?.let { instrumentation.runOnMainSync { it.finish() } }
    }

    @Test
    fun imageLightboxPagesDismissesAndZoomsOnDevice() {
        pairAndOpenFixtureThread()
        openFirstTranscriptImage()
        assertCounter(1)
        // Both strip tiles exist and the opened image's tile is the selected one.
        waitForNode(hasContentDescription("Image 1 of 2"))
        waitForNode(hasContentDescription("Image 2 of 2"))
        compose.onNode(hasContentDescription("Image 1 of 2")).assertIsSelected()
        // The page image is decoded and laid out before the at-rest frame is captured.
        compose.waitUntil(20_000) { lightboxImageBounds() != null }
        compose.waitForIdle()
        captureScreenshot("poracode-lightbox-rest")

        // Swipe left pages forward, swipe right pages back.
        dialog().performTouchInput { swipeLeft() }
        waitForCounter(2)
        compose.onNode(hasContentDescription("Image 2 of 2")).assertIsSelected()
        dialog().performTouchInput { swipeRight() }
        waitForCounter(1)
        compose.onNode(hasContentDescription("Image 1 of 2")).assertIsSelected()

        // Paging stops at the first image instead of wrapping.
        dialog().performTouchInput { swipeRight() }
        compose.waitForIdle()
        assertCounter(1)

        // The thumbnail strip selects pages too.
        compose.onNode(hasContentDescription("Image 2 of 2")).performClick()
        waitForCounter(2)
        compose.onNode(hasContentDescription("Image 2 of 2")).assertIsSelected()

        // A short, slow vertical drag with a hold before release springs back and never pages.
        slowDrag(fraction = 0.05f, steps = 10, stepDelayMillis = 60, holdMillis = 400)
        compose.waitForIdle()
        assertLightboxOpen()
        assertCounter(2)
        assertTrue("the page must settle back to rest", lightboxImageBounds() != null)

        // A deeper held drag (still below the commit distance): capture the frame mid-drag with a
        // system-level swipe, then confirm the release springs back instead of closing.
        // Same page at rest first, so the two frames compare like for like. `waitForIdle` returns once
        // the snap-back's state has settled, a frame or two before the screen shows it: wait it out.
        Thread.sleep(1_000)
        captureScreenshot("poracode-lightbox-rest-page2")
        captureMidSwipeDownAndRelease()
        compose.waitForIdle()
        assertLightboxOpen()
        assertCounter(2)

        // A fast swipe down closes the lightbox and reveals the transcript.
        dialog().performTouchInput {
            swipeDown(startY = height * 0.35f, endY = height * 0.85f, durationMillis = 150)
        }
        compose.waitUntil(20_000) { !lightboxOpen() }
        compose.waitUntil(20_000) { hasCaption() && transcriptImages() == 2 }
        assertFalse("the counter must be gone", hasText("1 / 2") || hasText("2 / 2"))

        // Reopen: a double tap zooms, and a vertical drag on the zoomed page pans instead of dismissing.
        openFirstTranscriptImage()
        assertCounter(1)
        compose.waitUntil(20_000) { lightboxImageBounds() != null }
        compose.waitForIdle()
        val fitWidth = lightboxImageBounds()!!.width
        dialog().performTouchInput { doubleClick(Offset(centerX, height * 0.45f)) }
        try {
            compose.waitUntil(10_000) { (lightboxImageBounds()?.width ?: 0f) > fitWidth * 1.5f }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            captureScreenshot("poracode-lightbox-failure")
            throw AssertionError(
                "Double tap did not zoom: fit width $fitWidth, now ${lightboxImageBounds()}",
                failure,
            )
        }
        compose.waitForIdle()
        val zoomedWidth = lightboxImageBounds()!!.width
        dialog().performTouchInput {
            swipeDown(startY = height * 0.35f, endY = height * 0.85f, durationMillis = 150)
        }
        compose.waitForIdle()
        assertLightboxOpen()
        assertCounter(1)
        assertTrue(
            "a zoomed vertical drag must pan, keeping the image zoomed",
            (lightboxImageBounds()?.width ?: 0f) > fitWidth * 1.5f,
        )
        assertEquals("pan must not change the zoom", zoomedWidth, lightboxImageBounds()!!.width, 1f)

        // A second double tap returns to fit, and then the same fast swipe closes again.
        dialog().performTouchInput { doubleClick(Offset(centerX, height * 0.45f)) }
        compose.waitUntil(20_000) { (lightboxImageBounds()?.width ?: 0f) < fitWidth * 1.1f }
        compose.waitForIdle()
        dialog().performTouchInput {
            swipeDown(startY = height * 0.35f, endY = height * 0.85f, durationMillis = 150)
        }
        compose.waitUntil(20_000) { !lightboxOpen() }
    }

    private fun pairAndOpenFixtureThread() {
        shell("pm grant ${context.packageName} ${Manifest.permission.ACCESS_LOCAL_NETWORK}")
        assertEquals(
            PackageManager.PERMISSION_GRANTED,
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_LOCAL_NETWORK),
        )
        val pairing = control.pairingUrl("primary")
        val token = Uri.parse(pairing.getString("pairingUrl")).fragment!!.removePrefix("token=")
        launchedActivity = instrumentation.startActivitySync(
            Intent(
                Intent.ACTION_VIEW,
                Uri.parse(
                    "poracode://pair?host=" + Uri.encode(WireLabArgs.emulatorAliasBaseUrl()) +
                        "#token=" + token,
                ),
                context,
                MainActivity::class.java,
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        ) as MainActivity
        instrumentation.waitForIdleSync()
        if (waitForTextIfPresent(context.getString(R.string.confirm_pair_title), 20_000L)) {
            compose.onNodeWithText(context.getString(R.string.confirm_pair_button)).performClick()
        }
        waitUntilDumping("project list", 30_000) { hasText("Fixture Project") }
        compose.onNodeWithText("Fixture thread").performClick()
        waitUntilDumping("transcript caption", 20_000) { hasCaption() }
        waitUntilDumping("selected thread", 20_000) {
            application.richChat.chat.state.value.selection?.threadId == "thread-fixture-001"
        }
        // Both transcript images load their card bytes before the first one is tapped.
        waitUntilDumping("two transcript images", 30_000) { transcriptImages() == 2 }
    }

    private fun openFirstTranscriptImage() {
        compose.onAllNodes(transcriptImage())[0].performClick()
        compose.waitUntil(20_000) { lightboxOpen() }
    }

    private fun transcriptImage() =
        hasContentDescription(imageDescription) and !hasAnyAncestor(isDialog())

    private fun transcriptImages(): Int = runCatching {
        compose.onAllNodes(transcriptImage()).fetchSemanticsNodes().size
    }.getOrDefault(0)

    private fun dialog() = compose.onNode(isDialog())

    private fun lightboxOpen(): Boolean = runCatching {
        compose.onAllNodes(isDialog()).fetchSemanticsNodes().isNotEmpty()
    }.getOrDefault(false)

    private fun assertLightboxOpen() {
        assertTrue("the lightbox must stay open", lightboxOpen())
        assertTrue("the counter must stay visible", hasText("1 / 2") || hasText("2 / 2"))
    }

    /**
     * Bounds of the page image under the dialog's center, in the dialog root, with the zoom
     * transform applied but without the page's own clip (a zoomed image would otherwise read as
     * exactly the viewport).
     */
    private fun lightboxImageBounds(): androidx.compose.ui.geometry.Rect? = runCatching {
        val center = dialog().fetchSemanticsNode().boundsInRoot.center
        val node = compose.onAllNodes(hasContentDescription(imageDescription) and hasAnyAncestor(isDialog()))
            .fetchSemanticsNodes()
            .firstOrNull { it.boundsInRoot.contains(center) }
        node?.layoutInfo?.coordinates?.let { coordinates ->
            coordinates.findRootCoordinates().localBoundingBoxOf(coordinates, clipBounds = false)
        }
    }.getOrNull()

    private fun assertCounter(position: Int) {
        assertTrue("expected $position / 2", hasText("$position / 2"))
        assertFalse("must not also show ${3 - position} / 2", hasText("${3 - position} / 2"))
    }

    private fun waitForCounter(position: Int) {
        compose.waitUntil(20_000) { hasText("$position / 2") }
        compose.waitForIdle()
        assertCounter(position)
    }

    private fun slowDrag(fraction: Float, steps: Int, stepDelayMillis: Long, holdMillis: Long) {
        dialog().performTouchInput {
            val start = Offset(centerX, height * 0.4f)
            val end = Offset(centerX, height * (0.4f + fraction))
            down(start)
            for (step in 1..steps) {
                moveTo(start + (end - start) * (step / steps.toFloat()), delayMillis = stepDelayMillis)
            }
            advanceEventTime(holdMillis)
            up()
        }
    }

    /**
     * A system-level 13%-of-height slow swipe (below the 15% commit distance, far below the flick
     * speed). The frame is captured while the finger is still down; the release springs back.
     */
    private fun captureMidSwipeDownAndRelease() {
        val (width, height) = Regex("(\\d+)x(\\d+)").find(shell("wm size"))!!.destructured
            .let { (w, h) -> w.toInt() to h.toInt() }
        val x = width / 2
        val startY = (height * 0.4f).toInt()
        val endY = (height * 0.53f).toInt()
        val swipe = instrumentation.uiAutomation.executeShellCommand("input swipe $x $startY $x $endY 3600")
        // `input` needs ~0.5 s to start, so the finger is mid-drag well before the swipe ends.
        Thread.sleep(3_000)
        captureScreenshot("poracode-lightbox-mid-swipe-dismiss")
        // Drain the shell stream so the swipe has finished before the test continues.
        swipe.use { FileInputStream(it.fileDescriptor).use { input -> input.readBytes() } }
    }

    /** [androidx.compose.ui.test.junit4.ComposeTestRule.waitUntil] that reports the visible tree on timeout. */
    private fun waitUntilDumping(what: String, timeoutMs: Long, condition: () -> Boolean) {
        try {
            compose.waitUntil(timeoutMs, condition)
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            captureScreenshot("poracode-lightbox-failure")
            val tree = runCatching {
                compose.onAllNodes(androidx.compose.ui.test.SemanticsMatcher("any") { true })
                    .fetchSemanticsNodes()
                    .joinToString("\n") { it.config.toString() }
            }.getOrElse { "tree unavailable: $it" }
            throw AssertionError("Timed out waiting for $what. Visible nodes:\n${tree.take(3_000)}", failure)
        }
    }

    /** The caption shares one text node with the image names, so it matches by substring. */
    private fun hasCaption(): Boolean = runCatching {
        compose.onAllNodes(androidx.compose.ui.test.hasText(caption, substring = true))
            .fetchSemanticsNodes()
    }.getOrDefault(emptyList()).isNotEmpty()

    private fun hasText(text: String): Boolean = runCatching {
        compose.onAllNodesWithText(text).fetchSemanticsNodes()
    }.getOrDefault(emptyList()).isNotEmpty()

    private fun waitForNode(matcher: androidx.compose.ui.test.SemanticsMatcher) {
        compose.waitUntil(20_000) {
            runCatching { compose.onAllNodes(matcher).fetchSemanticsNodes() }
                .getOrDefault(emptyList()).isNotEmpty()
        }
    }

    private fun waitForTextIfPresent(text: String, timeoutMs: Long): Boolean = runCatching {
        compose.waitUntil(timeoutMs) { hasText(text) }
        true
    }.getOrDefault(false)

    private fun captureScreenshot(name: String) {
        shell("screencap -p /data/local/tmp/$name.png")
    }

    private fun shell(command: String): String {
        val descriptor = instrumentation.uiAutomation.executeShellCommand(command)
        return descriptor.use {
            FileInputStream(it.fileDescriptor).use { input ->
                input.readBytes().toString(Charsets.UTF_8)
            }
        }
    }
}
