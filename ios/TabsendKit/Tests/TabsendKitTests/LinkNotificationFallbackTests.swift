import UserNotifications
import XCTest
@testable import TabsendKit

/// What the notification extension hands iOS when it found no link (docs/PLANS.md P-29,
/// "Open, found 2026-11-13"). A push that carries only the key `NEW_LINK` reaches the
/// extension with no body, and handed back as it is, it shows as iOS's generic
/// "Notification". These tests keep the words "New link" in it.
final class LinkNotificationFallbackTests: XCTestCase {

    func testEmptyPushGetsTheNewLinkWords() {
        let pushed = UNMutableNotificationContent()
        pushed.sound = .default

        let answer = LinkNotification.fallbackContent(for: pushed)

        XCTAssertEqual(answer.body, "New link")
        XCTAssertEqual(answer.title, "")
        XCTAssertNotNil(answer.sound, "the push's sound is kept")
    }

    func testAnUnresolvedKeyIsReplacedToo() {
        let pushed = UNMutableNotificationContent()
        pushed.body = "NEW_LINK"

        XCTAssertEqual(LinkNotification.fallbackContent(for: pushed).body, "New link")
    }

    func testWordsThatAreAlreadyThereStay() {
        let pushed = UNMutableNotificationContent()
        pushed.title = "Tabsend"
        pushed.body = "Neuer Link"

        let answer = LinkNotification.fallbackContent(for: pushed)

        XCTAssertEqual(answer.title, "Tabsend")
        XCTAssertEqual(answer.body, "Neuer Link")
    }

    func testTheOriginalIsNotChanged() {
        let pushed = UNMutableNotificationContent()
        _ = LinkNotification.fallbackContent(for: pushed)

        XCTAssertEqual(pushed.body, "")
    }

    func testTheWordsAreInTheCatalog() {
        XCTAssertEqual(LinkNotification.newLinkText, "New link")
    }

    // MARK: - Hidden previews
    //
    // On a phone set to Show Previews "When Unlocked" or "Never", iOS shows "Tabsend /
    // Notification" on the lock screen unless the notification's category carries its own
    // words (docs/PLANS.md P-29). These tests keep the category on every link notification.

    func testTheCategoryCarriesTheNewLinkWordsForHiddenPreviews() {
        let category = LinkNotification.category()

        XCTAssertEqual(category.identifier, LinkNotification.categoryIdentifier)
        XCTAssertEqual(category.hiddenPreviewsBodyPlaceholder, "New link")
        XCTAssertTrue(category.actions.isEmpty, "no buttons: a tap still opens the link")
    }

    func testAFilledInLinkNamesTheCategory() throws {
        let payload = SendPayload(
            url: "https://example.com/page", title: "A page", sentAt: "2026-11-13T12:00:00Z"
        )
        let content = try XCTUnwrap(LinkNotification.content(payload: payload, messageId: "m1"))

        XCTAssertEqual(content.categoryIdentifier, LinkNotification.categoryIdentifier)
        XCTAssertEqual(content.title, "A page", "the title is for an unlocked phone, as before")
    }

    func testTheFallbackNamesTheCategoryToo() {
        let answer = LinkNotification.fallbackContent(for: UNMutableNotificationContent())

        XCTAssertEqual(answer.categoryIdentifier, LinkNotification.categoryIdentifier)
    }

    func testRegisteringKeepsOtherCategoriesAndReplacesOurOwn() {
        let other = UNNotificationCategory(identifier: "other", actions: [], intentIdentifiers: [])
        let stale = UNNotificationCategory(
            identifier: LinkNotification.categoryIdentifier,
            actions: [],
            intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: "old words",
            options: []
        )

        let merged = LinkNotification.categories(merging: [other, stale])

        XCTAssertEqual(merged.count, 2)
        XCTAssertTrue(merged.contains { $0.identifier == "other" })
        XCTAssertEqual(
            merged.first { $0.identifier == LinkNotification.categoryIdentifier }?
                .hiddenPreviewsBodyPlaceholder,
            "New link"
        )
    }
}
