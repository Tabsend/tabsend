package io.tabsend.app

import io.tabsend.app.logic.CopiedLink
import io.tabsend.app.logic.InAppAsks
import io.tabsend.app.logic.SendGuide
import io.tabsend.app.logic.SendGuide.Slot
import io.tabsend.app.logic.SendGuide.Tab
import io.tabsend.app.logic.ServicePlan
import io.tabsend.app.store.Store
import io.tabsend.app.wire.Endpoint
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** When each piece of "how to send from this phone" shows [PLANS.md P-32 items 2, 4, 5, 6]. */
class SendGuideTest {
    private val day = 24L * 60 * 60 * 1000
    private val now = 1_000L * day

    private fun ep(id: String, kind: String = "extension") = Endpoint(
        id = id,
        groupId = "g",
        kind = kind,
        platform = "macos",
        label = id,
        e2ePubkey = "k",
        presence = "online",
        lastSeenAt = "2026-11-13T00:00:00Z",
        createdAt = "2026-11-13T00:00:00Z",
    )

    // --- item 2: the setup step and the line under "Your devices" ---

    @Test
    fun `the guide opens on the default browser's tab, Chrome otherwise`() {
        assertEquals(Tab.Samsung, SendGuide.firstTab("com.sec.android.app.sbrowser"))
        assertEquals(Tab.Samsung, SendGuide.firstTab("com.sec.android.app.sbrowser.beta"))
        assertEquals(Tab.Chrome, SendGuide.firstTab("com.android.chrome"))
        assertEquals(Tab.Chrome, SendGuide.firstTab("com.chrome.beta"))
        assertEquals(Tab.Chrome, SendGuide.firstTab("org.mozilla.firefox"))
        assertEquals(Tab.Chrome, SendGuide.firstTab(null))
    }

    @Test
    fun `devices to send to leave out this phone and consoles`() {
        val list = listOf(ep("me", "android"), ep("dia"), ep("console", "console"), ep("pixel", "android"))
        assertEquals(2, SendGuide.sendableOthers(list, "me"))
        assertEquals(0, SendGuide.sendableOthers(listOf(ep("me", "android"), ep("c", "console")), "me"))
    }

    @Test
    fun `the guide shows once after pairing and only with a device to send to`() {
        assertTrue(SendGuide.showGuide(armed = true, sendableOthers = 1, firstSentAt = null))
        // A phone that joined first waits for its first other device.
        assertFalse(SendGuide.showGuide(armed = true, sendableOthers = 0, firstSentAt = null))
        // Not armed: shown before, or a phone that only updated the app.
        assertFalse(SendGuide.showGuide(armed = false, sendableOthers = 3, firstSentAt = null))
        // Already sent: it knows how.
        assertFalse(SendGuide.showGuide(armed = true, sendableOthers = 1, firstSentAt = now))
    }

    @Test
    fun `the home slot holds the reminder, a copied link instead, or nothing`() {
        assertEquals(Slot.Reminder, SendGuide.homeSlot(sendableOthers = 1, copiedLink = false))
        assertEquals(Slot.CopiedLink, SendGuide.homeSlot(sendableOthers = 1, copiedLink = true))
        // No device to send to: "Add your computer or another phone" says what to do instead.
        assertEquals(Slot.None, SendGuide.homeSlot(sendableOthers = 0, copiedLink = false))
        assertEquals(Slot.None, SendGuide.homeSlot(sendableOthers = 0, copiedLink = true))
    }

    // --- item 4: "Put Tabsend first" ---

    @Test
    fun `the pin tip shows the next time the app opens after the first send`() {
        // Sent from the share sheet, then the app opened.
        assertTrue(SendGuide.showPinTip(firstSentAt = now - 10, openedAt = now, done = false))
        // Sent from inside the app (Send again) since it opened: wait for the next opening.
        assertFalse(SendGuide.showPinTip(firstSentAt = now + 10, openedAt = now, done = false))
        // Never sent.
        assertFalse(SendGuide.showPinTip(firstSentAt = null, openedAt = now, done = false))
        // "Got it" or the X: gone for good.
        assertFalse(SendGuide.showPinTip(firstSentAt = now - 10, openedAt = now, done = true))
    }

    @Test
    fun `the pin tip goes first, then the share box and the review ask`() {
        val box = InAppAsks.shareBox(
            now = now, plan = ServicePlan.Account, accountDoorAllowed = true, firstHomeAt = now - 100 * day,
            deviceCount = 2, dismissedAt = null, lastReviewAskAt = null, reviewAskedThisSession = false,
            pinTipThisSession = true,
        )
        assertNull(box)
        val review = InAppAsks.mayAskForReview(
            now = now, firstHomeAt = now - 100 * day, deviceCount = 2, askTimes = emptyList(),
            shareDismissedAt = null, shareBoxShownThisSession = false, lastSendSucceeded = true,
            errorShowing = false, pinTipThisSession = true,
        )
        assertFalse(review)
        // Without the tip the same session asks as before.
        assertTrue(
            InAppAsks.mayAskForReview(
                now = now, firstHomeAt = now - 100 * day, deviceCount = 2, askTimes = emptyList(),
                shareDismissedAt = null, shareBoxShownThisSession = false, lastSendSucceeded = true,
                errorShowing = false,
            ),
        )
    }

