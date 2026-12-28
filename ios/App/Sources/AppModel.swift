import Foundation
import SwiftUI
import UIKit
import TabsendKit

/// Central app state: registration, endpoint list, stream lifecycle, and the
/// join/unpair/pair-another flows. The behavioural model mirrors the Android
/// MainActivity + TabsendApp pair.
@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()

    let store: TabsendStore = AppGroupStore()

    @Published var registration: Registration?
    @Published var endpoints: [Endpoint] = []
    @Published var joining = false
    @Published var banner: String?
    /// A pairing deep link opened while unpaired; JoinView consumes it.
    @Published var pendingDeepLink: Pairing.Parsed?
    /// True on the US App Store, the only storefront where the sign-up door on the first screen
    /// and the Account group in Settings may show (docs/PLANS.md P-25). False while the
    /// storefront is not known yet, so the screen without the door is what shows first.
    @Published private(set) var accountSetupAvailable = false
    /// What Tabsend's service last told this phone about its plan (`GroupService`, from the relay
    /// through `GET /v1/group`), or nil: a self-hosted relay says nothing, so the phone shows no
    /// trial line, no trial notice and no Account group. Never worked out from a date or a tap.
    @Published private(set) var servicePlan: GroupService.Plan? = AppModel.currentServicePlan()
    /// The first setup link the account site handed back after the sign-up this phone began.
    /// While it is set, the first screen shows "Name this phone".
    @Published var accountArrival: AccountArrival?
    /// A sign-in page to open in a sheet (a `/app-signin` link from the email).
    @Published var accountSignInURL: URL?
    /// True while the app is using a sign-up link (the account site is being asked).
    @Published private(set) var redeemingAccountLink = false

    private var stream: StreamClient?
    private var deliverer: Deliverer?

    /// The tabs still on this phone because the relay hasn't taken them, newest
    /// first. Kept SEPARATE from any "waiting for <device>" count: that counts
    /// tabs the relay already HAS and is holding for a sleeping target, and its
    /// source is the relay's own outbox, which is unreachable exactly when tabs
    /// start piling up here. During an outage it reads zero (INTERACTION_FLOWS §4b).
    @Published var heldTabs: [OutboundItem] = []
    /// Where `heldTabs` stand against this phone's device watch (P-15 item 3):
    /// which are waiting for a new device, and where they may go.
    @Published private(set) var heldTargets = HeldTargets(watch: nil, list: [], selfId: nil)
    /// The standing relay-outage line, or nil while the relay is answering (or
    /// has only just gone quiet — there is a 30 s grace).
    @Published var relayOutage: String?
    /// True when notifications are off, which makes `heldTabs` the ONLY surface
    /// a waiting or failed send has.
    @Published var notificationsDenied = false
    /// The group's history, batch-grouped and newest first [0028]: sent and
    /// received in one timeline, including transfers this phone was neither end
    /// of. The grouped form rather than the raw list: every reader of it wants
    /// groups, and grouping in one place keeps the screen free of list logic.
    @Published var historyGroups: [HistoryGroup] = []
    /// How many received tabs have not been opened yet — the badge on the way in,
    /// so the screen advertises itself exactly when it has something to offer.
    /// Counted from the inbox, which is where "opened" is actually recorded.
    @Published var unopenedReceived = 0
    /// True when the wake path can be offered at all [0032]: this build knows a
    /// forwarder AND the paired relay says it has one. Both have to hold, so the
    /// settings section appears only where the toggle would do something.
    @Published var wakePathAvailable = false
    /// The P-5 opt-out, read the way a toggle wants it: on means instant delivery.
    @Published var instantDeliveryOn = true
    /// The Website images switch. Off means no site is contacted for a picture.
    @Published var websiteImagesOn = true
    /// False once the relay has told us it does not know ADR-0028's routes. An app
    /// updates itself and a self-hosted relay is updated by hand, so this is a
    /// normal state to sit in, not a failure — the screen explains it instead of
    /// showing an empty list with no reason for being empty.
    @Published var relayKeepsHistory = true
    /// Announced as new, never answered, then gone from the list (GH7), until dismissed.
    @Published var vanishedDevices: [NewDeviceNotice] = []
    /// A reset of the group that is waiting and that this phone has not answered
    /// "It was me" (P-18 item 12). The card at the top of the home screen.
    @Published var pendingReset: GroupResetState?
    /// True while "Stop the reset" is on its way to the relay.
    @Published var stoppingReset = false
    /// An old offline copy of THIS phone found right after it paired (a reinstall), offered
    /// for replacing (docs/PLANS.md P-31 item 2). Set only by `join`, never stored, so it shows
    /// during this phone's own setup and never on a later launch or another device.
    @Published var replacingOffer: Endpoint? {
        // Answered (or nothing to offer): the setup has no question open any more, so the
        // "Send from this phone" step may follow (P-32).
        didSet {
            if replacingOffer == nil && oldValue != nil { setupQuestionsDone() }
        }
    }
    /// Old device ids answered "Keep" on the "Replaced by Dia 2?" line of the device list
    /// (docs/PLANS.md P-31 item 5). Stored on this phone only; nothing is sent to the relay.
    @Published private(set) var keptReplaced: [String] = []

    private init() {
        registration = store.registration
        endpoints = store.cachedEndpoints
        keptReplaced = store.keptReplaced
        RelayHealthTracker.install(store: store)
        Reachability.shared.start()
        refreshSendState()
        refreshHistory()
        refreshWakeState()
        websiteImagesOn = !store.websiteImagesOff
        refreshNewDevices()
        refreshGroupResetCard()
    }

    // MARK: the account door (PLANS.md P-19, P-25)

    /// Follows the App Store the app came from, for as long as the app runs. Started once,
    /// from the root view.
    func watchStorefront() async {
        accountSetupAvailable = AccountSetup.allowsAccountSetup(
            storefrontCountryCode: await StorefrontWatcher.currentCountryCode()
        )
        for await code in StorefrontWatcher.changes() {
            accountSetupAvailable = AccountSetup.allowsAccountSetup(storefrontCountryCode: code)
        }
    }

    /// DEBUG builds only: `-TabsendOpenLink <setup link>` on the launch line hands the app a link
    /// as if it had been opened from outside. The Simulator cannot open an https link in the app,
    /// so this is how the screens that follow a link get looked at. A release build ignores it.
    func openLinkFromLaunchSettings() {
        #if DEBUG
        guard registration == nil,
              let link = UserDefaults.standard.string(forKey: "TabsendOpenLink") // l10n-ignore: launch setting name
        else { return }
        if let url = URL(string: link), AccountLink.parse(url, site: AccountSite.base) != nil {
            openIncoming(url)
        } else if let parsed = Pairing.parse(link) {
            pendingDeepLink = parsed
        }
        #endif
    }

    /// The person opened the sign-up sheet: a setup link that arrives soon is its own.
    func accountSignupStarted() {
        AccountSetup.markStarted()
    }

    // MARK: links that open the app (docs/PLANS.md P-19)

    /// A link iOS handed the app: one from the account site's email (a universal link), else a
    /// pairing link. `tabsend://` is never taken for either: any web page can open it.
    func openIncoming(_ url: URL) {
        if let link = AccountLink.parse(url, site: AccountSite.base) {
            Task { await openAccountLink(link) }
            return
        }
        guard registration == nil else { return }
        // An address on the account site that is not an account link is nothing to pair with: its
        // fragment could name any relay (security review v0.11.0, AL2).
        if AccountLink.isOnSite(url, site: AccountSite.base) { return }
        // Parsed from the full link, so the device tags it vouches for come along (P-23).
        if let parsed = Pairing.parse(url.absoluteString) {
            pendingDeepLink = parsed
        }
    }

    /// `/app-start`: this phone finishes the sign-up itself (the account site's answer holds the
    /// group's first setup link) and goes on to "Name this phone". `/app-signin`: the sign-in
    /// page opens in the sheet and signs in there.
    func openAccountLink(_ link: AccountLink) async {
        switch link {
        case .signIn:
            // Only the phone that asked for a sign-in link takes it: a link forwarded from
            // someone else's email would sign this phone in as them (review AL3). The site
            // checks the number too; a phone that made none has no page to open.
            guard let number = AccountSetup.livePhoneNumber() else {
                banner = Self.linkForAnotherPhoneLine
                return
            }
            accountSignInURL = link.signInPage(number: number, site: AccountSite.base)
        case .newAccount(let token):
            // A phone that is paired has its group; a second one is not made here. And only a
            // phone that asked for a sign-up takes the link: one that arrives cold, from someone
            // else's email, would put this phone in a stranger's group (review AL1).
            guard registration == nil, !redeemingAccountLink else { return }
            guard AccountSetup.isPending(), let number = AccountSetup.livePhoneNumber() else {
                banner = Self.linkForAnotherPhoneLine
                return
            }
            banner = nil
            redeemingAccountLink = true
            defer { redeemingAccountLink = false }
            do {
                let handBack = try await AccountSiteClient.redeem(token: token, number: number, site: AccountSite.base)
                guard let setupLink = handBack.setupLink else {
                    banner = String(
                        localized: "This account already has a device. On a paired device, choose Add a device, then scan its code here.",
                        comment: "Banner on the first-run screen after the sign-in link from the email was used for an account that already has a device. The setup link only exists while the account's group is empty, so this phone is added from a paired device instead."
                    )
                    return
                }
                accountArrival = AccountArrival(
                    link: setupLink,
                    accountCreated: handBack.created,
                    trialEndsAt: handBack.trialEndsAt,
                    maskedEmail: handBack.maskedEmail
                )
            } catch AccountSiteError.otherPhone {
                banner = Self.linkForAnotherPhoneLine
            } catch AccountSiteError.linkExpired {
                banner = String(
                    localized: "That sign-in link has expired or was already used. Set up an account again to get a new one.",
                    comment: "Banner on the first-run screen when the sign-in link from the email is too old (it lasts 15 minutes) or was already used."
                )
            } catch AccountSiteError.unreachable {
                banner = String(
                    localized: "Couldn't reach Tabsend's service. Check your connection, then open the link in your email again.",
                    comment: "Banner on the first-run screen when the app could not reach Tabsend's own hosted service to finish setting up an account."
                )
            } catch {
                banner = String(
                    localized: "Something went wrong. Open the link in your email again.",
                    comment: "Banner on the first-run screen when the answer from Tabsend's own hosted service could not be read."
                )
            }
        }
    }

    /// The line for an account link this phone did not ask for: the site said so, or this phone
    /// has no sign-in or sign-up of its own waiting (review AL1, AL3).
    private static var linkForAnotherPhoneLine: String {
        String(
            localized: "This link only works on the phone that asked for it. Ask for a new one in this app.",
            comment: "Banner when an emailed account link is opened on a phone other than the one that asked for it (for example a link forwarded to someone else), or on a phone with no sign-in or sign-up waiting. The person is told to ask for a new link inside the app."
        )
    }

    // MARK: the reset that waits (PLANS.md P-18 item 12)

    /// Re-read the card from the store. Local only: the relay is asked wherever the
    /// device list is (`refreshEndpoints`), on the stream's `group_updated`, and in
    /// the background wake.
    func refreshGroupResetCard() {
        pendingReset = GroupReset.current(store: store)
    }

    /// Ask the relay whether a reset is waiting; announce a new one once.
    func refreshGroupReset() async {
        guard let api, registration != nil else { return }
        if let reset = await GroupReset.refresh(api: api, store: store) {
            await Notifications.postGroupReset(reset)
        }
        refreshGroupResetCard()
        // The same answer carries the plan words (GroupReset.refresh kept them).
        servicePlan = Self.currentServicePlan()
    }

    /// The plan words as last said by the relay. DEBUG builds only: `-TabsendServicePlan trial`
    /// (or `trial_ended`, `account`) on the launch line stands in for them, because the
    /// Simulator's unsigned build cannot read its own pairing back from the store the plan
    /// words are fetched under (no shared App Group), so the screens that follow could not
    /// otherwise be looked at. A release build ignores it.
    private static func currentServicePlan() -> GroupService.Plan? {
        #if DEBUG
        switch UserDefaults.standard.string(forKey: "TabsendServicePlan") { // l10n-ignore: launch setting name
        case "trial": return .trial(endsAt: Date().addingTimeInterval(13 * 86_400))
        case "trial_ended": return .trialEnded
        case "account": return .account
        default: break
        }
        #endif
        return GroupService.current()
    }

    /// "Stop the reset". On success the card goes and the short confirmation shows;
    /// on failure the card stays and the reason shows, the way other actions do.
    func stopGroupReset() async {
        guard let api, !stoppingReset else { return }
        stoppingReset = true
        defer { stoppingReset = false }
        do {
            try await GroupReset.stop(api: api, store: store)
            banner = GroupReset.stoppedLine
        } catch let error as ApiError {
            banner = RelayErrorText.line(error, during: .stopReset)
        } catch {
            banner = relayUnreachableBanner()
        }
        refreshGroupResetCard()
    }

    /// "It was me": hides this reset on this phone only. A new reset shows again.
    func dismissGroupReset(_ reset: GroupResetState) {
        GroupReset.dismiss(requestedAt: reset.requestedAt, store: store)
        refreshGroupResetCard()
    }

    // MARK: new devices (PLANS.md P-10)

    /// Re-read the "joined, then disappeared" notices. Local only: the rule itself runs
    /// wherever a device list is fetched (`refreshEndpoints`, and the drain, in the
    /// foreground and in the background). A device that joined is told once, by
    /// notification, and nothing on screen waits for an answer (P-23).
    func refreshNewDevices() {
        vanishedDevices = NewDevices.vanished(store: store)
        // A removal or a new list changes where a held tab may go.
        refreshHeldTargets()
    }

    /// Dismiss one "joined, then disappeared" notice on this phone only.
    func dismissVanished(id: String) {
        NewDevices.dismissVanished(id: id, store: store)
        refreshNewDevices()
    }

    /// Remove another device from the group, from its row.
    ///
    /// A relay that answers "not found" means it is already gone, which is what
    /// was asked for, so that counts as done. Returns false (and says why in
    /// `banner`) only when the device may still be in the group.
    @discardableResult
    func removeDevice(id: String) async -> Bool {
        guard let api, let reg = registration, id != reg.endpointId else { return false }
        do {
            // The relay said yes; only the relay says the device is gone. The removal is
            // written into the watch here rather than waiting for a list to show it, so a
            // relay that keeps the device listed cannot keep it on the history key (X13).
            try await NewDevices.removeFromGroup(id: id, api: api, store: store)
        } catch let error as ApiError {
            banner = RelayErrorText.line(error, during: .removeDevice)
            return false
        } catch {
            banner = relayUnreachableBanner()
            return false
        }
        endpoints.removeAll { $0.id == id }
        store.cachedEndpoints = endpoints
        ShareSuggestions.sync(endpoints: endpoints, store: store)
        refreshNewDevices()
        return true
    }

    // MARK: the wake path [0032]

    /// Re-read what the wake path currently is. Cheap and local: no network.
    ///
    /// The registration is re-read too, because `WakePath` writes the relay's forwarder
    /// hint onto it: without this the model would hold a copy from before the hint
    /// arrived and the next rename would write that stale copy back.
    func refreshWakeState() {
        if let fresh = store.registration, fresh != registration { registration = fresh }
        wakePathAvailable = WakePath.isConfigured
            && WakePath.relayAdvertisesForwarder(store: store)
        instantDeliveryOn = !store.instantDeliveryOptOut
    }

    /// Tell the relay which transport this phone is on now. One heartbeat, which is
    /// where a stored subscription is rewritten [0032].
    func rotateWakeTransport() async {
        guard let api else { return }
        await WakePath.heartbeat(store: store, api: api)
        refreshWakeState()
    }

    func setWebsiteImages(_ on: Bool) {
        store.websiteImagesOff = !on
        websiteImagesOn = on
    }

    /// The P-5 opt-out, both directions.
    ///
    /// Turning it OFF disconnects the doorbell at both ends rather than just stopping
    /// the phone from listening: the wake token is revoked at the forwarder, the local
    /// copy goes, Apple is told to stop, and the relay is moved back to
    /// `{transport:"none"}` on the same beat. A relay left holding a token nobody
    /// answers would keep spending wakes on a phone that asked not to be rung.
    ///
    /// Turning it ON asks Apple for a token again; the mint and the rotation follow
    /// from the delegate callback, so there is nothing to await here.
    func setInstantDelivery(_ on: Bool) async {
        store.instantDeliveryOptOut = !on
        instantDeliveryOn = on
        if on {
            RemoteNotifications.registerIfEnabled()
        } else {
            await WakePath.revoke(store: store)
            RemoteNotifications.stop()
        }
        await rotateWakeTransport()
    }

    /// Rebuild the merged history [0028]. Called on foreground, after every drain,
    /// and whenever the screen appears — arrivals, sends and opens all happen while
    /// no view is looking.
    ///
    /// The cache is merged with the inbox HERE rather than only when the relay
    /// answers, so a tab that just arrived is on the screen immediately instead of
    /// waiting for the next history fetch to notice it.
    func refreshHistory() {
        guard let reg = registration else {
            historyGroups = []
            unopenedReceived = 0
            return
        }
        let items = History.merge(
            relay: store.history,
            inbox: store.inbox,
            selfEndpointId: reg.endpointId,
            selfLabel: reg.label
        )
        historyGroups = Inbox.group(items)
        unopenedReceived = store.inbox.filter { $0.openedAt == nil }.count
    }

    /// Stamp received tabs opened, then republish. Used by the row tap and by a
    /// notification tap, which is the case that matters: on iOS the tap comes
    /// back through the app, so unlike Android no trampoline is needed to see it.
    func markReceivedOpened(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        store.updateInbox { Inbox.markOpened($0, ids: Set(ids), at: Date()) }
        refreshHistory()
    }

    /// Re-send a tab that never arrived, to the device it was meant for.
    ///
    /// Possible only because the source kept its plaintext — which is ADR-0028's
    /// point: before it, the sending device dropped the tab the moment the relay
    /// accepted, so there was nothing left to try again with.
    ///
    /// Returns the line to show rather than setting `banner`: the history screen is
    /// pushed on top of the one that renders banners, so the answer would otherwise
    /// appear behind the user and be stale by the time they saw it.
    @discardableResult
    func sendAgain(_ item: HistoryItem) async -> String {
        // The button is hidden for a link that fails the open check; this refuses
        // it too, so no other path can re-send one (`History.sendAgainPayload`).
        guard let again = History.sendAgainPayload(item), let api else { return Feedback.sendFailed }
        // A device that has left the group is offered a choice instead
        // (`sendAgainChoices`); this is the same device again.
        guard heldTargets.sendAgainChoices(for: item.targetEndpointId) == nil,
              let target = endpoints.first(where: { $0.id == item.targetEndpointId }) else {
            return String(
                localized: "That device isn't in your group any more.",
                comment: "Message on the History screen after Send again, when the device the tab was meant for has left the group."
            )
        }
        let result = await Sender.send(payload: again, to: target, store: store, api: api)
        sentFromApp()
        refreshSendState()
        if result.ok && !result.queued { considerReviewAsk(sendJustSucceeded: true) }
        return result.banner.headline
    }

    /// What "Send again" offers for a tab whose device may have left the group
    /// (PLANS P-31 item 4): nil for the same device, else the devices to pick from.
    func sendAgainChoices(_ item: HistoryItem) -> [Endpoint]? {
        heldTargets.sendAgainChoices(for: item.targetEndpointId)
    }

    /// The title of that choice: "Dia is no longer in your group." "Was removed"
    /// only when this phone removed it, as for a held tab.
    func sendAgainGoneLine(_ item: HistoryItem) -> String {
        GoneTargetCopy.removedLine(
            item.targetLabel,
            removedHere: heldTargets.removedIds.contains(item.targetEndpointId)
        )
    }

    /// "Send again" to the device picked instead of one that has left the group.
    /// The pick is checked again against the store, so a list that changed while
    /// the choice was open cannot carry the tab somewhere else.
    @discardableResult
    func sendAgain(_ item: HistoryItem, to picked: Endpoint) async -> String {
        guard let again = History.sendAgainPayload(item), let api else { return Feedback.sendFailed }
        let current = HeldTargets(store: store)
        guard let target = current.sendAgainChoices(for: item.targetEndpointId)?
            .first(where: { $0.id == picked.id })
        else { return Feedback.sendFailed }
        let result = await Sender.send(payload: again, to: target, store: store, api: api)
        sentFromApp()
        refreshSendState()
        return result.banner.headline
    }

    /// Re-read the two send-side truths the paired screen owes the user: whether
    /// the relay is answering, and which tabs are stuck behind it. Cheap, and
    /// called on every foreground and after every drain, because both can change
    /// while the app isn't looking (the share extension is a separate process).
    func refreshSendState() {
        // Once this phone has sent (from anywhere, the share extension included), the one
        // reminder must not be left waiting (P-32 item 6). The extension takes it down
        // itself; this is the second hand, on every return and every background wake.
        if store.firstSentAt != nil { SendGuide.cancelReminder() }
        heldTabs = store.outboundQueue.sorted { lhs, rhs in lhs.createdAt > rhs.createdAt }
        refreshHeldTargets()
        let now = Date()
        if let health = RelayHealthTracker.shared.current(),
           RelayHealth.isDown(health, now: now),
           let reg = registration {
            relayOutage = Feedback.relayDownLine(
                relayUrl: reg.relayUrl,
                sinceMinutes: health.minutesSinceLastOk(now: now)
            )
        } else {
            relayOutage = nil
        }
        // This list and the "Waiting to send" notices in Notification Center are
        // the same claim on two surfaces, so they are reconciled together:
        // anything the list no longer shows must not still be sitting there
        // saying the relay is unreachable. The flush does this too — here as well
        // because opening the app is the moment a stale notice is most obviously
        // wrong, and because a foreground drain may not run at all.
        // A tab waiting for a new device has no true "Waiting to send" notice.
        let held = SendNotifications.waitingIds(heldTabs)
        Task { await SendNotifications.reconcilePending(held: held) }
        Task {
            let allowed = await Notifications.enabled()
            notificationsDenied = !allowed
            await chooseRingStyle(notificationsAllowed: allowed)
        }
    }

    /// Keep the forwarder's ring style in step with the notification permission
    /// (docs/PLANS.md P-29): `alert` while notifications are allowed, `background` when
    /// they are not. Read on every foreground, so a permission changed in Settings is
    /// picked up the next time the app opens. Nothing happens unless the style changed.
    func chooseRingStyle(notificationsAllowed: Bool) async {
        guard WakePath.isEnabled(store: store) else { return }
        let style = WakePath.preferredRingStyle(notificationsAllowed: notificationsAllowed)
        guard let record = store.wakeRegistration, record.effectiveRingStyle != style else { return }
        if await WakePath.ringStyleChosen(style, store: store) {
            await rotateWakeTransport()
        }
    }

    /// Abandon held tabs, from the swipe on the waiting list (§4f).
    ///
    /// A pure local delete: nothing is transmitted, because there is nothing to
    /// retract. Be honest about what it cannot do — an item whose POST is in
    /// flight at this instant may still be accepted and delivered, and a tab the
    /// relay has already taken is beyond any of this. It stops Tabsend trying;
    /// it is not an unsend.
    ///
    /// Takes offsets rather than an id because that is what `.onDelete` hands
    /// over, and they index `heldTabs` — the SORTED list on screen — not the
    /// stored queue, so they are resolved to ids here before anything is
    /// removed. `refreshSendState` then re-reads the queue and reconciles the
    /// "Waiting to send" notices against it, which is what takes the abandoned
    /// tab's own notice out of Notification Center (§4d).
    func cancelHeld(at offsets: IndexSet) {
        for id in offsets.map({ heldTabs[$0].id }) {
            Sender.cancelHeld(id: id, store: store)
        }
        refreshSendState()
    }

    /// Re-read where the held tabs stand against this phone's device watch: which
    /// devices it has accepted, which it removed itself, and where a tab whose
    /// device is gone may go. From the store, the same reading the flush makes, so
    /// the screen and the flush cannot disagree about a tab (P-15 item 3, L3).
    /// Run with the send state and with the notices, the two moments either
    /// half of it can change.
    private func refreshHeldTargets() {
        heldTargets = HeldTargets(store: store)
    }

    /// Whether a held tab waits for a device that has left the group (P-15 item 3):
    /// one this phone's watch no longer accepts, or the relay refused.
    func isTargetGone(_ item: OutboundItem) -> Bool {
        heldTargets.isGone(item)
    }

    /// The line under a held tab whose device is gone. "Was removed" only when
    /// this phone removed it; otherwise the relay is all this phone has to go on.
    func goneLine(for item: OutboundItem) -> String {
        GoneTargetCopy.removedLine(item.targetLabel, removedHere: heldTargets.removedHere(item))
    }

    /// The devices a held tab can be moved to (`NewDevices.heldTabChoices`): the
    /// devices this phone has accepted, never itself, a console, or one still
    /// waiting for an answer. The device the tab was for is among them once it is
    /// accepted again.
    func retargetChoices(for item: OutboundItem) -> [Endpoint] {
        heldTargets.choices.sorted { $0.label.lowercased() < $1.label.lowercased() }
    }

    /// Send a held tab whose device is gone to another device instead. It is
    /// sealed again for that device and queued in the old one's place; the drain
    /// then sends it now, or when the relay is back. `Sender.retargetHeld` checks
    /// the choice again against the store, so a stale menu cannot get past it.
    func retargetHeld(_ item: OutboundItem, to target: Endpoint) {
        Sender.retargetHeld(id: item.id, to: target, store: store)
        refreshSendState()
        Task { await drain() }
    }

    var api: ApiClient? {
        guard let reg = registration else { return nil }
        return ApiClient(
            relayUrl: reg.relayUrl,
            deviceToken: reg.deviceToken,
            certFingerprint: reg.certFingerprint
        )
    }

    // MARK: lifecycle

    /// Foreground entry point: drain, refresh devices, hold the stream open.
    func appBecameActive() {
        guard registration != nil else { return }
        openedAt = Date()
        syncSendGuide()
        // A background wake may have found a new device, or a pending reset, while
        // the app was away.
        refreshNewDevices()
        refreshGroupResetCard()
        startStream()
        Task {
            await drain()
            await refreshEndpoints()
            await heartbeat()
            refreshSendState()
            refreshHistory()
            syncSendGuide()
            considerReviewAsk()
        }
        BackgroundRefresh.schedule()
    }

    // MARK: how to send from this phone (P-32)

    /// The "Send from this phone" screen is up: by itself once after pairing, or from "Show
    /// me how", Settings or the reminder. Its rules are `SendGuide`.
    @Published var sendGuideShowing = false
    /// A web link is on the clipboard. Looked at with pattern detection only, which reads
    /// nothing and shows no pop-up; the link is read when Paste is tapped.
    @Published var clipboardHasLink = false
    /// The tip to put Tabsend first is on Home.
    @Published var pinTipShowing = false
    /// The link Paste read, while the device picker is open. Nothing else keeps it.
    @Published var pastedLink: String?
    /// True from a successful pairing until its own questions are answered (notifications,
    /// "Is this phone replacing ...?"), so the step does not cover them.
    var setupQuestionsOpen = false
    /// A sheet is up on Home (the QR code, the account site, the share sheet). The step
    /// waits for it, and follows when it closes.
    var homeSheetOpen = false {
        didSet { if oldValue && !homeSheetOpen { considerSendGuide() } }
    }
    /// When the app last came to the front, for the tip's "the next time the app opens".
    var openedAt: Date?
    /// The clipboard as it was when a link from it was sent, or when the app copied its own
    /// setup link: not offered again. A change number only, never what was copied.
    var ignoredClipboardChange: Int?

    // MARK: the in-app asks (P-22)

    /// Bumped when Apple's review pop-up should be requested; the tab view watches it.
    @Published private(set) var reviewRequest = 0
    /// Set while the share box is on Home, so no review ask follows it in the same session.
    private(set) var shareBoxShownThisSession = false
    private var reviewAskedThisSession = false
    /// Changes when the box is dismissed or Share is tapped, so Home redraws.
    @Published private(set) var shareBoxHandledAt: Date? = InAppAsks.shareBoxHandledAt()

    /// Home was drawn: starts the clock the 7 and 30 day rules count from.
    func noteHomeShown() {
        InAppAsks.noteHomeShown()
    }

    /// The box's variant now, or nil. Not shown to a phone whose Home was never drawn.
    var shareBoxVariant: InAppAsks.Variant? {
        InAppAsks.shareBox(
            plan: servicePlan,
            accountDoor: accountSetupAvailable,
            firstHomeAt: InAppAsks.firstHomeAt(),
            deviceCount: endpoints.count,
            handledAt: shareBoxHandledAt,
            lastReviewAskAt: InAppAsks.reviewAskDates().max(),
            reviewAskedThisSession: reviewAskedThisSession,
            relayIsHosted: InAppAsks.isHostedRelay(registration?.relayUrl ?? ""),
            pinTipShowing: pinTipShowing,
            now: Date()
        )
    }

    func shareBoxAppeared() { shareBoxShownThisSession = true }

    /// Dismissed, or Share tapped in the box: gone for a year.
    func shareBoxHandled() {
        InAppAsks.markShareBoxHandled()
        shareBoxHandledAt = Date()
    }

    /// Asks Apple for the review pop-up when the rules say it is a good moment. `sendJustSucceeded`
    /// is true right after a send from this app; otherwise the newest tab this phone sent is
    /// read from the history (the share sheet sends from another process).
    func considerReviewAsk(sendJustSucceeded: Bool = false) {
        guard let reg = registration else { return }
        let now = Date()
        var sentAt: Date? = sendJustSucceeded ? now : nil
        if sentAt == nil {
            sentAt = historyGroups.flatMap { $0.items }
                .filter { $0.sourceEndpointId == reg.endpointId }
                .compactMap { WireDate.date(from: $0.createdAt) }
                .max()
        }
        let errorShowing = banner != nil || relayOutage != nil || !heldTabs.isEmpty
        guard InAppAsks.reviewAsk(
            lastSuccessfulSendAt: sentAt,
            firstHomeAt: InAppAsks.firstHomeAt(),
            deviceCount: endpoints.count,
            askDates: InAppAsks.reviewAskDates(),
            shareBoxHandledAt: shareBoxHandledAt,
            shareBoxShownThisSession: shareBoxShownThisSession,
            reviewAskedThisSession: reviewAskedThisSession,
            errorShowing: errorShowing,
            pinTipShowing: pinTipShowing,
            now: now
        ) else { return }
        reviewAskedThisSession = true
        InAppAsks.recordReviewAsk(now: now)
        reviewRequest += 1
    }

    func appWentToBackground() {
        Task { await stopStream() }
        BackgroundRefresh.schedule()
    }

    // MARK: joining

    struct JoinInput {
        var pairingLink: String
        var deviceName: String
    }

    func join(_ input: JoinInput) async {
        joining = true
        defer { joining = false }

        guard let parsed = Pairing.parse(input.pairingLink) else {
            banner = String(
                localized: "Enter a complete setup link.",
                comment: "Banner on the first-run screen when Join is pressed and the pasted setup link cannot be read. A setup link is the pairing link another device shows."
            )
            return
        }
        let label = input.deviceName.trimmingCharacters(in: .whitespacesAndNewlines)

        do {
            let outcome = try await Registrar.join(
                relayUrl: parsed.relayUrl,
                pairingCode: parsed.code,
                label: label.isEmpty ? Self.defaultDeviceName : label,
                deviceName: Self.relayDeviceName,
                certFingerprint: parsed.certFingerprint,
                // Read from the full link before it is reduced to the code (P-23).
                vouched: parsed.vouched,
                store: store
            )
            registration = outcome.registration
            // This pairing arms "Send from this phone" once; it waits for this setup's own
            // questions (P-32).
            SendGuide.armSetupStep()
            setupQuestionsOpen = true
            // Paired: nothing is waiting for a sign-up link any more.
            AccountSetup.finishStarted()
            accountArrival = nil
            banner = ProtocolCheck.message(outcome.protocolResult) ?? String(
                localized: "Linked",
                comment: "Banner after pairing succeeded. One word."
            )
            await Notifications.requestPermission()
            // Pairing is what turns the wake path on (P-5: no separate setting step).
            // `Registrar.join` has already registered the transport this phone can
            // honour; this covers the case where Apple had not delivered a device
            // token yet, which is normal on a first launch. The mint and the rotation
            // then follow from the delegate callback.
            RemoteNotifications.registerIfEnabled()
            refreshWakeState()
            appBecameActive()
            // After the notification question, so the two do not cover each other.
            Task {
                await offerReplacing()
                // Nothing to ask about: the step may follow now. When there is, answering
                // it lets the step follow (`replacingOffer`).
                if replacingOffer == nil { setupQuestionsDone() }
            }
        } catch let Registrar.JoinError.protocolBlocked(message) {
            banner = message
        } catch let Registrar.JoinError.api(error) {
            banner = RelayErrorText.line(error, during: .join)
        } catch {
            banner = String(
                localized: "Couldn't reach the relay. Check the URL and that your phone is on the same network.",
                comment: "Banner on the first-run screen when pairing could not reach the relay (the server that passes tabs between devices). URL is the address in the setup link."
            )
        }
    }

    func unpair() async {
        if let reg = registration, let api {
            // Best effort: remove ourselves from the group; local wipe regardless.
            try? await api.removeEndpoint(id: reg.endpointId)
        }
        await stopStream()
        // Retire the wake token BEFORE the local wipe, because the wipe is what takes
        // the token away (`forwarder/PROTOCOL.md` §3.3, ADR-0032: revocation is the
        // app's to do, with the credential it holds, and no relay may do it for us).
        // Best-effort and fire-and-forget: a forwarder that is down leaves a token that
        // rings a phone which will simply have nothing to fetch, and the next pairing
        // replaces it anyway.
        await WakePath.revoke(store: store)
        store.clear()
        keptReplaced = []
        // No group, so no device may keep a share-sheet slot. Mandatory rather
        // than tidy-up: a donation outlives the data behind it, so a device that
        // left would go on being offered by a sheet that can no longer send to it.
        ShareSuggestions.clear()
        // The queue went with the store, so every promise made about it is now
        // unkeepable and must not be left standing in Notification Center.
        await SendNotifications.clearAll()
        RelayHealthTracker.shared.reset()
        AccountSetup.clear()
        GroupService.clear()
        InAppAsks.clear()
        // No group, so nothing to remind about; the reminder stays once ever all the same.
        SendGuide.cancelReminder()
        sendGuideShowing = false
        pinTipShowing = false
        clipboardHasLink = false
        pastedLink = nil
        setupQuestionsOpen = false
        servicePlan = nil
        accountArrival = nil
        registration = nil
        endpoints = []
        vanishedDevices = []
        pendingReset = nil
        banner = nil
        refreshSendState()
        // `store.clear()` took the history and the group keyring with everything
        // else. Unlike the extension, whose equivalent path also serves a relay
        // ADDRESS change and so must not throw the list away, this is the explicit
        // destructive action, and it already discards the send queue for the same
        // reason.
        relayKeepsHistory = true
        refreshHistory()
        // Ask Apple for the device token again. It is the same token, delivered
        // straight back from the system's cache, and asking is what puts it where the
        // NEXT pairing can find it — otherwise a re-pair in this same session would
        // have nothing to mint a wake token from until the app was relaunched.
        RemoteNotifications.registerIfEnabled()
        refreshWakeState()
    }

    // MARK: replacing an old copy of this phone (P-31 item 2)

    /// Right after this phone paired: is an old offline copy of it still in the group?
    /// Silent on any failure; the offer is a convenience, not a step of the setup.
    private func offerReplacing() async {
        guard let api, let selfId = registration?.endpointId,
              let list = try? await api.listEndpoints()
        else { return }
        replacingOffer = Replacing.findReplacedSelf(
            selfId: selfId, list: list, removed: removedHere(), nowMs: Self.nowMs()
        )
    }

    /// "Replace": check again, remove the old entry the way the device list's Remove does
    /// (recorded in the watch, so the group key rotates), and only then take its name. Never
    /// answers or accepts any device (SECURITY_REVIEW.md L1).
    func replaceOldCopy(_ offered: Endpoint) async {
        replacingOffer = nil
        guard let api, let selfId = registration?.endpointId else { return }
        let outcome = await Replacing.replace(
            selfId: selfId,
            offeredId: offered.id,
            fetchList: { try await api.listEndpoints() },
            removed: { self.removedHere() },
            nowMs: { Self.nowMs() },
            remove: { await self.removeDevice(id: $0) },
            rename: { await self.renameDevice(id: selfId, to: $0) }
        )
        if outcome == .listFailed { banner = relayUnreachableBanner() }
        // `removeDevice` has already put the reason in `banner` when it failed.
    }

    // MARK: "Replaced by Dia 2?" on the device list (P-31 item 5)

    /// Old entries in the device list that a newer one with their name seems to have
    /// replaced. Nothing here answers or accepts the newer device
    /// (SECURITY_REVIEW.md L1): the line's only action is the row's ordinary Remove.
    func replacedPairs(selfId: String) -> [Replacing.ReplacedPair<Endpoint>] {
        Replacing.findReplacedOthers(
            viewerId: selfId, list: endpoints, removed: removedHere(),
            kept: keptReplaced, nowMs: Self.nowMs()
        )
    }

    /// "Keep": hide the line for this old entry on this phone. Nothing is sent.
    func keepReplaced(id: String) {
        guard !keptReplaced.contains(id) else { return }
        keptReplaced.append(id)
        store.keptReplaced = keptReplaced
    }

    /// The devices this phone removed, from its new-device watch.
    private func removedHere() -> [String] {
        NewDevices.current(store: store)?.removed ?? []
    }

    private static func nowMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000).rounded(.down))
    }

    // MARK: paired actions

    func refreshEndpoints() async {
        guard let api else { return }
        // Every device-list fetch runs the new-device rule (P-10), and only a list
        // the rule accepted (one that contains this phone) is cached or shown.
        if let fetched = try? await api.listEndpoints() {
            let observed = NewDevices.observe(fetched, store: store)
            guard let fresh = observed.accepted else { return }
            endpoints = fresh
            // A phone that joined first sees the step when its first other device arrives.
            considerSendGuide()
            // This phone renamed from another device: the list is where it learns the
            // new name, for Settings and for the sender name on every send.
            if var reg = registration,
               let listed = fresh.first(where: { $0.id == reg.endpointId })?.label,
               !listed.isEmpty, listed != reg.label {
                reg.label = listed
                store.registration = reg
                registration = reg
            }
            await Notifications.postNewDevices(observed.announcement)
            refreshNewDevices()
            // The one place the app learns the device list, so it is also the one
            // place the share sheet's suggestions can learn about a pairing, an
            // unpair or a rename without a job of their own.
            ShareSuggestions.sync(endpoints: fresh, store: store)
        }
        // Wherever the device list is refreshed, the group's own state is too: a
        // pending reset is the other thing every device must see (P-18 item 12).
        await refreshGroupReset()
    }

    /// Presence ping, and the place a push transport rotates [0032].
    func heartbeat() async {
        guard let api, registration != nil else { return }
        await WakePath.heartbeat(store: store, api: api)
        refreshWakeState()
    }

    /// Rename this phone (Settings).
    func rename(to newLabel: String) async {
        guard let reg = registration else { return }
        await renameDevice(id: reg.endpointId, to: newLabel)
    }

    /// Rename any device in the group, from its row. The relay keeps names apart inside a
    /// group and may add a suffix to what was typed, so what it stored is what shows.
    func renameDevice(id: String, to newLabel: String) async {
        guard let api, let reg = registration,
              let label = DeviceRowActions.cleanedName(newLabel) else { return }
        do {
            let stored = try await api.rename(endpointId: id, label: label)
            if id == reg.endpointId {
                var updated = reg
                updated.label = stored.label
                store.registration = updated
                registration = updated
            } else if let index = endpoints.firstIndex(where: { $0.id == id }) {
                // Show it now, even if the list fetch below fails.
                endpoints[index].label = stored.label
                store.cachedEndpoints = endpoints
            }
            await refreshEndpoints()
        } catch let error as ApiError {
            banner = RelayErrorText.line(error, during: .renameDevice)
        } catch {
            banner = relayUnreachableBanner()
        }
    }

    struct MintedPairing {
        var link: String
        var qrLink: String
        var expiresAt: String
    }

    func mintPairing() async -> MintedPairing? {
        guard let api, let reg = registration else { return nil }
        do {
            let response = try await api.createPairing()
            // The link vouches for the devices this phone has accepted (P-23), against the
            // list it last accepted, so the new device asks only about the others.
            let tags = NewDevices.vouchTags(
                NewDevices.current(store: store), store.cachedEndpoints, selfId: reg.endpointId
            )
            return MintedPairing(
                link: NewDevices.withVouch(response.browserLink ?? response.link, tags),
                qrLink: NewDevices.withVouch(response.link, tags),
                expiresAt: response.expiresAt
            )
        } catch let error as ApiError {
            banner = RelayErrorText.line(error, during: .pairingLink)
            return nil
        } catch {
            banner = relayUnreachableBanner()
            return nil
        }
    }

    // MARK: moving to another relay (P-4, the Android and extension flow)

    /// GET /v1/config, then `RelayMove` decides. The relayId comparison runs
    /// BEFORE any token leaves the phone, so a relay already proven not to be
    /// ours never sees it.
    func probeRelay(_ candidate: String) async -> RelayMove.Verdict {
        guard let reg = registration else { return .unreachable(relayUrl: candidate) }
        let config: ServerConfigResponse
        do {
            config = try await ApiClient(relayUrl: candidate, certFingerprint: reg.certFingerprint).getConfig()
        } catch let error as ApiError {
            return .error(relayUrl: candidate, detail: RelayMove.refused(RelayErrorText.line(error, during: .check)))
        } catch {
            return .unreachable(relayUrl: candidate)
        }
        let check = ProtocolCheck.check(config)
        if check.blocks {
            return .error(relayUrl: candidate, detail: ProtocolCheck.message(check) ?? "")
        }
        if let verdict = RelayMove.byRelayId(relayUrl: candidate, storedId: reg.relayId, fetchedId: config.relayId) {
            return verdict
        }
        let api = ApiClient(relayUrl: candidate, deviceToken: reg.deviceToken, certFingerprint: reg.certFingerprint)
        do {
            _ = try await api.listEndpoints()
            return RelayMove.byTokenProbe(
                relayUrl: candidate, storedId: reg.relayId, fetchedId: config.relayId, tokenRejected: false
            )
        } catch let error as ApiError where error.status == 401 {
            return RelayMove.byTokenProbe(
                relayUrl: candidate, storedId: reg.relayId, fetchedId: config.relayId, tokenRejected: true
            )
        } catch let error as ApiError {
            return .error(relayUrl: candidate, detail: RelayMove.refused(RelayErrorText.line(error, during: .check)))
        } catch {
            return .unreachable(relayUrl: candidate)
        }
    }

    /// Same relay, new address: the group is untouched. Re-runs both calls rather
    /// than trusting the earlier check, since the relay can change in between.
    /// Returns nil on success, or the line to show.
    func switchRelayAddress(to relayUrl: String) async -> String? {
        guard var reg = registration else { return nil }
        do {
            let config = try await ApiClient(relayUrl: relayUrl, certFingerprint: reg.certFingerprint).getConfig()
            _ = try await ApiClient(
                relayUrl: relayUrl, deviceToken: reg.deviceToken, certFingerprint: reg.certFingerprint
            ).listEndpoints()
            await stopStream()
            reg.relayUrl = relayUrl
            reg.relayId = config.relayId ?? reg.relayId
            store.registration = reg
            registration = reg
            // The stored verdict is about the OLD address; keeping it would let a
            // healthy new relay show as a standing outage.
            RelayHealthTracker.shared.reset()
            banner = RelayMove.done(relayUrl)
            appBecameActive()
            return nil
        } catch let error as ApiError {
            return RelayMove.commitFailed(RelayErrorText.line(error, during: .check))
        } catch {
            return RelayMove.commitFailed(RelayMove.unreachable(relayUrl))
        }
    }

    /// A different relay: leave this group, then pair on the new one with a link
    /// it created. The checked address can't stand in for that link's one-time
    /// code and pin.
    func startFresh() async {
        await unpair()
        banner = RelayMove.afterStartFresh
    }

    /// Why a relay round-trip failed, for the paired screen's own actions
    /// (rename, mint a code). Both used to say "No connection", which is the
    /// misdiagnosis ADR-0008's amendment exists to remove: for a self-hoster the
    /// phone's network is usually fine and the relay is the thing that is down,
    /// so the address is what they can act on.
    private func relayUnreachableBanner() -> String {
        guard let reg = registration else { return Feedback.sendFailed }
        return Feedback.failureLine(
            SendFailure.classifyTransport(
                URLError(.cannotConnectToHost), relayUrl: reg.relayUrl
            )
        )
    }

    // MARK: receive path

    func drain() async {
        let deliverer = deliverer ?? Deliverer(store: store) { payload, messageId in
            await Notifications.postLink(payload: payload, messageId: messageId)
        }
        self.deliverer = deliverer
        if let api {
            // Say so either way when tabs that were stuck resolve: the person was
            // told "waiting to send" and then walked away. The queue is re-read
            // AFTER the flush so the notices left standing are exactly the tabs
            // still waiting.
            let report = await Sender.flushOutbound(store: store, api: api)
            await SendNotifications.announceFlush(report, held: SendNotifications.waitingIds(store.outboundQueue))
        }
        let summary = await deliverer.drain()
        // A tab that just arrived shows now, not after the history pass's network calls.
        refreshHistory()
        // The drain fetched the device list, so it ran the new-device rule too.
        await Notifications.postNewDevices(summary.newDevices)
        refreshNewDevices()
        // The group-key and history pass rides the same wake, after the drain so
        // it can use the endpoint list the drain just fetched and the new-device
        // rule accepted, rather than asking the relay for the same answer twice.
        // Never the cache: no list this drain could vouch for means no pass.
        // Best-effort throughout: an older relay has none of these routes, and
        // sending and receiving are untouched either way.
        if let api, let accepted = summary.endpoints {
            let report = await GroupHistorySync.run(
                store: store, api: api, endpoints: accepted
            )
            if !report.offline { relayKeepsHistory = report.relayKeepsHistory }
            await GroupHistorySync.announce(report, store: store)
        }
        refreshSendState()
        // A drain is exactly when a received tab appears, so republish the list.
        refreshHistory()
    }

    private func startStream() {
        guard stream == nil, let reg = registration else { return }
        let client = StreamClient(
            relayUrl: reg.relayUrl,
            deviceToken: reg.deviceToken,
            certFingerprint: reg.certFingerprint
        ) { [weak self] event in
            await self?.handleStreamEvent(event)
        }
        stream = client
        Task { await client.start() }
    }

    private func stopStream() async {
        let client = stream
        stream = nil
        await client?.stop()
    }

    private func handleStreamEvent(_ event: StreamClient.Event) async {
        switch event {
        case .messageWaiting:
            await drain()
        case .endpointsChanged:
            await refreshEndpoints()
        case .groupUpdated:
            await refreshGroupReset()
        case .connected:
            // A socket that has just come up is the earliest and most certain
            // evidence there is that the relay is answering again. Ignoring it
            // left tabs held here waiting on a foreground drain or an
            // opportunistic background refresh — so a relay that came back could
            // stay "waiting to send" in Notification Center long after it had.
            await drain()
            // A `group_updated` sent while the socket was down is lost, so the state
            // it would have announced is read once the socket is back.
            await refreshGroupReset()
        case .disconnected:
            break
        }
    }

    // MARK: naming

    /// The name iOS gives this phone, or nil when it has none.
    private static var systemDeviceName: String? {
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? nil : name
    }

    /// The name this phone has in the group unless the person types another: what fills the
    /// name box. The person sees it and keeps it, so the fallback is a catalog message like any
    /// sentence (docs/L10N.md rule 12); the name iOS gives the phone is already in the
    /// person's own language.
    static var defaultDeviceName: String {
        systemDeviceName ?? phoneFallbackName
    }

    /// "iPhone" for a phone that has no name. Also the example in the empty name box.
    static var phoneFallbackName: String {
        String(
            localized: "iPhone",
            comment: "Name of this phone in the group when iOS gives it no name of its own. It fills the name box on the first-run screen, is shown as the example in the empty box, and the person keeps it as the device's name. Product name: normally stays \"iPhone\"; translate only if the language has another usual way to name a phone."
        )
    }

    /// The `deviceName` the relay is told. Other devices read it to tell a phone from a tablet,
    /// so it never depends on the app's language.
    private static var relayDeviceName: String {
        systemDeviceName ?? "iPhone" // l10n-ignore: protocol value, not shown
    }

    static var buildInfo: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?" // l10n-ignore: Info.plist key
        return "Tabsend \(version)" // l10n-ignore: product name and version number
    }
}

/// The first setup link handed back after the sign-up this phone began (docs/PLANS.md P-19).
struct AccountArrival: Equatable {
    /// The complete setup link, ready to pair with. Never shown.
    var link: String
    /// This sign-up made the account, so "your trial has started" is true. False for a person
    /// who already had an account (a new phone).
    var accountCreated: Bool
    /// When the trial ends, from the account site, for the notice.
    var trialEndsAt: Date?
    /// The account's email with most of its letters hidden (`m•••@example.org`), shown under the
    /// title so a person sees whose account this phone is about to join. Nil when the site did
    /// not send one.
    var maskedEmail: String? = nil
}
