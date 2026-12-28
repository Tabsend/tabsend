package io.tabsend.app.logic

import io.tabsend.app.R
import io.tabsend.app.wire.Endpoint

/**
 * The only things a device row says about a device's state (owner ruling 2026-11-12): a
 * problem, or nothing. The relay cannot know whether a closed device will get a tab (it may
 * be woken by push, or not), so "Online", "Offline" and "Last seen" claim more than we know.
 * In order of precedence. [text] is the word after the kind; [danger] colours it red.
 */
enum class DeviceProblem(val text: Int, val danger: Boolean) {
    /** Google or Apple proved Tabsend uninstalled there (P-31 item 3). Sends are refused. */
    UNINSTALLED(R.string.device_status_uninstalled, danger = true),

    /** The trial ended and sending is paused; only on the relay's word (frame a8). */
    PAUSED(R.string.device_status_paused, danger = false),

    /** Not open now and last seen more than 30 days ago. Still a valid target. */
    NOT_USED(R.string.device_status_not_used, danger = false),
}

/** One selectable target in the share chooser (mirrors the extension's ChooserRow). */
data class ChooserRow(
    val endpoint: Endpoint,
    val isPrimary: Boolean,
    val isRecent: Boolean,
    /** Not used in 30 days: a likely abandoned endpoint (still valid). See [Chooser.isStale]. */
    val stale: Boolean,
)

/**
 * Builds the target list for the share sheet: excludes self and every `console`
 * endpoint (ADR-0010 — consoles are never send destinations), orders
 * primary → recents → the rest (alphabetical), and marks staleness. Presence is
 * non-gating (ADR-0001): an offline target is still selectable, and no row claims
 * whether a device is online (owner ruling 2026-11-12).
 */
object Chooser {
    /** lastSeenAt older than this ⇒ "Not used in 30 days" (ADR-0004 follow-up). */
    const val STALE_HORIZON_MS = 30L * 24 * 60 * 60 * 1000

    fun build(
        endpoints: List<Endpoint>,
        selfEndpointId: String,
        prefs: SourcePrefs,
        nowMs: Long,
    ): List<ChooserRow> {
        val targets = endpoints.filter { it.id != selfEndpointId && it.kind != "console" }

        val recentRank = prefs.recentTargetIds.withIndex().associate { (i, id) -> id to i }
        val primaryId = prefs.primaryTargetId

        val rows = targets.map { ep ->
            ChooserRow(
                endpoint = ep,
                isPrimary = ep.id == primaryId,
                isRecent = recentRank.containsKey(ep.id),
                stale = isStale(ep, nowMs),
            )
        }

        return rows.sortedWith(
            compareByDescending<ChooserRow> { it.isPrimary }
                .thenBy { recentRank[it.endpoint.id] ?: Int.MAX_VALUE }
                .thenBy { it.endpoint.label.lowercase() },
        )
    }

    /**
     * What a device row says about [ep], or null for a healthy device (no status at all).
     * This phone's own row is never uninstalled or unused; it can be paused.
     */
    fun problemFor(ep: Endpoint, nowMs: Long, isSelf: Boolean = false, paused: Boolean = false): DeviceProblem? =
        when {
            ep.uninstalledAt != null && !isSelf -> DeviceProblem.UNINSTALLED
            paused -> DeviceProblem.PAUSED
            !isSelf && isStale(ep, nowMs) -> DeviceProblem.NOT_USED
            else -> null
        }

    /**
     * Not open now and last seen more than 30 days ago. Said whether or not the list is
     * fresh: a last-seen time is a fact about the past, unlike a presence verdict.
     */
    fun isStale(ep: Endpoint, nowMs: Long): Boolean {
        if (ep.presence == "online") return false
        val seen = parseIsoMillis(ep.lastSeenAt) ?: return false
        return nowMs - seen > STALE_HORIZON_MS
    }
}
