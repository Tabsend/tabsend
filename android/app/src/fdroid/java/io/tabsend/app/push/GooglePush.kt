package io.tabsend.app.push

import android.content.Context

/**
 * No Google push in the F-Droid build [PLANS.md P-37].
 *
 * The same face as the Play build's `GooglePush` (`src/play`), so the rest of the app is
 * written once, but every answer is "no": nothing is configured, there is no wake-up
 * forwarder to register with, no Play Services are asked about, and there is never a
 * registration to hold or delete. The build holds no Firebase or Play Services library at
 * all (`checkFdroidClasspath` in `build.gradle.kts` fails the build if one appears).
 *
 * What the app does without Google push is what it already does on a phone without Play
 * Services: with Instant delivery on, a foreground service holds the relay connection (a
 * permanent notification), and a poll chain every few minutes backs it up.
 */
object GooglePush {

    /** Never: this build carries no Firebase values. */
    val isConfigured: Boolean get() = false

    /** Never: with no Google push there is nobody to ring the phone, so no forwarder. */
    val forwarderUrl: String? get() = null

    @Suppress("UNUSED_PARAMETER")
    fun isAvailable(context: Context): Boolean = false

    /** "No Play Services" is the settled answer here, never "updating". */
    @Suppress("UNUSED_PARAMETER")
    fun playServices(context: Context): Boolean? = false

    /** Nothing was ever registered with Google. */
    @Suppress("UNUSED_PARAMETER")
    fun inUse(context: Context): Boolean = false

    @Suppress("UNUSED_PARAMETER")
    fun startIfInUse(context: Context) = Unit

    @Suppress("UNUSED_PARAMETER")
    suspend fun token(context: Context): String? = null

    /** There is nothing to delete, so forgetting is already done. */
    @Suppress("UNUSED_PARAMETER")
    suspend fun forget(context: Context): Boolean = true
}
