package io.tabsend.app

import io.tabsend.app.logic.Delivery
import io.tabsend.app.logic.Direction
import io.tabsend.app.logic.History
import io.tabsend.app.logic.HistoryItem
import io.tabsend.app.logic.HistoryRow
import io.tabsend.app.logic.LatestLine
import io.tabsend.app.logic.Inbox
import io.tabsend.app.logic.InboxItem
import io.tabsend.app.logic.SendAgainTarget
import io.tabsend.app.logic.parseIsoMillis
import io.tabsend.app.wire.BatchInfo
import io.tabsend.app.wire.Endpoint
import io.tabsend.app.wire.GroupSealed
import io.tabsend.app.wire.HistoryEntry
import io.tabsend.app.wire.HistoryRecord
import io.tabsend.app.wire.SendPayload
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The merged group history [ADR-0028]: one timeline of what every device sent and
 * received, with the relay's delivery state on it.
 */
class HistoryTest {

    private val now = parseIsoMillis("2026-08-06T12:00:00.000Z")!!
    private val hour = 3_600_000L

    private fun item(
        id: String,
        source: String = "self",
        target: String = "phone",
        createdAt: String = "2026-08-06T11:00:00.000Z",
        expiresAt: String = "2026-08-13T11:00:00.000Z",
        ackedAt: String? = null,
        url: String? = "https://example.com/$id",
        batch: BatchInfo? = null,
    ) = HistoryItem(
        id = id,
        sourceEndpointId = source,
        targetEndpointId = target,
        createdAt = createdAt,
        expiresAt = expiresAt,
        ackedAt = ackedAt,
        url = url,
        title = if (url == null) null else "Tab $id",
        sourceLabel = if (url == null) null else "Chrome · Work",
        targetLabel = if (url == null) null else "Pixel 8",
        sentAt = if (url == null) null else createdAt,
        batch = batch,
    )

    private fun received(id: String, openedAt: Long? = null) = InboxItem(
        id = id,
        url = "https://example.com/$id",
        title = "Tab $id",
        sourceLabel = "Chrome · Work",
        sentAt = "2026-08-06T10:00:00.000Z",
        receivedAt = now,
        openedAt = openedAt,
    )

    // --- reading a relay row ---

    @Test
    fun `an opened blob fills in what the relay cannot see`() {
        val entry = HistoryEntry(
            id = "m1",
            sourceEndpointId = "self",
            targetEndpointId = "phone",
            createdAt = "2026-08-06T11:00:00.000Z",
            expiresAt = "2026-08-13T11:00:00.000Z",
            blob = GroupSealed("xsalsa20-poly1305/secretbox", "k1", "n", "c"),
        )
        val record = HistoryRecord(
            payload = SendPayload(
                url = "https://a.test/",
                title = "Roadmap",
                sentAt = "2026-08-06T10:59:00.000Z",
                batch = BatchInfo("b1", 3),
            ),
            sourceLabelAtSend = "Chrome · Work",
            targetLabelAtSend = "Pixel 8",
        )
        val projected = History.project(entry, record)
        assertEquals("https://a.test/", projected.url)
        assertEquals("Chrome · Work", projected.sourceLabel)
        assertEquals("Pixel 8", projected.targetLabel)
        assertEquals(BatchInfo("b1", 3), projected.batch)
    }

    @Test
    fun `a row whose key is missing is kept, as a record with no content`() {
        val entry = HistoryEntry(
            id = "m1",
            sourceEndpointId = "desk",
            targetEndpointId = "phone",
            createdAt = "2026-08-06T11:00:00.000Z",
            expiresAt = "2026-08-13T11:00:00.000Z",
            ackedAt = "2026-08-06T11:00:05.000Z",
            blob = GroupSealed("xsalsa20-poly1305/secretbox", "gone", "n", "c"),
        )
        val projected = History.project(entry, null)
        assertNull(projected.url)
        assertNull(projected.sourceLabel)
        // The routing facts survive, which is the whole reason to keep the row.
        assertEquals("desk", projected.sourceEndpointId)
        assertEquals("2026-08-06T11:00:05.000Z", projected.ackedAt)
    }

    // --- delivery state ---

    @Test
    fun `an ack is the only proof of arrival`() {
        assertEquals(
            Delivery.ARRIVED,
            History.delivery(item("m", ackedAt = "2026-08-06T11:00:01.000Z"), now),
        )
    }

