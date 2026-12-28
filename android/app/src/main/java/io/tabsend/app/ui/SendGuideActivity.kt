package io.tabsend.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import io.tabsend.app.R
import io.tabsend.app.databinding.ActivitySendGuideBinding
import io.tabsend.app.logic.SendGuide
import java.text.NumberFormat

/**
 * "Send from this phone" (PLANS.md P-32 item 2, the owner's layout A): how to send a link from
 * any app's Share button, with a tab for Chrome, Samsung Internet and other apps. Opened once
 * after pairing (by [MainActivity], when the group has a device to send to), and again from
 * "Show me how" under "Your devices", from Settings, and from the one reminder. It stores
 * nothing; whoever opens it decides when.
 */
class SendGuideActivity : AppCompatActivity() {

    private lateinit var binding: ActivitySendGuideBinding

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        SystemBars.noNavigationStripe(window)
        super.onCreate(savedInstanceState)
        binding = ActivitySendGuideBinding.inflate(layoutInflater)
        setContentView(binding.root)
        SystemBars.pad(binding.guideRoot)

        val digits = NumberFormat.getIntegerInstance()
        binding.guideStep1Number.text = digits.format(1)
        binding.guideStep2Number.text = digits.format(2)
        binding.guideStep3Number.text = digits.format(3)

        val saved = savedInstanceState?.getString(KEY_TAB)?.let { name ->
            SendGuide.Tab.entries.firstOrNull { it.name == name }
        }
        val first = saved ?: SendGuide.firstTab(defaultBrowserPackage())
        binding.guideTabs.addOnButtonCheckedListener { _, id, checked ->
            if (checked) show(tabOf(id))
        }
        binding.guideTabs.check(buttonOf(first))
        show(first)

        binding.guideTry.setOnClickListener { tryItNow() }
        binding.guideNotNow.setOnClickListener { finish() }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(KEY_TAB, tabOf(binding.guideTabs.checkedButtonId).name)
    }

    /** Step 1 for [tab], and the check mark on its button only. */
    private fun show(tab: SendGuide.Tab) {
        binding.guideStep1.setText(
            when (tab) {
                SendGuide.Tab.Chrome -> R.string.guide_step1_chrome
                SendGuide.Tab.Samsung -> R.string.guide_step1_samsung
                SendGuide.Tab.Other -> R.string.guide_step1_other
            },
        )
        for (button in listOf(binding.guideTabChrome, binding.guideTabSamsung, binding.guideTabOther)) {
            button.icon = if (button.id == buttonOf(tab)) getDrawable(R.drawable.ic_check) else null
        }
    }

    private fun tabOf(buttonId: Int): SendGuide.Tab = when (buttonId) {
        R.id.guideTabSamsung -> SendGuide.Tab.Samsung
        R.id.guideTabOther -> SendGuide.Tab.Other
        else -> SendGuide.Tab.Chrome
    }

    private fun buttonOf(tab: SendGuide.Tab): Int = when (tab) {
        SendGuide.Tab.Chrome -> R.id.guideTabChrome
        SendGuide.Tab.Samsung -> R.id.guideTabSamsung
        SendGuide.Tab.Other -> R.id.guideTabOther
    }

    /**
     * The app that opens web links when none is chosen, or null. Seeing it needs the browser
     * `<queries>` entry in the manifest (Android 11 and later); with no default, Android answers
     * with its own chooser, which is no browser.
     */
    private fun defaultBrowserPackage(): String? {
        val view = Intent(Intent.ACTION_VIEW, Uri.parse(SendGuide.BROWSER_PROBE_URL)).addCategory(Intent.CATEGORY_BROWSABLE)
        val info = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.resolveActivity(view, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()))
            } else {
                @Suppress("DEPRECATION")
                packageManager.resolveActivity(view, PackageManager.MATCH_DEFAULT_ONLY)
            }
        } catch (_: RuntimeException) {
            null
        }
        return info?.activityInfo?.packageName
    }

    /**
     * The practice page (P-32 item 3) in the phone's own browser, in the app's language; the
     * step is then done.
     */
    private fun tryItNow() {
        val view = Intent(Intent.ACTION_VIEW, Uri.parse(getString(R.string.guide_try_url))).addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            startActivity(view)
            finish()
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.guide_try_failed, Toast.LENGTH_LONG).show()
        }
    }

    companion object {
        private const val KEY_TAB = "tab"

        fun intent(context: Context): Intent = Intent(context, SendGuideActivity::class.java)
    }
}
