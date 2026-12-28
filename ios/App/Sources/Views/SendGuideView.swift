import SwiftUI
import TabsendKit

/// "Send from this phone" (docs/PLANS.md P-32 item 2, layout A): a step of its own right after
/// pairing, and the same screen from "Show me how", Settings and the reminder. Three steps with
/// a small picture of the share sheet; Safari, Chrome and Other apps change step 1 only, since
/// the share sheet is the system's in every app. When it opens by itself is `SendGuide`.
struct SendGuideView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    enum Source: Hashable {
        case safari, chrome, other
    }

    @State private var source = Source.safari

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Send from this phone")
                        .font(.archivo(.extrabold, size: 31, relativeTo: .largeTitle))
                        .foregroundColor(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    Text("Any app with a Share button can send a link to your devices.")
                        .font(.body)
                        .foregroundColor(Palette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Picker("Where you're sending from", selection: $source) {
                    Text(verbatim: "Safari").tag(Source.safari) // l10n-ignore: product name
                    Text(verbatim: "Chrome").tag(Source.chrome) // l10n-ignore: product name
                    Text("Other apps").tag(Source.other)
                }
                .pickerStyle(.segmented)

                ShareSheetPicture(devices: Array(model.sendTargets.prefix(2)))

                VStack(spacing: 0) {
                    step(1, firstStep)
                    Divider().overlay(Palette.separator)
                    step(2, Text("Choose Tabsend in the row of apps. Not there? Swipe the row to the end and tap More."))
                    Divider().overlay(Palette.separator)
                    step(3, Text("Pick the device to send to."))
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Palette.panel))
            }
            .padding(.horizontal, 20)
            .padding(.top, 24)
            .padding(.bottom, 12)
        }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 6) {
                Button {
                    openURL(Self.tryURL)
                    dismiss()
                } label: {
                    Text("Try it now")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .tint(Palette.accentFill)
                Button {
                    dismiss()
                } label: {
                    Text("Not now")
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .tint(Palette.accent)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 8)
            .background(Palette.ground.ignoresSafeArea())
        }
        .background(Palette.ground.ignoresSafeArea())
    }

    /// The test page in the language the app shows (German: `/de/try`), as on Android.
    private static var tryURL: URL {
        URL(string: String(
            localized: "https://tabsend.org/try?from=app",
            comment: "Web address \"Try it now\" opens on the \"Send from this phone\" screen: a page to practise a send on. A translation points at that language's page (German: https://tabsend.org/de/try?from=app). Keep ?from=app (it is counted)."
        )) ?? SendGuide.tryURL
    }

    /// Step 1, the only one that depends on where the person is sending from.
    private var firstStep: Text {
        switch source {
        case .safari:
            return Text("In Safari, tap the Share button. If you don't see it, tap ··· first.")
        case .chrome:
            return Text("In Chrome, tap Share next to the address at the top. If you don't see it, tap ··· and then Share.")
        case .other:
            return Text("Find Share in the app. It's often a square with an arrow pointing up, or in a ··· menu.")
        }
    }

    private func step(_ number: Int, _ text: Text) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(verbatim: "\(number)")
                .font(.subheadline.weight(.semibold))
                .foregroundColor(.white)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Palette.petrol))
                .accessibilityHidden(true)
            text
                .font(.body)
                .foregroundColor(.primary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .combine)
    }
}