    @Test
    fun `unacked but not yet expired is still waiting, which is normal for a sleeping phone`() {
        assertEquals(Delivery.WAITING, History.delivery(item("m"), now))
    }

    @Test
    fun `unacked past expiry is a verdict, not a delay`() {
        val expired = item("m", expiresAt = "2026-08-06T11:59:00.000Z")
        assertEquals(Delivery.NEVER_ARRIVED, History.delivery(expired, now))
    }

    @Test
    fun `an ack past expiry still counts as arrived`() {
        val late = item("m", expiresAt = "2026-08-06T11:59:00.000Z", ackedAt = "2026-08-06T11:58:00.000Z")
        assertEquals(Delivery.ARRIVED, History.delivery(late, now))
    }

    // --- direction ---

    @Test
    fun `direction names which end this phone was, including neither`() {
        assertEquals(Direction.SENT, History.direction(item("m", source = "self"), "self"))
        // Both ends must be named: item()'s source defaults to "self", so passing
        // only a target built a self-to-self row, which is SENT by precedence.
        assertEquals(
            Direction.RECEIVED,
            History.direction(item("m", source = "desk", target = "self"), "self"),
        )
        assertEquals(
            Direction.ELSEWHERE,
            History.direction(item("m", source = "desk", target = "phone"), "self"),
        )
    }

    // --- the cache ---

    @Test
    fun `the cache keeps the newest, capped`() {
        val many = (0 until History.MAX + 10).map {
            item("m$it", createdAt = "2026-08-06T${"%02d".format(it % 24)}:00:00.000Z")
        }
        assertEquals(History.MAX, History.cache(many).size)
    }

    @Test
    fun `the relay is the authority, so a later row for the same id wins`() {
        val stale = item("m1")
        val acked = item("m1", ackedAt = "2026-08-06T11:00:05.000Z")
        val cached = History.cache(listOf(stale, acked))
        assertEquals(1, cached.size)
        assertEquals("2026-08-06T11:00:05.000Z", cached.first().ackedAt)
    }

    // --- the merged timeline ---

    @Test
    fun `sent and received land in one timeline, newest first`() {
        val rows = History.rows(
            listOf(
                item("m1", source = "self", createdAt = "2026-08-06T09:00:00.000Z"),
                item("m2", source = "desk", target = "self", createdAt = "2026-08-06T11:00:00.000Z"),
            ),
            emptyList(),
            "self",
            now,
        )
        assertEquals(listOf("m2", "m1"), rows.map { it.id })
        assertEquals(Direction.RECEIVED, rows[0].direction)
        assertEquals(Direction.SENT, rows[1].direction)
    }

    @Test
    fun `a received tab with no relay row of its own is still listed`() {
        // A sender predating ADR-0028 attaches no blob, so the relay has nothing
        // to return — but the tab did arrive, and this phone recorded it.
        val rows = History.rows(emptyList(), listOf(received("old")), "self", now)
        assertEquals(listOf("old"), rows.map { it.id })
        assertEquals(Direction.RECEIVED, rows.first().direction)
        assertEquals(Delivery.ARRIVED, rows.first().delivery)
    }

    @Test
    fun `a relay row borrows the one fact only this phone knows`() {
        // The relay is never told that the user opened the link.
        val rows = History.rows(
            listOf(item("m1", source = "desk", target = "self")),
            listOf(received("m1", openedAt = 42L)),
            "self",
            now,
        )
        assertEquals(1, rows.size)
        assertEquals(42L, rows.first().openedAt)
    }

    @Test
    fun `an unreadable row reports itself as such rather than pretending`() {
        val rows = History.rows(listOf(item("m1", url = null)), emptyList(), "self", now)
        assertFalse(rows.first().readable)
        assertNull(History.displayTitle(rows.first()))
    }

    @Test
    fun `a readable row names the tab`() {
        val rows = History.rows(listOf(item("m1")), emptyList(), "self", now)
        assertEquals("Tab m1", History.displayTitle(rows.first()))
    }

    @Test
    fun `the merged timeline still groups a batch and admits a gap`() {
        val batch = BatchInfo("b1", 3)
        val rows = History.rows(
            listOf(
                item("m1", createdAt = "2026-08-06T11:00:00.000Z", batch = batch),
                item("m2", createdAt = "2026-08-06T11:00:01.000Z", batch = batch),
            ),
            emptyList(),
            "self",
            now,
        )
        val groups = Inbox.group(rows)
        assertEquals(1, groups.size)
        assertEquals("2 of 3 tabs", Inbox.batchHeading(EN, groups.first()))
    }

