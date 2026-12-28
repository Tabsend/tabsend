import Foundation
import UserNotifications

/// How to send from this phone (docs/PLANS.md P-32): the "Send from this phone" step after
/// pairing, the line under "Your devices", the copied-link row in its place, the one-time tip
/// to put Tabsend first, and the one reminder three days in. Everything that decides whether
/// one of them shows is a plain function here, with the clock passed in, so the rules are
/// tested without a phone (like `InAppAsks`). The views only draw what these say.
public enum SendGuide {
    // MARK: the numbers

    static let day: TimeInterval = 24 * 60 * 60
    /// The reminder fires this long after the setup step first showed.
    public static let reminderDelay: TimeInterval = 3 * day
    /// A reminder that would fire sooner than this is not scheduled at all: its moment has passed.
    public static let reminderMinLead: TimeInterval = 60 * 60

    /// The one reminder's notification id, the same in the app and the share extension, so
    /// either can take it down.
    public static let reminderIdentifier = "send.reminder" // l10n-ignore: notification id
    /// `userInfo[LinkNotification.kindKey]` on the reminder, so a tap opens the guide.
    public static let reminderKind = "sendGuide" // l10n-ignore: notification kind

    /// "Try it now": the test page, opened in the phone's default browser. `from=app` is the
    /// only thing it counts (P-32 item 3). The app's catalog holds the address per language
    /// (German: `/de/try`); this is the English one, for when that entry cannot be read.
    public static let tryURL = URL(string: "https://tabsend.org/try?from=app")! // l10n-ignore: address

    // MARK: the setup step

    /// Whether "Send from this phone" opens by itself now. `armed` is set by this phone's own
    /// pairing and spent when the step opens, so it shows once, and a phone that only updates
    /// the app never sees it (as on Android). It waits for a device to send to, so a phone that
    /// joins first sees it when its first other device arrives. A phone that has already sent
    /// knows how. `otherSetupOpen` holds it back while another question of the setup is on
    /// screen (the notification permission, "Is this phone replacing ...?", the QR sheet).
    public static func setupStepDue(
        armed: Bool, hasSendTarget: Bool, hasSent: Bool, otherSetupOpen: Bool
    ) -> Bool {
        armed && hasSendTarget && !hasSent && !otherSetupOpen
    }

    // MARK: the line under "Your devices"

    /// What sits under the device list.
    public enum DevicesFooter: Equatable, Sendable {
        /// No other device yet: "Add your computer or another phone to send your first link."
        case addDevice
        /// "To send a link, tap Share in any app and choose Tabsend. Show me how"
        case reminder
        /// A link is on the clipboard: "You copied a link", with Apple's Paste button.
        case copiedLink
        /// Only a console besides this phone: nothing to send to, and a device is already added.
        case none
    }

    /// The reminder line shows whenever there is a device to send to and cannot be closed; a
    /// copied link takes its place, so the home screen has one spot for sending.
    public static func devicesFooter(
        hasOtherDevice: Bool, hasSendTarget: Bool, clipboardHasLink: Bool
    ) -> DevicesFooter {
        guard hasOtherDevice else { return .addDevice }
        guard hasSendTarget else { return .none }
        return clipboardHasLink ? .copiedLink : .reminder
    }

    /// The link to send from what Paste read: the first web address in the text, or the
    /// whole text when it is an address without `https://` ("example.com/page"). Nil when it
    /// holds no web link, so nothing else is ever sealed for another device to open.
    public static func copiedLink(_ text: String) -> String? {
        let found = Sender.extractUrl(from: text)
        if LinkURLPolicy.openableURL(from: found) != nil { return found }
        let bare = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !bare.isEmpty, !bare.contains(where: { $0.isWhitespace }), !bare.contains("://"),
              bare.contains(".")
        else { return nil }
        let guessed = "https://" + bare
        // A name that ends in a word ("example.com"), not a number ("3.14").
        guard let url = LinkURLPolicy.openableURL(from: guessed),
              let host = url.host, host.contains("."), !host.hasPrefix("."), !host.hasSuffix("."),
              let last = host.split(separator: ".").last, last.count >= 2,
              last.contains(where: { $0.isLetter })
        else { return nil }
        return guessed
    }

    // MARK: the pin tip