/// A share sheet, simplified: the page being shared, the row of people where this phone's own
/// devices can appear (share suggestions, `ShareSuggestions`), and the row of apps with
/// Tabsend picked out. Drawn, not a picture file, so it follows dark mode and the text size.
private struct ShareSheetPicture: View {
    /// Up to two of this group's devices, for the row of people. Empty: grey stand-ins.
    let devices: [Endpoint]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Palette.slot)
                    .frame(width: 36, height: 36)
                VStack(alignment: .leading, spacing: 4) {
                    Capsule().fill(Palette.separator).frame(width: 140, height: 8)
                    Text(verbatim: "example.com/recipe") // l10n-ignore: a made-up web address in a picture
                        .font(.custom(ThemeFonts.courierPostScriptName, size: 12, relativeTo: .caption))
                        .foregroundColor(Palette.muted)
                }
                Spacer(minLength: 0)
            }
            Divider().overlay(Palette.separator)
            HStack(alignment: .top, spacing: 14) {
                ForEach(devices.prefix(2)) { device in
                    VStack(spacing: 5) {
                        ZStack(alignment: .bottomTrailing) {
                            Circle()
                                .fill(Palette.petrol)
                                .frame(width: 52, height: 52)
                                .overlay(
                                    Image(systemName: device.themeSymbol)
                                        .font(.system(size: 22))
                                        .foregroundColor(.white)
                                )
                            TabsendMark()
                                .frame(width: 20, height: 20)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .stroke(Palette.panel, lineWidth: 2)
                                )
                                .offset(x: 3, y: 3)
                        }
                        Text(verbatim: device.label)
                            .font(.caption2)
                            .foregroundColor(.primary)
                            .lineLimit(2)
                            .multilineTextAlignment(.center)
                    }
                    .frame(width: 66)
                }
                ForEach(0..<max(4 - devices.count, 2), id: \.self) { _ in
                    VStack(spacing: 7) {
                        Circle().fill(Palette.slot).frame(width: 52, height: 52)
                        Capsule().fill(Palette.slot).frame(width: 34, height: 6)
                    }
                }
            }
            Text("Your devices can show up here too, for one tap.")
                .font(.caption)
                .foregroundColor(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, -4)
            Divider().overlay(Palette.separator)
            HStack(alignment: .top, spacing: 14) {
                ForEach(0..<2, id: \.self) { _ in
                    VStack(spacing: 7) {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(Palette.slot).frame(width: 52, height: 52)
                        Capsule().fill(Palette.slot).frame(width: 34, height: 6)
                    }
                }
                VStack(spacing: 5) {
                    TabsendMark()
                        .frame(width: 52, height: 52)
                        .padding(3)
                        .overlay(
                            RoundedRectangle(cornerRadius: 15, style: .continuous)
                                .stroke(Palette.accentFill, lineWidth: 2)
                        )
                        .padding(-3)
                    Text(verbatim: "Tabsend") // l10n-ignore: product name
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(Palette.accent)
                        .padding(.top, 4)
                }
                VStack(spacing: 7) {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(Palette.separator, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                        .frame(width: 52, height: 52)
                        .overlay(
                            Image(systemName: "ellipsis")
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundColor(Palette.muted)
                        )
                    Text("More")
                        .font(.caption2)
                        .foregroundColor(Palette.muted)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 14)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Palette.panel))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("A share sheet, simplified, with Tabsend in the row of apps."))
    }
}

/// Tabsend's app icon, drawn: a window with its corner open and an arrow leaving it, white on
/// the blue of the icon (`ios/tools/make-app-icon.sh` makes the real one).
struct TabsendMark: View {
    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height)
            let unit = side / 1024
            ZStack {
                RoundedRectangle(cornerRadius: side * 0.225, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: [Color(red: 0.30, green: 0.55, blue: 1.0), Color(red: 0.16, green: 0.39, blue: 0.91)],
                            startPoint: .top, endPoint: .bottom
                        )
                    )
                Path { path in
                    // The window, open at its top right corner.
                    path.move(to: CGPoint(x: 482 * unit, y: 326 * unit))
                    path.addLine(to: CGPoint(x: 296 * unit, y: 326 * unit))
                    path.addArc(
                        tangent1End: CGPoint(x: 234 * unit, y: 326 * unit),
                        tangent2End: CGPoint(x: 234 * unit, y: 388 * unit), radius: 62 * unit
                    )
                    path.addLine(to: CGPoint(x: 234 * unit, y: 728 * unit))
                    path.addArc(
                        tangent1End: CGPoint(x: 234 * unit, y: 790 * unit),
                        tangent2End: CGPoint(x: 296 * unit, y: 790 * unit), radius: 62 * unit
                    )
                    path.addLine(to: CGPoint(x: 636 * unit, y: 790 * unit))
                    path.addArc(
                        tangent1End: CGPoint(x: 698 * unit, y: 790 * unit),
                        tangent2End: CGPoint(x: 698 * unit, y: 728 * unit), radius: 62 * unit
                    )
                    path.addLine(to: CGPoint(x: 698 * unit, y: 542 * unit))
                    // The arrow.
                    path.move(to: CGPoint(x: 450 * unit, y: 573 * unit))
                    path.addLine(to: CGPoint(x: 790 * unit, y: 233 * unit))
                    path.move(to: CGPoint(x: 604 * unit, y: 233 * unit))
                    path.addLine(to: CGPoint(x: 790 * unit, y: 233 * unit))
                    path.addLine(to: CGPoint(x: 790 * unit, y: 419 * unit))
                }
                .stroke(Color.white, style: StrokeStyle(lineWidth: 74 * unit, lineCap: .round, lineJoin: .round))
                Circle().fill(Color.white)
                    .frame(width: 48 * unit, height: 48 * unit)
                    .position(x: 309 * unit, y: 424 * unit)
                Circle().fill(Color.white)
                    .frame(width: 48 * unit, height: 48 * unit)
                    .position(x: 397 * unit, y: 424 * unit)
            }
            .frame(width: side, height: side)
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }
}
