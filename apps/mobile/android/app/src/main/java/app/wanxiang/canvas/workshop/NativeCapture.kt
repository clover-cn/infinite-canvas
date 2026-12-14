package app.wanxiang.canvas.workshop

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.os.Build
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

/** 在分享授权仍然有效时保存原件，网页就绪后仅传递媒体引用。 */
internal class NativeCapture(private val activity: Activity, private val media: NativeMedia) {
    private val queue = mutableListOf<String>()
    private var channel: JavaScriptReplyProxy? = null
    private val cameraFile get() = File(activity.cacheDir, "capture/camera.jpg")
    private fun deliver(data: JSONObject) {
        activity.runOnUiThread {
            queue.add(data.toString())
            flush()
        }
    }
    private fun flush() {
        val reply = channel ?: return
        while (queue.isNotEmpty()) {
            try { reply.postMessage(queue.first()); queue.removeAt(0) }
            catch (_: Exception) { channel = null; return }
        }
    }
    private fun failed(message: String) = deliver(JSONObject().put("error", message))

    @Suppress("DEPRECATION")
    fun receive(intent: Intent) {
        intent.getStringExtra("captureResult")?.let { deliver(JSONObject().put("open", it)) }
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return
        val uris = if (intent.action == Intent.ACTION_SEND_MULTIPLE) intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
            else listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
        importPhotos(uris.filter { it.scheme == "content" && it.authority != activity.packageName + ".updates" }, text)
    }

    private fun importPhotos(uris: List<Uri>, text: String, camera: Boolean = false) {
        worker.execute {
            val photos = JSONArray()
            for (uri in uris) {
                try {
                    val mime = if (camera) "image/jpeg" else activity.contentResolver.getType(uri) ?: continue
                    if (!mime.startsWith("image/")) continue
                    val key = "image:" + UUID.randomUUID()
                    val temp = media.temporary()
                    try {
                        val stream = if (camera) cameraFile.inputStream() else activity.contentResolver.openInputStream(uri) ?: continue
                        stream.use { input -> temp.outputStream().use { input.copyTo(it) } }
                        require(temp.length() > 0)
                        media.commit(NativeMedia.Target("images", key), temp, "手机采集", mime)
                        photos.put(JSONObject().put("key", key).put("mime", mime))
                    } finally { temp.delete() }
                } catch (_: Exception) { failed("无法读取分享图片，请重新选择") }
            }
            if (camera) cameraFile.delete()
            if (photos.length() > 0 || text.isNotBlank()) deliver(JSONObject().put("photos", photos).put("text", text))
            else failed("没有可接收的图片或文字")
        }
    }

    private fun notifyResult(data: JSONObject) {
        if (Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission("android.permission.POST_NOTIFICATIONS") != 0) return
        val manager = activity.getSystemService(NotificationManager::class.java)
        val id = data.getString("id")
        val open = Intent(activity, MainActivity::class.java).putExtra("captureResult", id)
        val pending = PendingIntent.getActivity(activity, id.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        manager.createNotificationChannel(NotificationChannel("capture", "画布生成结果", NotificationManager.IMPORTANCE_DEFAULT))
        manager.notify(id, 0, Notification.Builder(activity, "capture")
            .setSmallIcon(android.R.drawable.stat_notify_more).setContentTitle("星序画布")
            .setContentText(data.getString("message")).setOnlyAlertOnce(true).setAutoCancel(true).setContentIntent(pending).build())
    }

    fun command(raw: String, reply: JavaScriptReplyProxy) {
        channel = reply
        try {
            if (raw.startsWith("{")) return notifyResult(JSONObject(raw))
            when (raw) {
                "ready" -> flush()
                "notifications" -> if (Build.VERSION.SDK_INT >= 33) activity.requestPermissions(arrayOf("android.permission.POST_NOTIFICATIONS"), 303)
                "camera" -> {
                    cameraFile.parentFile?.mkdirs()
                    cameraFile.outputStream().close()
                    val uri = FileProvider.getUriForFile(activity, activity.packageName + ".updates", cameraFile)
                    activity.startActivityForResult(Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                        .putExtra(MediaStore.EXTRA_OUTPUT, uri)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION), CAMERA)
                }
                "speech" -> {
                    if (!SpeechRecognizer.isRecognitionAvailable(activity)) return failed("请使用输入法语音或手动输入")
                    activity.startActivityForResult(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM), SPEECH)
                }
            }
        } catch (_: Exception) { failed(if (raw == "speech") "请使用输入法语音或手动输入" else "无法打开系统相机") }
    }
    fun result(code: Int, result: Int, data: Intent?) {
        if (result != Activity.RESULT_OK) return
        if (code == CAMERA) importPhotos(listOf(Uri.EMPTY), "", true)
        if (code == SPEECH) data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.let {
            deliver(JSONObject().put("text", it))
        }
    }
    companion object {
        private const val CAMERA = 301
        private const val SPEECH = 302
        private val worker = Executors.newSingleThreadExecutor()
    }
}
