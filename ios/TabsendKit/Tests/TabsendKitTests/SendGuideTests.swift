import Foundation
import Testing
@testable import TabsendKit

/// How to send from this phone (PLANS.md P-32): when each piece shows. Each test names one
/// rule from the plan and fails if that rule is undone.
struct SendGuideTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private let day: TimeInterval = 86_400
    private func ago(_ days: Double) -> Date { now.addingTimeInterval(-days * day) }
    /// A phone four hours ahead of UTC, where `now` is noon: the reminder's moment stays in
    /// the day, so the tests below are about the three days alone.
    private let noonCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 4 * 3600)!
        return calendar
    }()

    // MARK: the setup step

    @Test func setupStepShowsOnceAfterThisPhonesOwnPairing() {
        #expect(SendGuide.setupStepDue(armed: true, hasSendTarget: true, hasSent: false, otherSetupOpen: false))
        // Spent once shown, and never armed on a phone that only updated the app.
        #expect(!SendGuide.setupStepDue(armed: false, hasSendTarget: true, hasSent: false, otherSetupOpen: false))
    }

    @Test func aPhoneThatJoinsFirstWaitsForItsFirstOtherDevice() {
        #expect(!SendGuide.setupStepDue(armed: true, hasSendTarget: false, hasSent: false, otherSetupOpen: false))
        // The device arrives later: now it is due.
        #expect(SendGuide.setupStepDue(armed: true, hasSendTarget: true, hasSent: false, otherSetupOpen: false))
    }

    @Test func setupStepWaitsForAnotherSetupQuestion() {
        #expect(!SendGuide.setupStepDue(armed: true, hasSendTarget: true, hasSent: false, otherSetupOpen: true))
    }

    @Test func aPhoneThatAlreadySendsIsNotShownTheStep() {
        #expect(!SendGuide.setupStepDue(armed: true, hasSendTarget: true, hasSent: true, otherSetupOpen: false))
    }

    // MARK: the line under "Your devices"

    @Test func noOtherDeviceKeepsTheAddDeviceLine() {
        #expect(SendGuide.devicesFooter(hasOtherDevice: false, hasSendTarget: false, clipboardHasLink: false) == .addDevice)
        // Nothing to send to, so a copied link changes nothing.
        #expect(SendGuide.devicesFooter(hasOtherDevice: false, hasSendTarget: false, clipboardHasLink: true) == .addDevice)
    }

    @Test func theReminderShowsWheneverThereIsADeviceToSendTo() {
        #expect(SendGuide.devicesFooter(hasOtherDevice: true, hasSendTarget: true, clipboardHasLink: false) == .reminder)
    }

    @Test func aCopiedLinkTakesTheReminderLinesPlace() {
        #expect(SendGuide.devicesFooter(hasOtherDevice: true, hasSendTarget: true, clipboardHasLink: true) == .copiedLink)
    }

    @Test func onlyAConsoleBesidesThisPhoneShowsNothing() {
        #expect(SendGuide.devicesFooter(hasOtherDevice: true, hasSendTarget: false, clipboardHasLink: true) == SendGuide.DevicesFooter.none)
    }

    // MARK: the copied link

    @Test func copiedLinkTakesTheFirstWebAddress() {
        #expect(SendGuide.copiedLink("https://example.com/recipe") == "https://example.com/recipe")
        #expect(SendGuide.copiedLink("  Look at this https://example.com/a?b=1 later\n") == "https://example.com/a?b=1")
    }

    @Test func copiedLinkAddsHttpsToABareAddress() {
        #expect(SendGuide.copiedLink("example.com/recipe") == "https://example.com/recipe")
        #expect(SendGuide.copiedLink("www.example.org") == "https://www.example.org")
    }

    @Test func copiedLinkRefusesAnythingThatIsNotAWebLink() {
        #expect(SendGuide.copiedLink("") == nil)
        #expect(SendGuide.copiedLink("hello there") == nil)
        #expect(SendGuide.copiedLink("javascript:alert(1)") == nil)
        #expect(SendGuide.copiedLink("file:///etc/hosts") == nil)
        #expect(SendGuide.copiedLink("ftp://example.com/x") == nil)
        #expect(SendGuide.copiedLink("3.14") == nil)
        #expect(SendGuide.copiedLink("notes.") == nil)
    }

    // MARK: the pin tip

    @Test func pinTipShowsTheNextTimeTheAppOpensAfterTheFirstSend() {
        #expect(SendGuide.pinTip(firstSentAt: ago(1), openedAt: now, done: false))
    }

    @Test func pinTipWaitsForTheNextOpenAfterASendFromInsideTheApp() {
        // Sent after the app came to the front: not this time.
        #expect(!SendGuide.pinTip(firstSentAt: now, openedAt: ago(0.01), done: false))
    }

    @Test func pinTipNeedsASend() {
        #expect(!SendGuide.pinTip(firstSentAt: nil, openedAt: now, done: false))
        #expect(!SendGuide.pinTip(firstSentAt: ago(1), openedAt: nil, done: false))
    }

    @Test func pinTipIsGoneForGoodOnceDone() {
        #expect(!SendGuide.pinTip(firstSentAt: ago(1), openedAt: now, done: true))
    }

    @Test func pinTipComesBeforeTheShareBoxAndTheReviewAsk() {
        #expect(InAppAsks.shareBox(
            plan: .account, accountDoor: true, firstHomeAt: ago(40), deviceCount: 2,
            handledAt: nil, lastReviewAskAt: nil, reviewAskedThisSession: false,
            pinTipShowing: true, now: now
        ) == nil)
        #expect(InAppAsks.shareBox(
            plan: .account, accountDoor: true, firstHomeAt: ago(40), deviceCount: 2,
            handledAt: nil, lastReviewAskAt: nil, reviewAskedThisSession: false,
            pinTipShowing: false, now: now
        ) == .credit)
        let review: (Bool) -> Bool = { tip in
            InAppAsks.reviewAsk(
                lastSuccessfulSendAt: self.now.addingTimeInterval(-60), firstHomeAt: self.ago(10),
                deviceCount: 2, askDates: [], shareBoxHandledAt: nil,
                shareBoxShownThisSession: false, reviewAskedThisSession: false,
                errorShowing: false, pinTipShowing: tip, now: self.now
            )
        }
        #expect(!review(true))
        #expect(review(false))
    }

    // MARK: the reminder

    @Test func reminderIsThreeDaysAfterTheStepFirstShowed() {
        let fire = SendGuide.reminderFireDate(
            stepShownAt: now, hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        )
        #expect(fire == now.addingTimeInterval(3 * day))
    }

    @Test func reminderNeedsNotificationsOn() {
        #expect(SendGuide.reminderFireDate(
            stepShownAt: now, hasSent: false, scheduledBefore: false,
            notificationsAllowed: false, now: now, calendar: noonCalendar
        ) == nil)
    }

    @Test func reminderIsNeverForAPhoneThatSent() {
        #expect(SendGuide.reminderFireDate(
            stepShownAt: now, hasSent: true, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) == nil)
    }

    @Test func reminderIsOnceEver() {
        #expect(SendGuide.reminderFireDate(
            stepShownAt: now, hasSent: false, scheduledBefore: true,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) == nil)
    }

    @Test func reminderNeedsTheStepToHaveShown() {
        #expect(SendGuide.reminderFireDate(
            stepShownAt: nil, hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) == nil)
    }

    @Test func notificationsTurnedOnLaterStillGetTheSameMoment() {
        // Notifications were off when the step showed, on a day later: the reminder keeps
        // its moment, three days after the step.
        #expect(SendGuide.reminderFireDate(
            stepShownAt: ago(1), hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) == ago(1).addingTimeInterval(3 * day))
    }

    @Test func aReminderWhoseMomentHasPassedIsNotScheduled() {
        #expect(SendGuide.reminderFireDate(
            stepShownAt: ago(3), hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) == nil)
        #expect(SendGuide.reminderFireDate(
            stepShownAt: ago(2.99), hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) == nil)
        #expect(SendGuide.reminderFireDate(
            stepShownAt: ago(2.9), hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: now, calendar: noonCalendar
        ) != nil)
    }

    @Test func theReminderNeverRingsAtNight() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Chicago"))
        func at(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Date {
            calendar.date(from: DateComponents(year: 2026, month: 11, day: day, hour: hour, minute: minute))!
        }
        // Daytime stays as it is.
        #expect(SendGuide.daytime(at(16, 14, 30), calendar: calendar) == at(16, 14, 30))
        #expect(SendGuide.daytime(at(16, 9), calendar: calendar) == at(16, 9))
        #expect(SendGuide.daytime(at(16, 20, 59), calendar: calendar) == at(16, 20, 59))
        // Early morning moves to 10:00 that day; the evening to 10:00 the next.
        #expect(SendGuide.daytime(at(16, 6), calendar: calendar) == at(16, 10))
        #expect(SendGuide.daytime(at(16, 23, 30), calendar: calendar) == at(17, 10))
        #expect(SendGuide.daytime(at(16, 21), calendar: calendar) == at(17, 10))
        // Through the whole rule: the step at 23:30 rings three days later at 10:00.
        #expect(SendGuide.reminderFireDate(
            stepShownAt: at(13, 23, 30), hasSent: false, scheduledBefore: false,
            notificationsAllowed: true, now: at(13, 23, 31), calendar: calendar
        ) == at(17, 10))
    }

    // MARK: "This phone has sent"

    @Test func markSentKeepsTheFirstTime() {
        let store = MemoryStore()
        SendGuide.markSent(store: store, now: ago(2))
        SendGuide.markSent(store: store, now: now)
        #expect(store.firstSentAt == ago(2))
    }

    @Test func unpairKeepsTheSentFlag() {
        let store = MemoryStore()
        SendGuide.markSent(store: store, now: now)
        store.clear()
        #expect(store.firstSentAt == now)
    }

    // MARK: what the app remembers

    @Test func theAppRemembersEachPieceOnce() throws {
        let defaults = try #require(UserDefaults(suiteName: "SendGuideTests-\(UUID().uuidString)"))
        #expect(!SendGuide.setupStepArmed(in: defaults))
        #expect(SendGuide.setupStepShownAt(in: defaults) == nil)
        SendGuide.armSetupStep(in: defaults)
        #expect(SendGuide.setupStepArmed(in: defaults))
        SendGuide.noteSetupStepShown(now: ago(1), in: defaults)
        #expect(!SendGuide.setupStepArmed(in: defaults))
        // Pairing again arms it again; the first time stays, for the reminder.
        SendGuide.armSetupStep(in: defaults)
        SendGuide.noteSetupStepShown(now: now, in: defaults)
        #expect(SendGuide.setupStepShownAt(in: defaults) == ago(1))

        #expect(!SendGuide.pinTipDone(in: defaults))
        SendGuide.markPinTipDone(in: defaults)
        #expect(SendGuide.pinTipDone(in: defaults))

        #expect(SendGuide.reminderScheduledAt(in: defaults) == nil)
        SendGuide.noteReminderScheduled(now: now, in: defaults)
        #expect(SendGuide.reminderScheduledAt(in: defaults) == now)
    }
}

