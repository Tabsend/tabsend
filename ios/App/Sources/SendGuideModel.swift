import Foundation
import UIKit
import TabsendKit

/// How to send from this phone (docs/PLANS.md P-32), the app's half: when the "Send from this
/// phone" step opens, the reminder line or the copied-link row under "Your devices", the tip to
/// put Tabsend first, and the one reminder. Every rule is `SendGuide` in TabsendKit; this only
/// gathers the facts it needs and acts on the answer.
extension AppModel {
    /// The devices this phone can send to, in the share sheet's order (no console, not itself).
    var sendTargets: [Endpoint] {
        guard let reg = registration else { return [] }
        return Chooser.build(endpoints: endpoints, selfEndpointId: reg.endpointId, prefs: store.sourcePrefs)
            .map(\.endpoint)
    }

    /// What sits under "Your devices".
    var devicesFooter: SendGuide.DevicesFooter {
        guard let reg = registration else { return .none }
        return SendGuide.devicesFooter(
            hasOtherDevice: endpoints.contains { $0.id != reg.endpointId },
            hasSendTarget: !sendTargets.isEmpty,
            clipboardHasLink: clipboardHasLink
        )
    }

    // MARK: the step

    /// Open the step from "Show me how", Settings or the reminder.
    func openSendGuide() {
        guard registration != nil else { return }
        sendGuideShowing = true
    }

    /// The setup's own questions are answered: the step may follow.
    func setupQuestionsDone() {
        guard setupQuestionsOpen else { return }
        setupQuestionsOpen = false
        considerSendGuide()
    }

    /// Opens the step by itself when it is due (once, with a device to send to), then
    /// schedules the reminder that counts from it.
    func considerSendGuide() {
        guard registration != nil, !sendGuideShowing else { return }
        if SendGuide.setupStepDue(
            armed: SendGuide.setupStepArmed(),
            hasSendTarget: !sendTargets.isEmpty,
            hasSent: store.firstSentAt != nil,
            otherSetupOpen: setupQuestionsOpen || homeSheetOpen
        ) {
            SendGuide.noteSetupStepShown()
            sendGuideShowing = true
        }
        Task { await considerReminder() }
    }

    // MARK: on every return to the front

    /// Re-read everything the guide depends on: the sent flag (the share extension may have
    /// set it), the tip, the clipboard, the step and the reminder.
    func syncSendGuide() {
        guard registration != nil else { return }
        if store.firstSentAt != nil { SendGuide.cancelReminder() }
        refreshPinTip()
        refreshClipboard()
        considerSendGuide()
    }

    /// A send was made from inside the app (Send again, the copied link). The flag is set by
    /// `Sender.send` itself; this takes the reminder down at once.
    func sentFromApp() {
        SendGuide.cancelReminder()
        refreshPinTip()
    }

    // MARK: the tip

    func refreshPinTip() {
        pinTipShowing = SendGuide.pinTip(
            firstSentAt: store.firstSentAt, openedAt: openedAt, done: SendGuide.pinTipDone()
        )
    }

    /// "Got it" or the close button: gone for good.
    func pinTipHandled() {
        SendGuide.markPinTipDone()
        pinTipShowing = false
    }

    // MARK: the reminder

    /// Schedule the one reminder when its rule says so. Nothing goes to the relay.
    func considerReminder() async {
        let allowed = await Notifications.enabled()
        guard let fire = SendGuide.reminderFireDate(
            stepShownAt: SendGuide.setupStepShownAt(),
            hasSent: store.firstSentAt != nil,
            scheduledBefore: SendGuide.reminderScheduledAt() != nil,
            notificationsAllowed: allowed,
            now: Date()
        ) else { return }
        // Noted first, so two calls landing together cannot schedule it twice.
        SendGuide.noteReminderScheduled()
        await Notifications.scheduleSendReminder(at: fire)
        // A send that landed while this was scheduling must still win.
        if store.firstSentAt != nil { SendGuide.cancelReminder() }
    }

    // MARK: the copied link

    /// Is a web link on the clipboard? Pattern detection only: it reads nothing and shows no
    /// "pasted from" notice. The link itself is read when Paste is tapped.
    func refreshClipboard() {
        let board = UIPasteboard.general
        let change = board.changeCount
        guard registration != nil, !sendTargets.isEmpty, change != ignoredClipboardChange,
              board.hasURLs || board.hasStrings
        else {
            clipboardHasLink = false
            return
        }
        Task {
            let found = (try? await board.detectedPatterns(for: [\.probableWebURL]))?
                .contains(\.probableWebURL) ?? false
            // The clipboard may have changed while this was looking.
            guard UIPasteboard.general.changeCount == change else { return }
            clipboardHasLink = found
        }
    }

    /// The app put its own setup link on the clipboard: not a link to send.
    func ignoreOwnCopy() {
        ignoredClipboardChange = UIPasteboard.general.changeCount
        clipboardHasLink = false
    }

    /// Paste was tapped and read `text`. Opens the device picker, or says it is not a link.
    func pasted(_ text: String) {
        guard let link = SendGuide.copiedLink(text) else {
            banner = String(
                localized: "What you copied isn't a link.",
                comment: "Banner on the home screen after Paste, when what is on the clipboard is not a web link."
            )
            return
        }
        pastedLink = link
    }

    /// Send the pasted link to the device picked. The clipboard is not read again, and the
    /// link is not kept afterwards. Only a link Paste produced gets here: the picker opens on
    /// `pastedLink` alone.
    func sendPasted(_ link: String, to picked: Endpoint) async {
        pastedLink = nil
        let change = UIPasteboard.general.changeCount
        guard let api,
              let target = sendTargets.first(where: { $0.id == picked.id })
        else {
            banner = Feedback.sendFailed
            return
        }
        let payload = SendPayload(url: link, title: nil, sentAt: WireDate.string(from: Date()))
        let result = await Sender.send(payload: payload, to: target, store: store, api: api)
        // This clipboard has been sent: the row goes until something new is copied.
        ignoredClipboardChange = change
        clipboardHasLink = false
        sentFromApp()
        refreshSendState()
        refreshHistory()
        banner = result.banner.headline
        if result.ok && !result.queued { considerReviewAsk(sendJustSucceeded: true) }
    }
}
