package io.tabsend.app.ui

import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.drawable.Drawable
import android.text.style.ImageSpan

/**
 * A small icon inside a line of text, centred on the letters around it. [ImageSpan]'s own
 * alignments set the icon on the line's bottom or on the baseline, so it sits low beside the
 * text; centring needs Android 10 (`ALIGN_CENTER`), and this app runs from Android 8. The line
 * keeps the text's own height, so the icon (set its bounds no taller than the text) never
 * spreads the lines apart.
 */
class InlineIconSpan(icon: Drawable) : ImageSpan(icon) {

    override fun getSize(paint: Paint, text: CharSequence?, start: Int, end: Int, fm: Paint.FontMetricsInt?): Int {
        if (fm != null) {
            val own = paint.fontMetricsInt
            fm.ascent = own.ascent
            fm.descent = own.descent
            fm.top = own.top
            fm.bottom = own.bottom
        }
        return drawable.bounds.right
    }

    override fun draw(
        canvas: Canvas,
        text: CharSequence?,
        start: Int,
        end: Int,
        x: Float,
        top: Int,
        y: Int,
        bottom: Int,
        paint: Paint,
    ) {
        val icon = drawable
        val own = paint.fontMetricsInt
        // The middle of the letters: halfway between the font's ascent and descent around the baseline.
        val middle = y + (own.ascent + own.descent) / 2f
        canvas.save()
        canvas.translate(x, middle - icon.bounds.height() / 2f)
        icon.draw(canvas)
        canvas.restore()
    }
}