    // --- item 6: the one reminder ---

    @Test
    fun `the reminder posts only to a paired phone that never sent, once, with notifications on`() {
        assertTrue(SendGuide.shouldRemind(paired = true, firstSentAt = null, reminded = false, notificationsAllowed = true))
        assertFalse(SendGuide.shouldRemind(paired = true, firstSentAt = now, reminded = false, notificationsAllowed = true))
        assertFalse(SendGuide.shouldRemind(paired = true, firstSentAt = null, reminded = true, notificationsAllowed = true))
        assertFalse(SendGuide.shouldRemind(paired = true, firstSentAt = null, reminded = false, notificationsAllowed = false))
        assertFalse(SendGuide.shouldRemind(paired = false, firstSentAt = null, reminded = false, notificationsAllowed = true))
        assertEquals(3 * day, SendGuide.REMINDER_AFTER_MS)
    }

    // --- item 5: a copied link ---

    private fun offer(
        ownLabel: Boolean = false,
        sensitive: Boolean = false,
        stamp: Long? = 5L,
        sentStamp: Long? = null,
        uriList: Boolean = false,
        urlScore: Float? = null,
        textHasLink: Boolean? = null,
    ) = CopiedLink.offer(ownLabel, sensitive, stamp, sentStamp, uriList, urlScore, textHasLink)

    @Test
    fun `a copied link is told by Android's score without reading it`() {
        assertTrue(offer(urlScore = 0.98f))
        assertTrue(offer(urlScore = 0.5f))
        assertFalse(offer(urlScore = 0.2f))
        // A score wins over anything read: on 12 and later nothing is read.
        assertFalse(offer(urlScore = 0.1f, textHasLink = true))
        assertTrue(offer(uriList = true))
        // Not classified yet, and nothing read: no card.
        assertFalse(offer())
        // Android 11 and older: read while in front.
        assertTrue(offer(textHasLink = true))
        assertFalse(offer(textHasLink = false))
    }

    @Test
    fun `never offered - this app's own setup link, a private clip, a link already sent`() {
        assertFalse(offer(ownLabel = true, urlScore = 1f))
        assertFalse(offer(sensitive = true, urlScore = 1f))
        assertFalse(offer(stamp = 5L, sentStamp = 5L, urlScore = 1f))
        // A newer copy of anything comes back.
        assertTrue(offer(stamp = 6L, sentStamp = 5L, urlScore = 1f))
    }

    @Test
    fun `the link in copied text is its first web address`() {
        assertEquals("https://example.com/recipe", CopiedLink.urlIn("https://example.com/recipe"))
        assertEquals("https://example.com/a", CopiedLink.urlIn("Easy pasta\nhttps://example.com/a"))
        assertEquals("http://x.org/b?c=1", CopiedLink.urlIn("see (http://x.org/b?c=1)."))
        assertEquals("HTTPS://Example.com", CopiedLink.urlIn("HTTPS://Example.com"))
        assertNull(CopiedLink.urlIn("no link here"))
        assertNull(CopiedLink.urlIn("ftp://example.com/file"))
        assertNull(CopiedLink.urlIn("https://"))
        assertNull(CopiedLink.urlIn(""))
        assertNull(CopiedLink.urlIn(null))
    }

    // --- the stored flags ---

    @Test
    fun `only the first send is kept, and how far the phone got outlives a re-pairing`() {
        val store = Store.over(MemoryPrefs())
        assertNull(store.firstSentAt)
        store.noteSent(now)
        store.noteSent(now + day)
        assertEquals(now, store.firstSentAt)

        store.armSendGuide()
        assertTrue(store.sendGuideArmed)
        store.sendGuideShown()
        assertFalse(store.sendGuideArmed)
        store.pinTipDone = true
        store.sendReminderDone = true

        store.clear()
        assertEquals(now, store.firstSentAt)
        assertTrue(store.pinTipDone)
        assertTrue(store.sendReminderDone)
        // A new pairing does not arm a step this phone has already shown.
        store.armSendGuide()
        assertFalse(store.sendGuideArmed)
    }

    @Test
    fun `an unshown step stays armed only for its own pairing`() {
        val store = Store.over(MemoryPrefs())
        store.armSendGuide()
        store.clear()
        assertFalse(store.sendGuideArmed)
        store.armSendGuide()
        assertTrue(store.sendGuideArmed)
    }
}
