package app.wanxiang.canvas.workshop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * 4K 长视频导出前台保活服务，防止平板熄屏或切后台后编码任务被系统挂起。
 */
internal class VideoExportForegroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "正在导出视频"
        val progress = intent?.getIntExtra(EXTRA_PROGRESS, -1) ?: -1
        ensureChannel()
        val notification = buildNotification(title, progress)
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        return START_NOT_STICKY
    }

    private fun ensureChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "视频导出进度", NotificationManager.IMPORTANCE_LOW).apply {
            description = "离线导出视频时保持任务在后台稳定运行"
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(title: String, progress: Int): Notification {
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
        if (progress in 0..100) {
            builder.setProgress(100, progress, false).setContentText("已完成 $progress%")
        } else {
            builder.setProgress(0, 0, true).setContentText("正在处理原始素材…")
        }
        return builder.build()
    }

    companion object {
        private const val CHANNEL_ID = "canvas_video_export"
        private const val NOTIFICATION_ID = 3901
        private const val ACTION_UPDATE = "update"
        private const val ACTION_STOP = "stop"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_PROGRESS = "progress"

        fun update(context: Context, title: String, progress: Int) {
            val intent = Intent(context, VideoExportForegroundService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_PROGRESS, progress)
            }
            try {
                context.startForegroundService(intent)
            } catch (_: Exception) {
                // 部分机型在应用切后台瞬间可能限制拉起前台服务，不阻断主导出流程。
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, VideoExportForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            try {
                context.startService(intent)
            } catch (_: Exception) {
                // 服务未启动时忽略。
            }
        }
    }
}
