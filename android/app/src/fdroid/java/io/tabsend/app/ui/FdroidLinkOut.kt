package io.tabsend.app.ui

import android.app.Activity
import android.content.Context

/**
 * The F-Droid build's way to the account site [PLANS.md P-37]: none in between.
 *
 * Google Play's link-out program, which gates the door and adds Google's token in the Play
 * build, does not exist here, and neither does the library that talks to it. The account
 * door shows in every F-Droid release build, and each page opens exactly as it is: no token,
 * no notice. A purchase made at the account site is simply a purchase at the account site.
 */
class FdroidLinkOut : AccountLinkOut {
    override val available: Boolean get() = true

    override fun check() = Unit

    override fun open(activity: Activity, url: String, opened: (String) -> Unit, failed: () -> Unit) {
        opened(url)
    }

    override fun close() = Unit
}

/** What `AccountFlow` asks for; the Play build has its own, in `src/play`. */
@Suppress("UNUSED_PARAMETER")
fun createLinkOut(context: Context, changed: () -> Unit): AccountLinkOut = FdroidLinkOut()
