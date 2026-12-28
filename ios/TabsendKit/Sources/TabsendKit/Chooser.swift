import Foundation

/// Target chooser ordering, mirroring android/.../logic/Chooser.kt:
/// drop self and consoles; sort primary -> MRU rank -> label. A row says nothing
/// about another device's presence (owner ruling 2026-11-12): the relay cannot know
/// whether a closed phone will get a tab, so "Online", "Offline" or "Status unknown"
/// claimed more than anyone knew. Only a problem is shown, see `problem(...)`.
public enum Chooser {
    public struct Row: Identifiable, Equatable, Sendable {
        public var endpoint: Endpoint
        public var isPrimary: Bool
        /// Not used in 30 days: see `isNotUsedRecently`.
        public var stale: Bool
        public var id: String { endpoint.id }
    }

    public static let staleHorizonSeconds: TimeInterval = 30 * 24 * 60 * 60

    /// What is wrong with a device, the only thing its row may say about its status, in
    /// this order. Nil for a healthy device: the row then shows just its kind.
    public enum Problem: Equatable, Sendable {
        /// Google or Apple proved Tabsend uninstalled there (PLANS P-31 item 3).
        case uninstalled
        /// The relay said the trial ended, so sending is paused for the whole group.
        case paused
        /// Not open now and last seen more than 30 days ago.
        case notUsedIn30Days
    }

    /// Not open now and last seen more than 30 days ago (or never). A last-seen time is
    /// a fact about the past, so this holds for a cached list as much as a fresh one.
    public static func isNotUsedRecently(_ endpoint: Endpoint, now: Date = Date()) -> Bool {
        if endpoint.isOnline { return false }
        guard let lastSeen = WireDate.date(from: endpoint.lastSeenAt) else { return true }
        return now.timeIntervalSince(lastSeen) > staleHorizonSeconds
    }

    /// The one problem a device row shows, or nil for none. This device is never
    /// uninstalled or unused from its own point of view.
    public static func problem(
        for endpoint: Endpoint,
        isThisDevice: Bool,
        paused: Bool,
        now: Date = Date()
    ) -> Problem? {
        if !isThisDevice && endpoint.uninstalledAt != nil { return .uninstalled }
        if paused { return .paused }
        if !isThisDevice && isNotUsedRecently(endpoint, now: now) { return .notUsedIn30Days }
        return nil
    }

    /// The status half of a device row that has not been used in a month: "Chrome · Not
    /// used in 30 days".
    public static var notUsedIn30DaysLine: String {
        String(
            localized: "Not used in 30 days",
            bundle: .module,
            comment: "Status of a device in the device list when it has not been open for more than 30 days: \"Chrome · Not used in 30 days\". Shown in grey. Links can still be sent to it. Keep it short."
        )
    }

    public static func build(
        endpoints: [Endpoint],
        selfEndpointId: String,
        prefs: SourcePrefs,
        now: Date = Date()
    ) -> [Row] {
        let candidates = endpoints.filter { $0.id != selfEndpointId && $0.kind != "console" }
        let mruRank = Dictionary(
            uniqueKeysWithValues: prefs.recentTargetIds.enumerated().map { ($1, $0) }
        )
        let rows = candidates.map { endpoint -> Row in
            Row(
                endpoint: endpoint,
                isPrimary: endpoint.id == prefs.primaryTargetId,
                stale: isNotUsedRecently(endpoint, now: now)
            )
        }
        return rows.sorted { a, b in
            if a.isPrimary != b.isPrimary { return a.isPrimary }
            let ra = mruRank[a.endpoint.id] ?? Int.max
            let rb = mruRank[b.endpoint.id] ?? Int.max
            if ra != rb { return ra < rb }
            return a.endpoint.label.lowercased() < b.endpoint.label.lowercased()
        }
    }
}

/// User-facing feedback copy, mirroring android/.../logic/SendFeedback.kt (which
/// itself mirrors the extension). Keep these identical across clients.
///
/// This is the LOCKED §4 copy table, which predates the no-em-dash rule. The
/// failure lines added by the 2026-07-29 amendment live in SendFeedback.swift and
/// use short sentences instead.
public enum Feedback {
    public static func sent(to label: String) -> String {
        String(
            localized: "Sent to \(label)",
            bundle: .module,
            comment: "Share-sheet confirmation that a tab was sent. %@ is the name of the receiving device, such as \"Work laptop\". Keep it short: it is a toast."
        )
    }
    public static var sourceOffline: String {
        String(
            localized: "No connection. Will send when you're back online",
            bundle: .module,
            comment: "Share-sheet message when this phone is offline. The tab is kept and sent later. Keep it short."
        )
    }
    public static var noDevices: String {
        String(
            localized: "No devices yet. Pair one to start sending",
            bundle: .module,
            comment: "Share-sheet message when no other device has joined the group yet. Keep it short."
        )
    }
    public static var sendFailed: String {
        String(
            localized: "Couldn't send. Check Tabsend is still linked",
            bundle: .module,
            comment: "Generic share-sheet failure when the send could not be completed. Keep it short."
        )
    }
}
