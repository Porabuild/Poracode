package com.poracode.app

import android.app.Activity
import android.app.Instrumentation
import android.os.SystemClock

/**
 * Finishes [activity] and waits until its window is gone. After a test body
 * returns, the Compose rule runs one last frame on the instrumentation thread.
 * If the screen is still changing then, that frame collides with the main
 * thread's own and kills the process ("performMeasureAndLayout called during
 * measure layout").
 */
internal fun Instrumentation.finishAndAwaitDestroyed(activity: Activity) {
    runOnMainSync { activity.finish() }
    val deadline = SystemClock.uptimeMillis() + 30_000
    while (!activity.isDestroyed) {
        check(SystemClock.uptimeMillis() < deadline) { "$activity was not destroyed" }
        SystemClock.sleep(20)
    }
    // The window is removed in the same main-thread message that destroys it.
    runOnMainSync {}
}
