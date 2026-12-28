package io.tabsend.app.work

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import io.tabsend.app.R
import io.tabsend.app.logic.SendGuide
import io.tabsend.app.store.Store
import io.tabsend.app.ui.MainActivity
import java.util.concurrent.TimeUnit

/**
 * The one reminder (PLANS.md P-32 item 6): three days after this phone paired, and only if it
 * has never sent, "Send links from this phone". A one-time job that decides when it runs, on the
 * phone; nothing goes to the relay. A tap opens "Send from this phone".
 */
object SendReminder {
    private const val WORK = "tabsend.sendReminder"
    const val CHANNEL_TIPS = "tips"
    private const val NOTIFICATION_ID = 3206

    /** At pairing. A phone that was reminded, or has sent, is never scheduled again. */
    fun schedule(context: Context) {
        val store = Store.get(context)
        if (store.sendReminderDone || store.firstSentAt != null) return
        val work = OneTimeWorkRequestBuilder<SendReminderWorker>()
            .setInitialDelay(SendGuide.REMINDER_AFTER_MS, TimeUnit.MILLISECONDS)
            .build()
        // KEEP: a second pairing within the three days does not push the reminder further out.
        WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.KEEP, work)
    }

    /**
     * The job's turn. A phone that is not paired any more waits for its next pairing; otherwise
     * this is the reminder's one turn, posted or not (notifications off, or a send already made).
     */
    fun run(context: Context) {
        val store = Store.get(context)
        if (!store.isRegistered) return
        ensureChannel(context)
        val post = SendGuide.shouldRemind(
            paired = true,
            firstSentAt = store.firstSentAt,
            reminded = store.sendReminderDone,
            notificationsAllowed = allowed(context),
        )
        store.sendReminderDone = true
        if (post) notify(context)
    }

    /** Notifications on for the app and for this channel (the person may have turned "Tips" off). */
    private fun allowed(context: Context): Boolean {
        val compat = NotificationManagerCompat.from(context)
        if (!compat.areNotificationsEnabled()) return false
        val channel = context.getSystemService(NotificationManager::class.java)?.getNotificationChannel(CHANNEL_TIPS)
        return channel == null || channel.importance != NotificationManager.IMPORTANCE_NONE
    }

    private fun ensureChannel(context: Context) {
        val mgr = context.getSystemService(NotificationManager::class.java) ?: return
        // Created again every time: for a channel that exists this only updates its name and
        // description, so they follow the phone's language (docs/L10N.md, Android notes).
        mgr.createNotificationChannel(
            NotificationChannel(
                CHANNEL_TIPS,
                context.getString(R.string.channel_tips_name),
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply { description = context.getString(R.string.channel_tips_desc) },
        )
    }

    private fun notify(context: Context) {
        val open = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            MainActivity.sendGuideIntent(context),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val body = context.getString(R.string.reminder_body)
        val notification = NotificationCompat.Builder(context, CHANNEL_TIPS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.reminder_title))
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
            // Permission taken back in between: nothing to do, the line on Home says the same.
        }
    }
}

/**
 * Runs [SendReminder.run]. Kept by name in `proguard-rules.pro`: WorkManager stores the class
 * name of queued work, and this one waits three days, across an app update.
 */
class SendReminderWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        SendReminder.run(applicationContext)
        return Result.success()
    }
}
