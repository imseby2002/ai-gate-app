package com.aigate.phonerelay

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
import android.os.PowerManager
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 常駐前景服務：每 20 秒向伺服器領一次工作，有工作就叫醒螢幕、用 LINE 發送、回報結果。
 * 開機後自動啟動（BootReceiver），請把這支 App 設為「不最佳化電池」。
 */
class RelayService : Service() {
    companion object {
        private const val CHANNEL = "relay"
        private const val NOTIF_ID = 1
        private const val POLL_MS = 20_000L

        fun start(ctx: Context) {
            val i = Intent(ctx, RelayService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
        }

        fun stop(ctx: Context) = ctx.stopService(Intent(ctx, RelayService::class.java))
    }

    @Volatile private var running = false
    private var worker: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForegroundCompat("待命中")
        if (!running) {
            running = true
            worker = Thread { loop() }.apply { name = "relay-loop"; start() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        worker?.interrupt()
        super.onDestroy()
    }

    private fun loop() {
        while (running) {
            try {
                pollOnce()
            } catch (e: InterruptedException) {
                return
            } catch (e: Api.ApiError) {
                status(if (e.status == 401) "配對失效，請重新配對：${e.message}" else "伺服器錯誤：${e.message}")
            } catch (e: Exception) {
                status("連線失敗：${e.message}")
            }
            try { Thread.sleep(POLL_MS) } catch (e: InterruptedException) { return }
        }
    }

    private fun pollOnce() {
        val token = Prefs.token(this)
        if (token.isBlank()) { status("尚未配對"); return }
        val server = Prefs.server(this)
        val jobs = Api.claim(server, token)
        if (jobs.isEmpty()) { status("待命中（${now()} 已檢查）"); return }

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        @Suppress("DEPRECATION")
        val wake = pm.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE,
            "aigate:relay",
        )
        wake.acquire(5 * 60_000L)
        try {
            Thread.sleep(1500) // 等螢幕亮起
            for (job in jobs) {
                status("發送中 → ${job.chatName}")
                val error = if (job.app == "line") LineSender.send(this, job.chatName, job.text) else "不支援的 App：${job.app}"
                Api.report(server, token, job.id, error)
                status(if (error == null) "已發送 → ${job.chatName}（${now()}）" else "發送失敗：$error")
                Thread.sleep(2000)
            }
        } finally {
            if (wake.isHeld) wake.release()
        }
    }

    private fun now() = SimpleDateFormat("HH:mm:ss", Locale.TAIWAN).format(Date())

    private fun status(text: String) {
        Prefs.setLastStatus(this, text)
        getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(text))
    }

    private fun startForegroundCompat(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "手機中繼", NotificationManager.IMPORTANCE_LOW))
        }
        val n = buildNotification(text)
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        else startForeground(NOTIF_ID, n)
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(this)
        return b.setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("AI-GATE 手機中繼")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }
}