    // --- the never-arrived announcement ---

    @Test
    fun `only this phone's own failed sends are announced, and only once`() {
        val expired = "2026-08-06T11:59:00.000Z"
        val rows = History.rows(
            listOf(
                item("mine", source = "self", expiresAt = expired),
                item("theirs", source = "desk", target = "phone", expiresAt = expired),
                item("fine", source = "self", ackedAt = "2026-08-06T11:00:01.000Z"),
            ),
            emptyList(),
            "self",
            now,
        )
        val fresh = History.unannouncedNeverArrived(rows, emptyList())
        assertEquals(listOf("mine"), fresh.map { it.id })
        // And a second wake says nothing.
        assertTrue(History.unannouncedNeverArrived(rows, listOf("mine")).isEmpty())
    }

    @Test
    fun `the announced list is bounded but never forgets a row still on screen`() {
        val remembered = History.rememberAnnounced(listOf("old"), listOf("new"))
        assertEquals(listOf("new", "old"), remembered)
        val many = (0 until 500).map { "m$it" }
        assertEquals(History.MAX * 2, History.rememberAnnounced(emptyList(), many).size)
    }

    @Test
    fun `a tab still waiting is not announced as lost`() {
        val rows = History.rows(listOf(item("m1", source = "self")), emptyList(), "self", now - hour)
        assertTrue(History.unannouncedNeverArrived(rows, emptyList()).isEmpty())
    }

    @Test
    fun aTabWaitingForThisPhoneIsWorthFetching() {
        val waiting = item("w", source = "laptop", target = "phone")
        val rows = History.rows(listOf(waiting), emptyList(), "phone", now)
        assertTrue(History.hasWaitingForSelf(rows))
    }

    @Test
    fun waitingElsewhereOrAlreadyHereIsNot() {
        val mine = item("s", source = "phone", target = "laptop")
        val others = item("o", source = "laptop", target = "tablet")
        val landed = item("a", source = "laptop", target = "phone", ackedAt = "2026-08-06T11:01:00.000Z")
        val rows = History.rows(listOf(mine, others, landed), emptyList(), "phone", now)
        assertFalse(History.hasWaitingForSelf(rows))
    }

    // --- Latest, on the home screen ---

    private fun row(
        id: String,
        direction: Direction = Direction.RECEIVED,
        delivery: Delivery = Delivery.ARRIVED,
        openedAt: Long? = null,
        url: String? = "https://example.com/$id",
    ) = HistoryRow(
        id = id,
        direction = direction,
        delivery = delivery,
        targetEndpointId = "t",
        url = url,
        at = "2026-08-06T11:00:00.000Z",
        openedAt = openedAt,
    )

    @Test
    fun `Latest is the newest two in any direction, opened or not`() {
        val rows = listOf(
            row("a", Direction.SENT),
            row("b", Direction.RECEIVED, openedAt = now),
            row("c", Direction.ELSEWHERE),
        )
        assertEquals(listOf("a", "b"), History.latest(rows).map { it.id })
    }

    @Test
    fun `Latest skips a send that never arrived, and a row with nothing to open`() {
        val rows = listOf(
            row("failed", Direction.SENT, Delivery.NEVER_ARRIVED),
            row("locked", url = null),
            row("waiting", Direction.SENT, Delivery.WAITING),
            row("blocked", url = "javascript:alert(1)"),
            row("last"),
        )
        val latest = History.latest(rows, { it.url?.startsWith("https:") == true })
        assertEquals(listOf("waiting", "last"), latest.map { it.id })
    }

    @Test
    fun `Latest copes with one tab and with none`() {
        assertEquals(listOf("a"), History.latest(listOf(row("a"))).map { it.id })
        assertTrue(History.latest(emptyList()).isEmpty())
    }

    @Test
    fun `a Latest card says which way the tab went`() {
        assertEquals(LatestLine.NEW_FROM, History.latestLine(row("a")))
        assertEquals(LatestLine.FROM, History.latestLine(row("a", openedAt = now)))
        assertEquals(LatestLine.SENT_TO, History.latestLine(row("a", Direction.SENT)))
        assertEquals(LatestLine.BETWEEN, History.latestLine(row("a", Direction.ELSEWHERE)))
    }

