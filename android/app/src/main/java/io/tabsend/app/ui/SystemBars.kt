package io.tabsend.app.ui

import android.graphics.Rect
import android.os.Build
import android.view.View
import android.view.Window
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnNextLayout

/**
 * Keeps a screen's content out from under the status bar, the navigation bar and a
 * camera cutout, and, when it opens, the keyboard.
 *
 * The main screen and the share sheet draw edge to edge on every Android version
 * (`enableEdgeToEdge`, P-34; Android 15 and later do it for every window anyway): the bars
 * sit on top of the content, and no bar colour is set. This pads [view] by the bars' size, on top of the padding it already
 * has, so the view's background fills the area behind the bars and nothing hides under
 * them.
 * [bottom] false leaves the foot to a view that pads itself, such as a bottom nav bar.
 */
object SystemBars {
    fun pad(view: View, bottom: Boolean = true) {
        val start = view.paddingLeft
        val top = view.paddingTop
        val end = view.paddingRight
        val bottomPadding = view.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            // The keyboard counts too: edge to edge, Android no longer shrinks the window
            // for it, so without this it sits on top of the lower fields.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val under = if (bottom) maxOf(bars.bottom, keyboard) else 0
            v.setPadding(start + bars.left, top + bars.top, end + bars.right, bottomPadding + under)
            if (keyboard > 0) {
                // Bring the field being typed in above the keyboard, once the new padding is
                // laid out. A scroll view measures "on screen" by its full height and ignores
                // its own bottom padding, which is where the keyboard sits, so the field asks
                // for that much room below itself as well (P-34: before this, "Name this
                // device" stayed behind the keyboard).
                val below = v.paddingBottom
                v.doOnNextLayout {
                    it.findFocus()?.let { f -> f.requestRectangleOnScreen(Rect(0, 0, f.width, f.height + below)) }
                }
                v.requestLayout()
            }
            insets
        }
        ViewCompat.requestApplyInsets(view)
    }

    /**
     * No see-through stripe behind the three-button navigation bar: the screen's own ground
     * runs behind the buttons, as on the main screen before P-34. Android 10 and later; on 8
     * and 9 the stripe `enableEdgeToEdge` puts there stays, so the buttons stay readable.
     * Call after `enableEdgeToEdge`.
     */
    fun noNavigationStripe(window: Window) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) window.isNavigationBarContrastEnforced = false
    }

    /**
     * Pads the foot of [view] by the navigation bar alone, so its ground runs behind that bar:
     * the bottom tabs on a phone, or the whole paired screen when a wide window shows the tabs
     * as a side rail. Material's tab bar does this by itself, but counts the keyboard as part of
     * the bar, so while a dialog with a field was open the tabs rose above the keyboard (P-34;
     * seen on Android 13 and 16 once the screen was told about the keyboard). This replaces
     * Material's own handling: the tabs stay put behind the keyboard, as they always did. The
     * sides are left alone: the paired screen around it already keeps clear of a side bar.
     */
    fun padBottomBar(view: View) {
        val bottomPadding = view.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
            val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
            v.setPadding(v.paddingLeft, v.paddingTop, v.paddingRight, bottomPadding + nav.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(view)
    }
}
