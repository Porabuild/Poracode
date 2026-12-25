package com.poracode.app.ui.repositories

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoriesResourceTest {
    @Test
    fun everyLocaleHasEveryStringWithItsPlaceholders() {
        val root = generateSequence(File(".").absoluteFile, File::getParentFile)
            .first { it.resolve("settings.gradle.kts").isFile && it.resolve("app").isDirectory }
            .resolve("app/src/main/res")
        val source = values(root.resolve("values/repositories.xml"))
        assertTrue(source.size >= 60)
        val locales = root.listFiles { file -> file.resolve("git_operations.xml").isFile }.orEmpty()
        assertEquals(13, locales.size)
        locales.forEach { locale ->
            val translated = values(locale.resolve("repositories.xml"))
            assertEquals(locale.name, source.keys, translated.keys)
            source.forEach { (key, value) ->
                val text = translated.getValue(key)
                assertTrue("${locale.name}/$key is empty", text.isNotBlank())
                assertEquals("${locale.name}/$key", placeholders(value), placeholders(text))
            }
        }
    }

    private fun placeholders(text: String) = PLACEHOLDER.findAll(text).map { it.value }.toSet()

    private fun values(file: File) =
        ENTRY.findAll(file.readText()).associate { it.groupValues[2] to it.groupValues[3] }

    private companion object {
        val ENTRY = Regex("""<(string|plurals) name="([^"]+)">(.*?)</\1>""", RegexOption.DOT_MATCHES_ALL)
        val PLACEHOLDER = Regex("""%(\d\$)?[sd]""")
    }
}
