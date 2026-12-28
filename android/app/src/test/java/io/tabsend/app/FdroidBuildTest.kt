package io.tabsend.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * What keeps the F-Droid build free of Google [PLANS.md P-37]. F-Droid accepts an app only if it
 * builds with no Google library. The real proof is `checkFdroidClasspath` (it reads the finished
 * library list); these read the source as written, so a slip fails here on any laptop in a
 * second, before a build is tried.
 */
class FdroidBuildTest {

    /** Gradle runs unit tests from the module directory; an IDE may run them from the root. */
    private fun file(path: String): File =
        listOf(File(path), File("app/$path"), File("android/app/$path")).first { it.exists() }

    private fun source(path: String): String = file(path).readText()

    private val gradle get() = source("build.gradle.kts")

    @Test
    fun `the F-Droid version code is the version written as major, minor, patch`() {
        val version = Regex("""val appVersion = "(\d+)\.(\d+)\.(\d+)"""").find(gradle)
        assertTrue("appVersion not found", version != null)
        val (major, minor, patch) = version!!.destructured
        val expected = major.toInt() * 10000 + minor.toInt() * 100 + patch.toInt()
        val written = Regex("""val fdroidVersionCode = (\d+)""").find(gradle)
        assertTrue("fdroidVersionCode not found", written != null)
        assertEquals(
            "fdroidVersionCode must follow appVersion (build.gradle.kts, P-37)",
            expected,
            written!!.groupValues[1].toInt(),
        )
    }

    @Test
    fun `the F-Droid flavour takes its version from the source, never from the build machine`() {
        val flavour = gradle.substringAfter("create(\"fdroid\")").substringBefore("\n        }")
        assertTrue(flavour.contains("versionCode = fdroidVersionCode"))
        assertTrue(flavour.contains("versionName = appVersion"))
    }

    @Test
    fun `Google libraries are in the Play flavour only, each on one line`() {
        val google = Regex("""com\.google\.firebase|com\.android\.billingclient|com\.google\.android\.gms|com\.google\.android\.play""")
        val lines = gradle.lines().filter { google.containsMatchIn(it) && !it.trim().startsWith("//") }
        assertTrue("the Play libraries are gone from build.gradle.kts", lines.isNotEmpty())
        for (line in lines) {
            // The dependency lines only: the checkFdroidClasspath list of banned groups is
            // quoted strings in a list, not a dependency.
            if (line.contains("Implementation(")) {
                assertTrue("not on playImplementation: $line", line.trim().startsWith("\"playImplementation\"("))
            }
        }
    }

    @Test
    fun `the shared source names no Google library`() {
        val root = file("src/main/java")
        val google = Regex("""^\s*import\s+(com\.google\.firebase|com\.google\.android\.gms|com\.android\.billingclient|com\.google\.android\.play)""")
        val offenders = root.walkTopDown()
            .filter { it.isFile && it.extension == "kt" }
            .filter { f -> f.readLines().any { google.containsMatchIn(it) } }
            .map { it.name }
            .toList()
        assertTrue("shared source imports a Google library: $offenders", offenders.isEmpty())
    }

    @Test
    fun `the shared manifest holds nothing of Firebase`() {
        val manifest = source("src/main/AndroidManifest.xml")
        assertFalse(manifest.contains("firebase", ignoreCase = true))
        assertFalse(manifest.contains("WakeMessagingService"))
        assertFalse(manifest.contains("com.google.android.gms"))
        // The Play flavour's manifest is where the wake-up service is declared.
        assertTrue(source("src/play/AndroidManifest.xml").contains(".push.WakeMessagingService"))
    }

    @Test
    fun `the F-Droid build answers no to Google push and yes to the account door`() {
        val push = source("src/fdroid/java/io/tabsend/app/push/GooglePush.kt")
        assertTrue(push.contains("val isConfigured: Boolean get() = false"))
        assertFalse(push.contains("import com.google"))
        val linkOut = source("src/fdroid/java/io/tabsend/app/ui/FdroidLinkOut.kt")
        assertTrue(linkOut.contains("override val available: Boolean get() = true"))
        assertFalse(linkOut.contains("import com.google"))
    }
}
