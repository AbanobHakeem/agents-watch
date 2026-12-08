package dev.agentwatch.phone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import kotlin.concurrent.thread

/**
 * Asks your computer every few seconds how many agents need you, and notifies you when that
 * number goes up, also while the app is closed. Android shows it as an ongoing notification,
 * from which you can stop it.
 */
class WatchService : Service() {
    @Volatile private var running = false
    private var worker: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            setWatching(this, false)
            stopSelf()
            return START_NOT_STICKY
        }
        val pairing = Connection.load(this)
        if (pairing == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            val status = status("Watching your agents on ${pairing.host}")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(ONGOING_ID, status, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(ONGOING_ID, status)
            }
        } catch (e: Exception) {
            // Android may refuse to start it from the background; it starts again when the app opens.
            stopSelf()
            return START_NOT_STICKY
        }
        if (worker == null) {
            running = true
            worker = thread(name = "watch") { watch(pairing) }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        worker?.interrupt()
        worker = null
        super.onDestroy()
    }

    private fun watch(pairing: Pairing) {
        val notifications = getSystemService(NotificationManager::class.java)
        var last = 0
        var reachable = true
        while (running) {
            try {
                val counts = Connection.attention(pairing)
                if (counts == null) {
                    // The computer removed this phone.
                    Connection.forget(this)
                    notifications.notify(ALERT_ID, alert("This phone was removed", "Pair it again from AgentWatch on your computer."))
                    setWatching(this, false)
                    stopSelf()
                    return
                }
                val (needsYou, yourTurn) = counts
                val text = when {
                    needsYou > 0 && yourTurn > 0 -> "$needsYou need you, $yourTurn waiting for your turn"
                    needsYou > 0 -> if (needsYou == 1) "1 agent needs you" else "$needsYou agents need you"
                    yourTurn > 0 -> if (yourTurn == 1) "1 agent is waiting for your turn" else "$yourTurn agents are waiting for your turn"
                    else -> "Watching your agents on ${pairing.host}"
                }
                notifications.notify(ONGOING_ID, status(text))
                if (needsYou > last) {
                    notifyNeedsYou(this, needsYou)
                } else if (needsYou == 0 && last > 0) {
                    notifications.cancel(ALERT_ID)
                }
                last = needsYou
                reachable = true
            } catch (e: InterruptedException) {
                return
            } catch (e: Exception) {
                if (reachable) notifications.notify(ONGOING_ID, status("Can't reach your computer right now"))
                reachable = false
            }
            try {
                Thread.sleep(if (reachable) POLL_MS else RETRY_MS)
            } catch (e: InterruptedException) {
                return
            }
        }
    }

    private fun openApp(): PendingIntent = PendingIntent.getActivity(
        this, 0,
        Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun status(text: String): Notification {
        val stop = PendingIntent.getService(
            this, 1,
            Intent(this, WatchService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL_STATUS)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("AgentWatch")
            .setContentText(text)
            .setContentIntent(openApp())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .addAction(Notification.Action.Builder(null, "Stop watching", stop).build())
            .build()
    }

    private fun alert(title: String, text: String): Notification = alert(this, title, text)

    companion object {
        const val CHANNEL_STATUS = "status"
        const val CHANNEL_ALERTS = "alerts"
        private const val ONGOING_ID = 1
        private const val ALERT_ID = 2
        private const val POLL_MS = 10_000L
        private const val RETRY_MS = 30_000L
        private const val ACTION_STOP = "dev.agentwatch.phone.STOP"

        private fun alert(context: Context, title: String, text: String): Notification =
            Notification.Builder(context, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_notify)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(
                    PendingIntent.getActivity(
                        context, 0,
                        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                    ),
                )
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .build()

        /** "An agent needs you", with how many when known. */
        fun notifyNeedsYou(context: Context, count: Int?) {
            createChannels(context)
            val body = when (count) {
                null -> "Open AgentWatch to see which one."
                1 -> "An agent is asking a question or waiting for approval."
                else -> "$count agents are asking or waiting for approval."
            }
            context.getSystemService(NotificationManager::class.java).notify(ALERT_ID, alert(context, "An agent needs you", body))
        }

        fun createChannels(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ALERTS, "An agent needs you", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "When an agent asks a question or waits for your approval"
                },
            )
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_STATUS, "Watching", NotificationManager.IMPORTANCE_MIN).apply {
                    description = "The ongoing notification while AgentWatch watches your agents"
                },
            )
        }

        fun watching(context: Context): Boolean =
            context.getSharedPreferences("settings", Context.MODE_PRIVATE).getBoolean("watching", true)

        fun setWatching(context: Context, on: Boolean) {
            context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().putBoolean("watching", on).apply()
        }

        fun start(context: Context) {
            if (Connection.load(context) != null && watching(context)) {
                context.startForegroundService(Intent(context, WatchService::class.java))
            }
        }
    }
}
