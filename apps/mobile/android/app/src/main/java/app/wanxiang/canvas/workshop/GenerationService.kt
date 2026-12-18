package app.wanxiang.canvas.workshop

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/** 在用户发起请求时启动，避免切后台后才申请前台服务被系统拒绝。 */
internal class GenerationService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "AI 生成进度", NotificationManager.IMPORTANCE_LOW)
            )
            val open = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            val builder = Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(noticeTitle())
                .setContentText(summary)
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
            if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            startForeground(3902, builder.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            current = builder
            if (summary.isEmpty()) stopSelf(startId)
        } catch (error: Exception) {
            Log.w(CHANNEL, "系统未允许生成任务前台服务", error)
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        current = null
        super.onDestroy()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    companion object {
        private const val CHANNEL = "canvas_generation"
        private const val FOREGROUND_TITLE = "AI 生成任务进行中"
        private const val BACKGROUND_TITLE = "请保持前台，避免任务中断"
        private var summary = ""
        private var inBackground = false
        private var current: Notification.Builder? = null

        private fun noticeTitle() = if (inBackground) BACKGROUND_TITLE else FOREGROUND_TITLE

        /** 仅在存在进行中生成任务时，随前后台切换更新通知标题提醒。 */
        fun setBackground(activity: Activity, background: Boolean) {
            if (inBackground == background) return
            inBackground = background
            val builder = current ?: return
            if (summary.isEmpty()) return
            try {
                activity.getSystemService(NotificationManager::class.java)
                    .notify(3902, builder.setContentTitle(noticeTitle()).setContentText(summary).build())
            } catch (error: Exception) {
                Log.w(CHANNEL, "未能更新后台生成提醒", error)
            }
        }

        fun update(activity: Activity, images: Int, videos: Int) {
            val text = listOfNotNull(
                if (images > 0) "图片生成 $images 项" else null,
                if (videos > 0) "视频生成 $videos 项" else null
            ).joinToString(" · ")
            if (text == summary) return
            summary = text
            val intent = Intent(activity, GenerationService::class.java)
            try {
                if (text.isEmpty()) {
                    current = null
                    activity.stopService(intent)
                    return
                }
                current?.let {
                    activity.getSystemService(NotificationManager::class.java)
                        .notify(3902, it.setContentTitle(noticeTitle()).setContentText(text).build())
                    return
                }
                activity.startForegroundService(intent)
                val permission = android.Manifest.permission.POST_NOTIFICATIONS
                val preferences = activity.getPreferences(MODE_PRIVATE)
                if (Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(permission) != 0 &&
                    !preferences.getBoolean(CHANNEL, false) && activity.hasWindowFocus()) {
                    preferences.edit().putBoolean(CHANNEL, true).apply()
                    activity.requestPermissions(arrayOf(permission), 304)
                }
            } catch (error: Exception) {
                Log.w(CHANNEL, "未能更新生成通知", error)
            }
        }
    }
}