    @Test
    fun `the letter tile uses the site's first letter`() {
        assertEquals("N", History.siteLetter("https://www.nytimes.com/a"))
        assertEquals("G", History.siteLetter("https://github.com/x"))
        assertNull(History.siteLetter(null))
    }

    // --- the picture address ---

    @Test
    fun `a picture address reaches the row from either source`() {
        val entry = HistoryEntry(
            id = "m1",
            sourceEndpointId = "self",
            targetEndpointId = "phone",
            createdAt = "2026-08-06T11:00:00.000Z",
            expiresAt = "2026-08-13T11:00:00.000Z",
            blob = GroupSealed("xsalsa20-poly1305/secretbox", "k1", "n", "c"),
        )
        val record = HistoryRecord(
            payload = SendPayload(url = "https://example.com/", sentAt = "2026-08-06T11:00:00.000Z", image = "https://cdn.example.com/a.jpg"),
            sourceLabelAtSend = "A",
            targetLabelAtSend = "B",
        )
        val fromRelay = History.rows(listOf(History.project(entry, record)), emptyList(), "self", now)
        assertEquals("https://cdn.example.com/a.jpg", fromRelay.single().image)

        val projected = Inbox.project(
            "m2",
            SendPayload(url = "https://example.com/", sentAt = "2026-08-06T11:00:00.000Z", image = "https://cdn.example.com/b.jpg"),
            "A",
            now,
        )
        val fromInbox = History.rows(emptyList(), listOf(projected), "self", now)
        assertEquals("https://cdn.example.com/b.jpg", fromInbox.single().image)
    }

    // PLANS P-31 item 4: Send again on a tab whose device has left the group.
    private fun device(id: String, label: String) = Endpoint(
        id = id, groupId = "g", kind = "extension", platform = "macos", label = label,
        e2ePubkey = "k-$id", presence = "offline", lastSeenAt = "2026-11-07T00:00:00Z",
        createdAt = "2026-11-01T00:00:00Z",
    )

    @Test
    fun sendAgainGoesToTheSameDeviceWhileItIsInTheGroup() {
        val dia = device("dia", "Dia")
        val where = History.sendAgainTarget("dia", setOf("dia"), listOf(dia), listOf(dia))
        assertEquals(SendAgainTarget.Same(dia), where)
    }

    @Test
    fun sendAgainOffersTheChoicesByNameOnceTheDeviceIsGone() {
        val pixel = device("pixel", "pixel 9")
        val dia2 = device("dia-2", "Dia 2")
        val where = History.sendAgainTarget("old-dia", setOf("pixel", "dia-2"), listOf(pixel, dia2), listOf(pixel, dia2))
        assertEquals(SendAgainTarget.Gone(listOf(dia2, pixel)), where)
    }

    @Test
    fun aDeviceTheRelayStillListsButThisPhoneRemovedIsGone() {
        val old = device("old-dia", "Dia")
        val dia2 = device("dia-2", "Dia 2")
        // Listed, but not accepted (removed here, L3): never the same device again.
        val where = History.sendAgainTarget("old-dia", setOf("dia-2"), listOf(old, dia2), listOf(dia2))
        assertEquals(SendAgainTarget.Gone(listOf(dia2)), where)
    }

    @Test
    fun withNothingAcceptedNothingCountsAsGone() {
        val dia = device("dia", "Dia")
        assertEquals(SendAgainTarget.Same(dia), History.sendAgainTarget("dia", emptySet(), listOf(dia), emptyList()))
    }

    @Test
    fun aResentLinkHidesItsNeverArrivedRow() {
        fun r(id: String, d: Delivery, url: String = "https://a.example/") =
            HistoryRow(id = id, direction = Direction.SENT, delivery = d, targetEndpointId = "x", url = url, at = "2026-11-13T00:00:00Z")
        assertEquals(listOf("new"), History.withoutResent(listOf(r("new", Delivery.WAITING), r("old", Delivery.NEVER_ARRIVED))).map { it.id })
        assertEquals(2, History.withoutResent(listOf(r("b", Delivery.ARRIVED, "https://b.example/"), r("old", Delivery.NEVER_ARRIVED))).size)
    }
}
