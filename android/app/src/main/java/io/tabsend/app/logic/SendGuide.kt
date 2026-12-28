package io.tabsend.app.logic

import io.tabsend.app.wire.Endpoint

/**
 * "How to send from this phone" [PLANS.md P-32 items 2, 4, 5, 6]: when each piece shows.
 * Pure rules, no clock and no Android of their own (the caller passes what it read), so every
 * case is tested. The screens are `ui/SendGuideActivity` and the hints under "Your devices".
 */
object SendGuide {
    private const val DAY_MS: Long = 24L * 60 * 60 * 1000

    /** Item 6: the one reminder waits this long after this phone paired. */
    const val REMINDER_AFTER_DAYS: Int = 3
    const val REMINDER_AFTER_MS: Long = REMINDER_AFTER_DAYS * DAY_MS

    /**
     * Any web address, to ask Android which app opens links. "Try it now" itself opens the
     * practice page from the app's text (`guide_try_url`), so a German app opens the German page.
     */
    const val BROWSER_PROBE_URL: String = "https://tabsend.org/"

    /** The guide's three tabs. Only step 1 differs between them; the share sheet is the system's. */
    enum class Tab { Chrome, Samsung, Other }

    private val CHROME_PACKAGES = setOf(
        "com.android.chrome",
        "com.chrome.beta",
        "com.chrome.dev",
        "com.chrome.canary",
    )

    private val SAMSUNG_PACKAGES = setOf(
        "com.sec.android.app.sbrowser",
        "com.sec.android.app.sbrowser.beta",
    )

    /**
     * The tab the guide opens on: the default browser's when it is Chrome or Samsung Internet,
     * Chrome otherwise (the most common browser on Android, and a phone with no default answers
     * nothing). "Other apps" is never the first pick; it is there for the person to choose.
     */
    fun firstTab(defaultBrowserPackage: String?): Tab = when (defaultBrowserPackage) {
        in SAMSUNG_PACKAGES -> Tab.Samsung
        in CHROME_PACKAGES -> Tab.Chrome
        else -> Tab.Chrome
    }

    /**
     * How many devices this phone can send to: every device in [list] but this phone and a
     * console (a console never opens a tab). The share chooser leaves out the same two.
     */
    fun sendableOthers(list: List<Endpoint>, selfId: String): Int =
        list.count { it.id != selfId && it.kind != "console" }

    /**
     * Item 2: open the guide now. [armed] is set by this phone's own pairing and spent when the
     * guide opens, so it shows once, and a phone that updates the app never sees it. It waits for
     * a device to send to, so a phone that joined first sees it when its first other device
     * arrives. A phone that has already sent knows how, and is not shown it.
     */
    fun showGuide(armed: Boolean, sendableOthers: Int, firstSentAt: Long?): Boolean =
        armed && sendableOthers > 0 && firstSentAt == null

    /** What sits under "Your devices", in the one spot the home screen has for sending. */
    enum class Slot {
        /** Nothing: the group has no device to send to, and "Add your computer…" says what to do. */
        None,

        /** "To send a link, tap Share in any app and choose Tabsend. Show me how" (item 2). */
        Reminder,

        /** "You copied a link / Send it to one of your devices." with "Send it" (item 5). */
        CopiedLink,
    }

    /**
     * The reminder line while the group has a device to send to, never closed; a copied link
     * takes its place, so the home screen has one spot for sending.
     */
    fun homeSlot(sendableOthers: Int, copiedLink: Boolean): Slot = when {
        sendableOthers <= 0 -> Slot.None
        copiedLink -> Slot.CopiedLink
        else -> Slot.Reminder
    }

    /**
     * Item 4: "Put Tabsend first", once, the next time the app opens after the first send.
     * [openedAt] is when the app last came to the front; a send made inside the app since then
     * (Send again) waits for the next opening. Gone for good once [done] ("Got it" or the X).
     */
    fun showPinTip(firstSentAt: Long?, openedAt: Long, done: Boolean): Boolean =
        !done && firstSentAt != null && firstSentAt < openedAt

    /**
     * Item 6, decided when the job runs, on the phone: only a phone that is still paired, has
     * never sent, has not been reminded, and may post notifications. Once, ever.
     */
    fun shouldRemind(paired: Boolean, firstSentAt: Long?, reminded: Boolean, notificationsAllowed: Boolean): Boolean =
        paired && firstSentAt == null && !reminded && notificationsAllowed
}

/**
 * Item 5: a copied link on the home screen. The phone tells it is a link from what Android
 * says about the clip, without reading it where Android allows that (12 and later classify
 * every copied text, and asking for that answer shows no "pasted" notice). The text itself is
 * read only on "Send it", and never kept.
 */
object CopiedLink {
    /**
     * Android's confidence that the copied text holds a web address, from 0 to 1. A bare link
     * scores near 1; a sentence with a link in it lower. Half is the point the system's own
     * suggestions use.
     */
    const val MIN_URL_SCORE: Float = 0.5f

    /** The clipboard label this app uses for a setup link it copies. Never offered back. */
    // l10n-ignore: a clipboard label, never shown
    const val OWN_SETUP_LINK_LABEL: String = "Tabsend setup link"

    /**
     * Whether the clip on the clipboard is a link worth offering.
     *
     * - [ownLabel]: the clip is this app's own setup link; [sensitive]: the app that copied it
     *   marked it private (a password manager does). Neither is ever offered.
     * - [sentStamp] is the clip [stamp] a "Send it" already sent: done, so the card goes.
     * - [uriList] (a clip of addresses) is a link outright. Otherwise [urlScore], Android's
     *   classification (null when it has none yet), or on Android 11 and older [textHasLink],
     *   read while the app is in front (those versions show no notice).
     */
    fun offer(
        ownLabel: Boolean,
        sensitive: Boolean,
        stamp: Long?,
        sentStamp: Long?,
        uriList: Boolean,
        urlScore: Float?,
        textHasLink: Boolean?,
    ): Boolean {
        if (ownLabel || sensitive) return false
        if (stamp != null && stamp == sentStamp) return false
        if (uriList) return true
        if (urlScore != null) return urlScore >= MIN_URL_SCORE
        return textHasLink == true
    }

    /**
     * The first web address in [text], or null. Copied text is often a title and a link
     * ("Easy pasta https://…"), so the first token that is an openable http(s) address wins.
     */
    fun urlIn(text: CharSequence?): String? {
        if (text.isNullOrBlank()) return null
        return text.split(Regex("\\s+"))
            .asSequence()
            .map { it.trim('<', '>', '(', ')', '"', '\'', ',', '.', ';') }
            .firstOrNull { isWebUrl(it) }
    }

    /** The same gate a received link passes ([io.tabsend.app.receive.LinkPolicy]), kept here so the rule is pure. */
    private fun isWebUrl(value: String): Boolean {
        if (!value.startsWith("http://", ignoreCase = true) && !value.startsWith("https://", ignoreCase = true)) return false
        return try {
            !java.net.URI(value).host.isNullOrBlank()
        } catch (_: Exception) {
            false
        }
    }
}
