package com.poracode.app.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsHierarchyNavigationTest {
    @Test
    fun deviceDetailsReturnToTheDeviceIndex() {
        val deviceDetails = listOf(
            SettingsRoute.General,
            SettingsRoute.Appearance,
            SettingsRoute.Notifications,
            SettingsRoute.Audio,
            SettingsRoute.Terminal,
            SettingsRoute.KeyboardShortcuts,
            SettingsRoute.ReleaseNotes,
            SettingsRoute.Diagnostics,
        )

        deviceDetails.forEach { route ->
            assertEquals(SettingsRoute.DeviceIndex, route.parent())
            assertEquals(1, route.depth())
            assertFalse(route.isDesktopRoute())
        }
    }

    @Test
    fun desktopDetailsReturnThroughTheDesktopIndex() {
        val desktopDetails = SettingsRoute.entries - setOf(
            SettingsRoute.DeviceIndex,
            SettingsRoute.General,
            SettingsRoute.Appearance,
            SettingsRoute.Notifications,
            SettingsRoute.Audio,
            SettingsRoute.Terminal,
            SettingsRoute.KeyboardShortcuts,
            SettingsRoute.ReleaseNotes,
            SettingsRoute.Diagnostics,
            SettingsRoute.DesktopIndex,
        )

        assertTrue(SettingsRoute.Plugins in desktopDetails)
        assertTrue(SettingsRoute.Search in desktopDetails)
        assertTrue(SettingsRoute.Git in desktopDetails)
        assertTrue(SettingsRoute.Threads in desktopDetails)
        desktopDetails.forEach { route ->
            assertEquals(SettingsRoute.DesktopIndex, route.parent())
            assertEquals(2, route.depth())
            assertTrue(route.isDesktopRoute())
        }
        assertEquals(SettingsRoute.DeviceIndex, SettingsRoute.DesktopIndex.parent())
        assertTrue(SettingsRoute.DesktopIndex.isDesktopRoute())
        assertNull(SettingsRoute.DeviceIndex.parent())
    }

    @Test
    fun depthTracksTheHierarchySoTransitionsKnowDirection() {
        assertEquals(0, SettingsRoute.DeviceIndex.depth())
        SettingsRoute.entries.forEach { route ->
            val parent = route.parent() ?: return@forEach
            assertEquals(parent.depth() + 1, route.depth())
        }
    }
}