    /// "Put Tabsend first": the next time the app opens after this phone's first send, and
    /// until "Got it" or the close button. `openedAt` is when the app last came to the front,
    /// so a send made inside the app shows it on the next open, not at once.
    public static func pinTip(firstSentAt: Date?, openedAt: Date?, done: Bool) -> Bool {
        guard !done, let sent = firstSentAt, let openedAt else { return false }
        return openedAt > sent
    }

    // MARK: the reminder

    /// When to schedule the one reminder, or nil for no reminder: three days after the setup
    /// step first showed, only while this phone has never sent and notifications are on, and
    /// once ever. The notification checks nothing when it fires, so every send takes it down
    /// (`cancelReminder`); one whose moment is less than an hour away is not scheduled.
    public static func reminderFireDate(
        stepShownAt: Date?, hasSent: Bool, scheduledBefore: Bool,
        notificationsAllowed: Bool, now: Date, calendar: Calendar = .current
    ) -> Date? {
        guard let shown = stepShownAt, !hasSent, !scheduledBefore, notificationsAllowed else {
            return nil
        }
        let fire = daytime(shown.addingTimeInterval(reminderDelay), calendar: calendar)
        guard fire.timeIntervalSince(now) >= reminderMinLead else { return nil }
        return fire
    }

    /// The reminder never rings at night: a moment before 9:00 moves to 10:00 that morning,
    /// one from 21:00 on to 10:00 the next morning, in the phone's own time.
    public static func daytime(_ date: Date, calendar: Calendar = .current) -> Date {
        let hour = calendar.component(.hour, from: date)
        guard hour < 9 || hour >= 21 else { return date }
        let day = hour >= 21 ? calendar.date(byAdding: .day, value: 1, to: date) ?? date : date
        return calendar.date(bySettingHour: 10, minute: 0, second: 0, of: day) ?? date
    }

    /// Take the reminder down, scheduled or already in Notification Center. Called by every
    /// send, the share extension's included (its notification center is the app's, the same
    /// one that takes down the extension's "Waiting to send" notices), and by the app on every
    /// return to the front once this phone has sent. Never from a test: there is no
    /// notification center without an app.
    public static func cancelReminder() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [reminderIdentifier])
        center.removeDeliveredNotifications(withIdentifiers: [reminderIdentifier])
    }

    // MARK: "This phone has sent"

    /// Set by every send, whatever surface it came from (`Sender.send`). In the App Group, so
    /// the share extension and the app read the same flag. The first time is kept.
    public static func markSent(store: TabsendStore, now: Date = Date()) {
        guard store.firstSentAt == nil else { return }
        store.firstSentAt = now
    }

    // MARK: what this phone remembers (the app only)

    private static let stepShownKey = "sendGuideStepShownAt"
    private static let stepArmedKey = "sendGuideStepArmed"
    private static let pinTipDoneKey = "sendGuidePinTipDone"
    private static let reminderKey = "sendGuideReminderScheduledAt"

    /// This phone just paired: the step may open by itself once.
    public static func armSetupStep(in defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: stepArmedKey)
    }

    public static func setupStepArmed(in defaults: UserDefaults = .standard) -> Bool {
        defaults.bool(forKey: stepArmedKey)
    }

    /// The setup step opened by itself: spent until the next pairing. The first time is kept,
    /// for the reminder, which is once ever.
    public static func noteSetupStepShown(now: Date = Date(), in defaults: UserDefaults = .standard) {
        defaults.set(false, forKey: stepArmedKey)
        guard defaults.object(forKey: stepShownKey) == nil else { return }
        defaults.set(now.timeIntervalSince1970, forKey: stepShownKey)
    }

    public static func setupStepShownAt(in defaults: UserDefaults = .standard) -> Date? {
        (defaults.object(forKey: stepShownKey) as? Double).map(Date.init(timeIntervalSince1970:))
    }

    /// "Got it" or the close button on the tip: gone for good.
    public static func markPinTipDone(in defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: pinTipDoneKey)
    }

    public static func pinTipDone(in defaults: UserDefaults = .standard) -> Bool {
        defaults.bool(forKey: pinTipDoneKey)
    }

    /// The reminder was scheduled. Never cleared, so it is once ever, pairing again included.
    public static func noteReminderScheduled(now: Date = Date(), in defaults: UserDefaults = .standard) {
        defaults.set(now.timeIntervalSince1970, forKey: reminderKey)
    }

    public static func reminderScheduledAt(in defaults: UserDefaults = .standard) -> Date? {
        (defaults.object(forKey: reminderKey) as? Double).map(Date.init(timeIntervalSince1970:))
    }
}
