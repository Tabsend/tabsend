package io.tabsend.app.ui

import android.content.Context
import android.util.AttributeSet
import android.widget.LinearLayout
import kotlin.math.roundToInt

/**
 * A vertical column that stops at [MAX_DP] wide and sits in the middle of a wider window, with
 * the screen's ground on both sides (P-34, wide screens: tablets, a phone turned sideways,
 * split screen, desktop windows). On a phone held upright it is narrower than that and changes
 * nothing.
 *
 * It widens its own side padding rather than its width, so the scroll view around it stays
 * full width and scrolls from anywhere on the screen. Each screen's own side padding (16 or
 * 20dp) is kept inside the column.
 */
class CenteredColumn @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : LinearLayout(context, attrs) {

    private val baseStart = paddingStart
    private val baseEnd = paddingEnd

    init {
        orientation = VERTICAL
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val side = sideSpace(MeasureSpec.getSize(widthMeasureSpec), resources.displayMetrics.density)
        if (paddingStart != baseStart + side || paddingEnd != baseEnd + side) {
            setPaddingRelative(baseStart + side, paddingTop, baseEnd + side, paddingBottom)
        }
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    companion object {
        /** The widest the column grows; the same as "Send from this phone" (P-32). */
        const val MAX_DP = 560

        /** The space left on each side when a column sits in [width] pixels. */
        fun sideSpace(width: Int, density: Float): Int =
            ((width - (MAX_DP * density).roundToInt()) / 2).coerceAtLeast(0)
    }
}
