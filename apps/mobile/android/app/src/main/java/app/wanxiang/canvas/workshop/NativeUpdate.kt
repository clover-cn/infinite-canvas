package app.wanxiang.canvas.workshop

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.DigestInputStream
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

internal class NativeUpdate(private val activity: Activity) {
    @Volatile private var connection: HttpsURLConnection? = null
    @Volatile private var closed = false
    private var busy = false

    fun start(payload: String, reply: (String) -> Unit) {
        if (busy || closed) { reply("failed"); return }
        val request = runCatching { JSONObject(payload) }.getOrNull()
        val url = runCatching { URI(request?.getString("url")).toURL() }.getOrNull()
        val sha256 = request?.optString("sha256").orEmpty()
        val version = request?.optLong("versionCode", 0) ?: 0
        if (url?.protocol != "https" || url.host.isBlank() || url.userInfo != null || url.ref != null ||
            !sha256.matches(Regex("[0-9a-f]{64}")) || version <= installed().longVersionCode) {
            reply("invalid")
            return
        }
        if (!activity.packageManager.canRequestPackageInstalls()) {
            val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
            reply(runCatching { activity.startActivity(settings); "permission" }.getOrDefault("failed"))
            return
        }

        busy = true
        Thread {
            val directory = File(activity.cacheDir, "updates")
            val apk = File(directory, "workbench.apk")
            var staging: File? = null
            var result = "failed"
            try {
                directory.mkdirs()
                val download = File.createTempFile("download-", ".apk", directory)
                staging = download
                val upstream = url.openConnection() as HttpsURLConnection
                upstream.instanceFollowRedirects = false
                connection = upstream
                check(!closed && upstream.responseCode == 200)
                val digest = MessageDigest.getInstance("SHA-256")
                // 安装包始终在原生层流式写入，校验通过前不交给系统安装器。
                DigestInputStream(upstream.inputStream, digest).use { input -> download.outputStream().use { input.copyTo(it) } }
                val expected = sha256.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
                if (!MessageDigest.isEqual(expected, digest.digest()) || !verifyPackage(download, version)) result = "invalid"
                else {
                    check(!closed && download.renameTo(apk))
                    result = "verified"
                }
            } catch (_: Exception) {
                // 下载中断时清理临时文件，允许用户重新发起检查。
            } finally {
                connection?.disconnect()
                connection = null
                staging?.delete()
            }
            activity.runOnUiThread {
                busy = false
                if (closed) return@runOnUiThread
                if (result != "verified") { reply(result); return@runOnUiThread }
                reply(runCatching {
                    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
                    activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(uri, "application/vnd.android.package-archive")
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    })
                    "opened"
                }.getOrDefault("failed"))
            }
        }.start()
    }

    @Suppress("DEPRECATION")
    private fun installed(): PackageInfo = activity.packageManager.getPackageInfo(activity.packageName, PackageManager.GET_SIGNING_CERTIFICATES)

    @Suppress("DEPRECATION")
    private fun verifyPackage(file: File, version: Long): Boolean {
        val candidate = activity.packageManager.getPackageArchiveInfo(file.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES) ?: return false
        val current = installed()
        val signers = current.signingInfo?.apkContentsSigners?.toSet().orEmpty()
        return candidate.packageName == activity.packageName && candidate.longVersionCode == version && version > current.longVersionCode &&
            signers.isNotEmpty() && candidate.signingInfo?.apkContentsSigners?.toSet() == signers
    }

    fun close() { closed = true; connection?.disconnect() }
}