/// Every send sets the flag, whatever the relay answers: `Sender.send` is the one path the
/// share extension, Send again and the copied-link row all take.
struct SendSetsTheSentFlagTests {
    @Test func aSendSetsTheFlagAndASecondKeepsTheFirstTime() async throws {
        let store = MemoryStore()
        let me = Identity.generate()
        let them = Identity.generate()
        store.identity = me
        store.registration = Registration(
            endpointId: "me", groupId: "g", deviceToken: "tok",
            relayUrl: "https://relay.example", label: "Phone"
        )
        let target = Endpoint(
            id: "b", groupId: "g", kind: "extension", browser: "chrome", platform: nil,
            label: "Chrome", deviceName: nil, e2ePubkey: them.publicKey,
            presence: "online", lastSeenAt: "2026-10-15T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z"
        )
        let stub = StubServer()
        stub.stub("/v1/messages", status: 200, json: #"{"accepted":[],"rejected":[]}"#)
        let api = ApiClient(relayUrl: stub.baseURL, deviceToken: "tok", session: stub.session())
        #expect(store.firstSentAt == nil)

        let payload = SendPayload(url: "https://example.com/a", title: nil, sentAt: WireDate.string(from: Date()))
        let first = await Sender.send(payload: payload, to: target, store: store, api: api)
        #expect(first.ok)
        let firstAt = try #require(store.firstSentAt)

        _ = await Sender.send(payload: payload, to: target, store: store, api: api)
        #expect(store.firstSentAt == firstAt)
    }

    @Test func aSendTheRelayRefusesStillCounts() async throws {
        let store = MemoryStore()
        store.identity = Identity.generate()
        store.registration = Registration(
            endpointId: "me", groupId: "g", deviceToken: "tok",
            relayUrl: "https://relay.example", label: "Phone"
        )
        let target = Endpoint(
            id: "b", groupId: "g", kind: "extension", browser: nil, platform: nil,
            label: "Browser", deviceName: nil, e2ePubkey: Identity.generate().publicKey,
            presence: "online", lastSeenAt: "2026-10-15T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z"
        )
        let stub = StubServer()
        stub.stub("/v1/messages", status: 200, json: #"{"accepted":[],"rejected":[{"id":"x","reason":"unknown_target"}]}"#)
        let api = ApiClient(relayUrl: stub.baseURL, deviceToken: "tok", session: stub.session())
        _ = await Sender.send(
            payload: SendPayload(url: "https://example.com/a", title: nil, sentAt: WireDate.string(from: Date())),
            to: target, store: store, api: api
        )
        #expect(store.firstSentAt != nil)
    }
}
