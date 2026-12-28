package io.tabsend.app

import android.app.Activity
import io.tabsend.app.push.GooglePush
import io.tabsend.app.ui.FdroidLinkOut
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The F-Droid build's stand-ins for the two places the Play build talks to Google [P-37]. */
class FdroidLinkOutTest {

    @Test
    fun `the account door shows at once and a page opens exactly as it is`() {
        val linkOut = FdroidLinkOut()
        assertTrue(linkOut.available)
        linkOut.check()
        var opened: String? = null
        var failed = false
        val url = "https://account.tabsend.org/start?from=app#n=abc"
        linkOut.open(Activity(), url, { opened = it }, { failed = true })
        // No token added, no notice, nothing to fail.
        assertEquals(url, opened)
        assertFalse(failed)
        linkOut.close()
    }

    @Test
    fun `there is no Google push to ask about, hold or delete`() = runBlocking {
        val context = Activity()
        assertFalse(GooglePush.isConfigured)
        assertNull(GooglePush.forwarderUrl)
        assertFalse(GooglePush.isAvailable(context))
        // The settled answer "no Play Services", never "cannot say yet".
        assertEquals(false, GooglePush.playServices(context))
        assertFalse(GooglePush.inUse(context))
        GooglePush.startIfInUse(context)
        assertNull(GooglePush.token(context))
        assertTrue(GooglePush.forget(context))
    }
}
