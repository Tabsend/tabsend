# R8 rules for the release builds (Google Play and F-Droid), which are shrunk and obfuscated
# (build.gradle.kts, PLANS.md P-34, P-37). Keep this list small: each rule says why it exists.
# The libraries (WorkManager, OkHttp, zxing, kotlinx.serialization, and in the Play build
# Firebase and Billing) ship their own rules. Bouncy Castle needs none: the app calls its classes directly,
# so R8 sees every use. Add a rule only when a test or a device shows a class is
# reached by name.

# kotlinx.serialization: keep the generated serializers and the @Serializable metadata.
# What is stored and sent uses the @SerialName text, never a class name.
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.**
-keepclassmembers class io.tabsend.app.** {
    *** Companion;
}
-keepclasseswithmembers class io.tabsend.app.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# WorkManager stores each queued job's worker class name in its database. Keep these
# names unchanged, so a phone updating from an older build still finds work already queued.
-keep class io.tabsend.app.work.DrainWorker { <init>(...); }
-keep class io.tabsend.app.work.HeartbeatWorker { <init>(...); }
# The one "how to send" reminder (PLANS.md P-32) waits three days, often across an update.
-keep class io.tabsend.app.work.SendReminderWorker { <init>(...); }
