package io.tabsend.app.ui

import android.app.Activity

/**
 * How the account pages (sign-up, account, share) are reached from a release build, and
 * whether the account door shows at all [PLANS.md P-19, P-37].
 *
 * Each store build supplies its own, through `createLinkOut` in its source set:
 *  - `play` (`src/play`): Google Play's link-out program. The door shows only when Google says
 *    the link-out is available, and each page opens through Google's call, which adds its token.
 *  - `fdroid` (`src/fdroid`): nothing in between. The door always shows and each page opens as
 *    it is. F-Droid has no such program and the build holds no Google library.
 *
 * A debug build makes none (it opens the pages itself and shows the door everywhere).
 */
interface AccountLinkOut {
    /** True once this build may send the person to the account site. */
    val available: Boolean

    /** Find out whether it may (once per run). The door redraws through the `changed` callback. */
    fun check()

    /**
     * Open [url] the way this build must: [opened] gets the address to open (the caller opens it,
     * in its own sheet); [failed] means it could not be done. A person who closes a notice in
     * between gets neither.
     */
    fun open(activity: Activity, url: String, opened: (String) -> Unit, failed: () -> Unit)

    /** The screen is going away: let go of anything held. */
    fun close()
}
