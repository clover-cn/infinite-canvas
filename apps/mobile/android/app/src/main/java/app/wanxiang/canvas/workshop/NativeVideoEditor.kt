package app.wanxiang.canvas.workshop

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.StatFs
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.annotation.OptIn
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BitmapOverlay
import androidx.media3.effect.FrameDropEffect
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.effect.StaticOverlaySettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import androidx.webkit.JavaScriptReplyProxy
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

/**
 * Android 原生视频剪辑与性能验证处理器。
 * 所有大视频文件直接通过 NativeMedia 私有路径处理，不经过 WebView/JS 内存。
 */
@OptIn(UnstableApi::class)
internal class NativeVideoEditor(private val activity: Activity, private val media: NativeMedia) {
    private val context: Context = activity.applicationContext
    private val cacheRoot = File(context.cacheDir, "video-edit-cache").apply { mkdirs() }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val worker = Executors.newFixedThreadPool(2)
    private val jobs = ConcurrentHashMap<String, JobState>()
    private var pendingPickReply: Pair<String, JavaScriptReplyProxy>? = null

    private data class JobState(
        val id: String,
        @Volatile var status: String = "running",
        @Volatile var progress: Double = 0.0,
        @Volatile var stage: String = "preparing",
        @Volatile var message: String = "",
        @Volatile var outputKey: String? = null,
        @Volatile var outputBytes: Long = 0L,
        @Volatile var durationMs: Long = 0L,
        @Volatile var width: Int = 0,
        @Volatile var height: Int = 0,
        @Volatile var error: String? = null,
        @Volatile var transformer: Transformer? = null,
        @Volatile var tempOutput: File? = null,
        @Volatile var cancelled: Boolean = false,
    ) {
        fun json(): JSONObject = JSONObject()
            .put("id", id)
            .put("status", status)
            .put("progress", progress)
            .put("stage", stage)
            .put("message", message)
            .put("outputKey", outputKey ?: JSONObject.NULL)
            .put("outputBytes", outputBytes)
            .put("durationMs", durationMs)
            .put("width", width)
            .put("height", height)
            .put("error", error ?: JSONObject.NULL)
    }

    /** 接收来自 WebView 的剪辑与性能验证指令。 */
    fun receive(payload: String, reply: JavaScriptReplyProxy) {
        val request = try {
            JSONObject(payload)
        } catch (_: Exception) {
            return
        }
        val requestId = request.optString("requestId")
        val action = request.optString("action")
        if (requestId.isEmpty() || action.isEmpty()) return
        if (action == "pickMedia") {
            startMediaPicker(requestId, request.optString("accept", "video/*"), reply)
            return
        }
        worker.execute {
            try {
                val result = when (action) {
                    "capabilities" -> inspectCapabilities()
                    "probe" -> probeMedia(request.getString("storageKey"))
                    "proxy" -> ensureProxy(request)
                    "thumbnails" -> extractThumbnails(request)
                    "waveform" -> extractWaveform(request)
                    "prerenderTransition" -> prerenderTransition(request)
                    "startExport" -> startExport(request)
                    "getJob" -> getJob(request.getString("jobId"))
                    "cancelJob" -> cancelJob(request.getString("jobId"))
                    "cacheUsage" -> cacheUsage()
                    "clearCache" -> clearCache(request.optJSONArray("preserveFiles"))
                    "benchmark" -> runBenchmark(request)
                    else -> throw IllegalArgumentException("不支持的视频剪辑操作: $action")
                }
                sendReply(reply, JSONObject().put("requestId", requestId).put("ok", true).put("data", result))
            } catch (error: Exception) {
                sendReply(reply, JSONObject().put("requestId", requestId).put("ok", false).put("error", error.message ?: "媒体处理失败"))
            }
        }
    }

    /** 提供本地剪辑缓存（代理视频、缩略图、预渲染片段）的 HTTP Range 流式访问。 */
    fun handleCacheRequest(request: WebResourceRequest): WebResourceResponse {
        if (request.isForMainFrame || (request.method != "GET" && request.method != "HEAD")) {
            return plainResponse(404, "Not Found")
        }
        val name = request.url.lastPathSegment ?: return plainResponse(404, "Not Found")
        if (!SAFE_CACHE_NAME.matches(name)) return plainResponse(404, "Not Found")
        val file = File(cacheRoot, name)
        if (!file.isFile) return plainResponse(404, "Not Found")
        // 访问时刷新修改时间，配合 LRU 缓存淘汰策略。
        file.setLastModified(System.currentTimeMillis())
        val total = file.length()
        val mime = when {
            name.endsWith(".mp4") -> "video/mp4"
            name.endsWith(".jpg") || name.endsWith(".jpeg") -> "image/jpeg"
            name.endsWith(".png") -> "image/png"
            name.endsWith(".json") -> "application/json"
            else -> "application/octet-stream"
        }
        val rangeHeader = request.requestHeaders.entries.firstOrNull { it.key.equals("Range", true) }?.value
        val bounds = rangeHeader?.let { parseRange(it, total) }
        if (rangeHeader != null && bounds == null) {
            return plainResponse(416, "Range Not Satisfiable", mapOf("Content-Range" to "bytes */$total"))
        }
        val offset = bounds?.first ?: 0L
        val length = bounds?.let { it.last - it.first + 1 } ?: total
        val headers = mutableMapOf(
            "Accept-Ranges" to "bytes",
            "Content-Length" to length.toString(),
            "Cache-Control" to "no-store",
            "X-Content-Type-Options" to "nosniff",
        )
        if (bounds != null) headers["Content-Range"] = "bytes ${bounds.first}-${bounds.last}/$total"
        val body = if (request.method == "HEAD") null else openRange(file, offset, length)
        return WebResourceResponse(
            mime,
            null,
            if (bounds == null) 200 else 206,
            if (bounds == null) "OK" else "Partial Content",
            headers,
            body,
        )
    }

    /** 处理原生系统文件选择结果，流式落盘到 NativeMedia 避免大视频进入 JS 内存。 */
    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != PICK_NATIVE_MEDIA) return false
        val pending = pendingPickReply ?: return true
        pendingPickReply = null
        val (requestId, reply) = pending
        val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (uri == null) {
            sendReply(reply, JSONObject().put("requestId", requestId).put("ok", true).put("data", JSONObject.NULL))
            return true
        }
        worker.execute {
            try {
                val entry = importUriToNativeMedia(uri)
                val probe = runCatching { probeFile(entry.file, entry.mimeType, entry.bytes) }.getOrNull()
                val payload = JSONObject()
                    .put("storageKey", entry.key)
                    .put("name", entry.name)
                    .put("mimeType", entry.mimeType)
                    .put("bytes", entry.bytes)
                    .put("mediaUrl", "/_native/media/media/${Uri.encode(entry.key)}")
                if (probe != null) payload.put("probe", probe)
                sendReply(reply, JSONObject().put("requestId", requestId).put("ok", true).put("data", payload))
            } catch (error: Exception) {
                sendReply(reply, JSONObject().put("requestId", requestId).put("ok", false).put("error", error.message ?: "导入本地媒体失败"))
            }
        }
        return true
    }

    /** 关闭工作台或页面重载时中止所有进行中的导出任务并清理临时输出。 */
    fun cancelAll() {
        for (job in jobs.values) {
            if (job.status == "running") cancelJob(job.id)
        }
        VideoExportForegroundService.stop(context)
    }

    private fun startMediaPicker(requestId: String, accept: String, reply: JavaScriptReplyProxy) {
        mainHandler.post {
            pendingPickReply?.let { (oldId, oldReply) ->
                sendReply(oldReply, JSONObject().put("requestId", oldId).put("ok", true).put("data", JSONObject.NULL))
            }
            pendingPickReply = requestId to reply
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (accept.startsWith("audio/")) "audio/*" else "video/*"
            }
            try {
                @Suppress("DEPRECATION")
                activity.startActivityForResult(intent, PICK_NATIVE_MEDIA)
            } catch (_: Exception) {
                pendingPickReply = null
                sendReply(reply, JSONObject().put("requestId", requestId).put("ok", false).put("error", "当前设备无法打开系统文件选择器"))
            }
        }
    }

    private fun importUriToNativeMedia(uri: Uri): NativeMedia.Entry {
        val resolver = context.contentResolver
        var displayName = "本地素材"
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) displayName = cursor.getString(0) ?: displayName
        }
        val mime = resolver.getType(uri) ?: if (displayName.endsWith(".mp3", true)) "audio/mpeg" else "video/mp4"
        val temp = media.temporary()
        try {
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(temp).use { output -> input.copyTo(output, 256 * 1024) }
            } ?: throw IllegalStateException("无法读取所选媒体文件")
            val key = "media_${System.currentTimeMillis()}_${UUID.randomUUID().toString().substring(0, 8)}"
            return media.commit(NativeMedia.Target("media", key), temp, displayName, mime)
        } finally {
            if (temp.exists()) temp.delete()
        }
    }

    private fun inspectCapabilities(): JSONObject {
        val supports4k = supportsHardwareAvc4k()
        val stat = StatFs(context.filesDir.absolutePath)
        return JSONObject()
            .put("platform", "android")
            .put("engine", "media3-transformer")
            .put("available", true)
            .put("supports1080p", true)
            .put("supports4k", supports4k)
            .put("supportsNativePicker", true)
            .put("supportsProxy", true)
            .put("supportsTransitionPrerender", true)
            .put("supportsBenchmark", true)
            .put("availableDiskBytes", stat.availableBytes)
            .put("reason", if (supports4k) JSONObject.NULL else "当前设备硬件编码器未声明 4K H.264 能力，将默认使用 1080p 导出。")
    }

    private fun supportsHardwareAvc4k(): Boolean {
        val codecs = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        for (info in codecs) {
            if (!info.isEncoder) continue
            val supported = info.supportedTypes.any { it.equals(MimeTypes.VIDEO_H264, true) }
            if (!supported) continue
            val caps = runCatching { info.getCapabilitiesForType(MimeTypes.VIDEO_H264).videoCapabilities }.getOrNull() ?: continue
            if (caps.isSizeSupported(3840, 2160) || caps.isSizeSupported(2160, 3840)) return true
        }
        return false
    }

    private fun probeMedia(storageKey: String): JSONObject {
        val entry = media.find(NativeMedia.Target("media", storageKey))
            ?: throw IllegalStateException("找不到原始媒体文件，请确认素材已下载到本地")
        return probeFile(entry.file, entry.mimeType, entry.bytes)
    }

    private fun probeFile(file: File, mimeType: String, bytes: Long): JSONObject {
        val retriever = MediaMetadataRetriever()
        var width = 0
        var height = 0
        var durationMs = 0L
        var rotation = 0
        var bitrate = 0L
        var hasAudio = false
        var hasVideo = false
        var fps = 30.0
        var audioSampleRate = 0
        var audioChannels = 0
        var videoCodec = ""
        var isHdr = false
        try {
            retriever.setDataSource(file.absolutePath)
            durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
            width = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
            height = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
            rotation = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
            bitrate = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE)?.toLongOrNull() ?: 0L
            hasAudio = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) == "yes"
            hasVideo = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) == "yes"
            val transfer = if (Build.VERSION.SDK_INT >= 30) {
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_COLOR_TRANSFER)?.toIntOrNull() ?: 0
            } else 0
            // 6=ST2084(PQ), 7=HLG 均为 10-bit HDR 传递特性。
            isHdr = transfer == 6 || transfer == 7
        } finally {
            runCatching { retriever.release() }
        }
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(file.absolutePath)
            for (index in 0 until extractor.trackCount) {
                val format = extractor.getTrackFormat(index)
                val mime = format.getString(MediaFormat.KEY_MIME) ?: continue
                if (mime.startsWith("video/")) {
                    hasVideo = true
                    videoCodec = mime
                    if (format.containsKey(MediaFormat.KEY_FRAME_RATE)) {
                        fps = format.getInteger(MediaFormat.KEY_FRAME_RATE).toDouble().coerceIn(1.0, 120.0)
                    }
                    if (format.containsKey(MediaFormat.KEY_COLOR_TRANSFER)) {
                        val ct = format.getInteger(MediaFormat.KEY_COLOR_TRANSFER)
                        if (ct == MediaFormat.COLOR_TRANSFER_ST2084 || ct == MediaFormat.COLOR_TRANSFER_HLG) isHdr = true
                    }
                } else if (mime.startsWith("audio/")) {
                    hasAudio = true
                    if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) audioSampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) audioChannels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                }
            }
        } finally {
            runCatching { extractor.release() }
        }
        val displayWidth = if (rotation == 90 || rotation == 270) height else width
        val displayHeight = if (rotation == 90 || rotation == 270) width else height
        return JSONObject()
            .put("width", displayWidth)
            .put("height", displayHeight)
            .put("durationMs", durationMs)
            .put("fps", fps)
            .put("bitrate", bitrate)
            .put("rotation", rotation)
            .put("hasVideo", hasVideo)
            .put("hasAudio", hasAudio)
            .put("audioSampleRate", audioSampleRate)
            .put("audioChannels", audioChannels)
            .put("videoCodec", videoCodec)
            .put("isHdr", isHdr)
            .put("mimeType", mimeType)
            .put("bytes", bytes)
    }

    /** 使用 Media3 Transformer 将 4K 原片转码为 720px / 30fps CFR / 短 GOP / 2.5Mbps H.264 代理。 */
    private fun ensureProxy(request: JSONObject): JSONObject {
        val storageKey = request.getString("storageKey")
        val maxLongSide = request.optInt("maxLongSide", DEFAULT_PROXY_LONG_SIDE)
        val fps = request.optInt("fps", DEFAULT_PROXY_FPS)
        val bitrate = request.optInt("bitrate", DEFAULT_PROXY_BITRATE)
        val entry = media.find(NativeMedia.Target("media", storageKey))
            ?: throw IllegalStateException("未找到需要生成代理的原始素材")
        val probe = probeFile(entry.file, entry.mimeType, entry.bytes)
        val srcW = max(2, probe.optInt("width", 1280))
        val srcH = max(2, probe.optInt("height", 720))
        val (targetW, targetH) = fitLongSideEven(srcW, srcH, maxLongSide)
        val cacheName = "proxy_${safeKeyHash(storageKey)}_${targetW}x${targetH}_${fps}.mp4"
        val cached = File(cacheRoot, cacheName)
        if (cached.isFile && cached.length() > 0) {
            cached.setLastModified(System.currentTimeMillis())
            return JSONObject()
                .put("proxyUrl", "/_native/video-edit/cache/$cacheName")
                .put("cacheFile", cacheName)
                .put("width", targetW)
                .put("height", targetH)
                .put("bytes", cached.length())
                .put("cached", true)
                .put("elapsedMs", 0)
        }
        val startedAt = SystemClock.elapsedRealtime()
        val temp = File(cacheRoot, "$cacheName.part")
        if (temp.exists()) temp.delete()
        val videoEffects = mutableListOf<Effect>(
            Presentation.createForWidthAndHeight(targetW, targetH, Presentation.LAYOUT_SCALE_TO_FIT),
            FrameDropEffect.createDefaultFrameDropEffect(fps.toFloat()),
        )
        val edited = EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(entry.file)))
            .setEffects(Effects(emptyList(), videoEffects))
            .build()
        val composition = Composition.Builder(listOf(EditedMediaItemSequence(edited)))
            .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
            .build()
        runTransformerSync(composition, temp, bitrate)
        if (!temp.renameTo(cached)) throw IllegalStateException("代理缓存文件提交失败")
        enforceCacheBudget(setOf(cacheName))
        val elapsedMs = SystemClock.elapsedRealtime() - startedAt
        return JSONObject()
            .put("proxyUrl", "/_native/video-edit/cache/$cacheName")
            .put("cacheFile", cacheName)
            .put("width", targetW)
            .put("height", targetH)
            .put("bytes", cached.length())
            .put("cached", false)
            .put("elapsedMs", elapsedMs)
    }

    /** 按需抽取基础缩略图池（默认 5 分钟内 1s 一帧、超 5 分钟 3s 一帧，宽 160px JPEG）。 */
    private fun extractThumbnails(request: JSONObject): JSONObject {
        val storageKey = request.getString("storageKey")
        val entry = media.find(NativeMedia.Target("media", storageKey))
            ?: throw IllegalStateException("未找到需要抽帧的素材")
        val probe = probeFile(entry.file, entry.mimeType, entry.bytes)
        val durationMs = max(1000L, probe.optLong("durationMs", 1000L))
        val defaultInterval = if (durationMs > 300_000L) 3000L else 1000L
        val intervalMs = max(500L, request.optLong("intervalMs", defaultInterval))
        val thumbWidth = request.optInt("width", 160).coerceIn(64, 320)
        val prefix = "thumb_${safeKeyHash(storageKey)}_${intervalMs}_${thumbWidth}"
        val frames = JSONArray()
        val retriever = MediaMetadataRetriever()
        val startedAt = SystemClock.elapsedRealtime()
        try {
            retriever.setDataSource(entry.file.absolutePath)
            var timeMs = 0L
            while (timeMs <= durationMs) {
                val fileName = "${prefix}_${timeMs}.jpg"
                val file = File(cacheRoot, fileName)
                if (!file.isFile || file.length() == 0L) {
                    val bitmap = runCatching {
                        retriever.getFrameAtTime(timeMs * 1000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    }.getOrNull()
                    if (bitmap != null) {
                        val ratio = bitmap.height.toFloat() / max(1, bitmap.width).toFloat()
                        val targetH = max(32, (thumbWidth * ratio).roundToInt())
                        val scaled = Bitmap.createScaledBitmap(bitmap, thumbWidth, targetH, true)
                        FileOutputStream(file).use { scaled.compress(Bitmap.CompressFormat.JPEG, 72, it) }
                        if (scaled !== bitmap) scaled.recycle()
                        bitmap.recycle()
                    }
                }
                if (file.isFile && file.length() > 0L) {
                    file.setLastModified(System.currentTimeMillis())
                    frames.put(JSONObject().put("timeMs", timeMs).put("url", "/_native/video-edit/cache/$fileName").put("cacheFile", fileName))
                }
                if (timeMs == durationMs) break
                timeMs = min(durationMs, timeMs + intervalMs)
            }
        } finally {
            runCatching { retriever.release() }
        }
        enforceCacheBudget(emptySet())
        return JSONObject()
            .put("intervalMs", intervalMs)
            .put("frames", frames)
            .put("elapsedMs", SystemClock.elapsedRealtime() - startedAt)
    }

    /** 快速提取音频 100ms 峰值数组并写入 JSON 缓存，用于时间线波形展示。 */
    private fun extractWaveform(request: JSONObject): JSONObject {
        val storageKey = request.getString("storageKey")
        val bucketMs = request.optInt("bucketMs", 100).coerceIn(50, 500)
        val entry = media.find(NativeMedia.Target("media", storageKey))
            ?: throw IllegalStateException("未找到需要提取波形的素材")
        val cacheName = "wave_${safeKeyHash(storageKey)}_${bucketMs}.json"
        val cached = File(cacheRoot, cacheName)
        if (cached.isFile && cached.length() > 0L) {
            cached.setLastModified(System.currentTimeMillis())
            return JSONObject(cached.readText())
        }
        val peaks = JSONArray()
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(entry.file.absolutePath)
            var audioTrack = -1
            var format: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val f = extractor.getTrackFormat(i)
                if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) {
                    audioTrack = i
                    format = f
                    break
                }
            }
            if (audioTrack >= 0 && format != null) {
                extractor.selectTrack(audioTrack)
                val mime = format.getString(MediaFormat.KEY_MIME)!!
                val sampleRate = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) format.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 44100
                val channels = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) format.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 2
                val samplesPerBucket = max(1, (sampleRate * bucketMs / 1000) * channels)
                val codec = MediaCodec.createDecoderByType(mime)
                try {
                    codec.configure(format, null, null, 0)
                    codec.start()
                    val info = MediaCodec.BufferInfo()
                    var inputDone = false
                    var outputDone = false
                    var bucketCount = 0
                    var bucketMax = 0
                    while (!outputDone && peaks.length() < 36_000) {
                        if (!inputDone) {
                            val inIdx = codec.dequeueInputBuffer(5000)
                            if (inIdx >= 0) {
                                val buf = codec.getInputBuffer(inIdx)!!
                                val size = extractor.readSampleData(buf, 0)
                                if (size < 0) {
                                    codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                    inputDone = true
                                } else {
                                    codec.queueInputBuffer(inIdx, 0, size, extractor.sampleTime, 0)
                                    extractor.advance()
                                }
                            }
                        }
                        val outIdx = codec.dequeueOutputBuffer(info, 5000)
                        if (outIdx >= 0) {
                            val outBuf = codec.getOutputBuffer(outIdx)
                            if (outBuf != null && info.size > 0) {
                                outBuf.position(info.offset)
                                outBuf.limit(info.offset + info.size)
                                val shortBuf = outBuf.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                                // 按步长抽样加速长视频波形提取，同时保留可见轮廓。
                                val step = 8
                                var pos = 0
                                val totalShorts = shortBuf.remaining()
                                while (pos < totalShorts) {
                                    val amp = abs(shortBuf.get(pos).toInt())
                                    if (amp > bucketMax) bucketMax = amp
                                    bucketCount += step
                                    if (bucketCount >= samplesPerBucket) {
                                        peaks.put(((bucketMax / 32768.0) * 1000.0).roundToInt() / 1000.0)
                                        bucketCount = 0
                                        bucketMax = 0
                                    }
                                    pos += step
                                }
                            }
                            codec.releaseOutputBuffer(outIdx, false)
                            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true
                        }
                    }
                    if (bucketCount > 0) peaks.put(((bucketMax / 32768.0) * 1000.0).roundToInt() / 1000.0)
                } finally {
                    runCatching { codec.stop() }
                    runCatching { codec.release() }
                }
            }
        } finally {
            runCatching { extractor.release() }
        }
        val payload = JSONObject().put("bucketMs", bucketMs).put("peaks", peaks).put("cacheFile", cacheName)
        cached.writeText(payload.toString())
        enforceCacheBudget(setOf(cacheName))
        return payload
    }

    /** 对转场区间做局部低清预渲染，实时双流掉帧时可回退单流播放。 */
    private fun prerenderTransition(request: JSONObject): JSONObject {
        val fromKey = request.getString("fromStorageKey")
        val toKey = request.getString("toStorageKey")
        val fromStartMs = request.getLong("fromStartMs")
        val fromEndMs = request.getLong("fromEndMs")
        val toStartMs = request.getLong("toStartMs")
        val toEndMs = request.getLong("toEndMs")
        val type = request.optString("type", "crossfade")
        val targetW = makeEven(request.optInt("width", 720))
        val targetH = makeEven(request.optInt("height", 406))
        val cacheKey = safeKeyHash("$fromKey:$fromStartMs-$fromEndMs|$toKey:$toStartMs-$toEndMs|$type|${targetW}x$targetH")
        val cacheName = "tr_$cacheKey.mp4"
        val cached = File(cacheRoot, cacheName)
        if (cached.isFile && cached.length() > 0L) {
            cached.setLastModified(System.currentTimeMillis())
            return JSONObject().put("url", "/_native/video-edit/cache/$cacheName").put("cacheFile", cacheName).put("cached", true)
        }
        val fromEntry = media.find(NativeMedia.Target("media", fromKey)) ?: throw IllegalStateException("找不到转场前段素材")
        val toEntry = media.find(NativeMedia.Target("media", toKey)) ?: throw IllegalStateException("找不到转场后段素材")
        val presentation = Presentation.createForWidthAndHeight(targetW, targetH, Presentation.LAYOUT_SCALE_TO_FIT)
        val first = EditedMediaItem.Builder(
            MediaItem.Builder()
                .setUri(Uri.fromFile(fromEntry.file))
                .setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setStartPositionMs(fromStartMs).setEndPositionMs(fromEndMs).build())
                .build()
        ).setEffects(Effects(emptyList(), listOf(presentation))).build()
        val second = EditedMediaItem.Builder(
            MediaItem.Builder()
                .setUri(Uri.fromFile(toEntry.file))
                .setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setStartPositionMs(toStartMs).setEndPositionMs(toEndMs).build())
                .build()
        ).setEffects(Effects(emptyList(), listOf(presentation))).build()
        val temp = File(cacheRoot, "$cacheName.part")
        if (temp.exists()) temp.delete()
        val composition = Composition.Builder(listOf(EditedMediaItemSequence(listOf(first, second))))
            .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
            .build()
        runTransformerSync(composition, temp, DEFAULT_PROXY_BITRATE)
        if (!temp.renameTo(cached)) throw IllegalStateException("转场预渲染缓存写入失败")
        enforceCacheBudget(setOf(cacheName))
        return JSONObject().put("url", "/_native/video-edit/cache/$cacheName").put("cacheFile", cacheName).put("cached", false)
    }

    /** 异步启动原片成片导出（含磁盘 2x+200MB 预检、前台保活、贴图字幕与多轨混音）。 */
    private fun startExport(request: JSONObject): JSONObject {
        val jobId = request.optString("jobId").ifEmpty { UUID.randomUUID().toString() }
        val width = makeEven(request.optInt("width", 1920))
        val height = makeEven(request.optInt("height", 1080))
        val bitrate = request.optInt("videoBitrate", if (max(width, height) >= 3840) 24_000_000 else 10_000_000)
        val estimatedBytes = request.optLong("estimatedBytes", 64L * 1024L * 1024L)
        if (max(width, height) >= 3840 && !supportsHardwareAvc4k()) {
            throw IllegalStateException("当前设备硬件编码器不支持 4K 导出，请切换为 1080p。")
        }
        val requiredBytes = estimatedBytes * 2L + EXPORT_DISK_RESERVE_BYTES
        val availableBytes = StatFs(context.filesDir.absolutePath).availableBytes
        if (availableBytes < requiredBytes) {
            throw IllegalStateException("剩余存储空间不足：导出至少需要 ${formatMb(requiredBytes)}，当前可用 ${formatMb(availableBytes)}。")
        }
        val job = JobState(id = jobId, stage = "preparing", message = "正在准备原始素材…", width = width, height = height)
        jobs[jobId] = job
        val tempOutput = media.temporary()
        job.tempOutput = tempOutput
        val composition = buildExportComposition(request, width, height)
        mainHandler.post {
            if (job.cancelled) {
                tempOutput.delete()
                return@post
            }
            VideoExportForegroundService.update(context, "正在导出视频", 0)
            val encoderFactory = DefaultEncoderFactory.Builder(context)
                .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(bitrate).build())
                .build()
            val holder = ProgressHolder()
            lateinit var pollRunnable: Runnable
            val transformer = Transformer.Builder(context)
                .setVideoMimeType(MimeTypes.VIDEO_H264)
                .setAudioMimeType(MimeTypes.AUDIO_AAC)
                .setEncoderFactory(encoderFactory)
                .addListener(object : Transformer.Listener {
                    override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                        mainHandler.removeCallbacks(pollRunnable)
                        if (job.cancelled) {
                            tempOutput.delete()
                            VideoExportForegroundService.stop(context)
                            return
                        }
                        worker.execute {
                            try {
                                val outputKey = "video_edit_${System.currentTimeMillis()}_${UUID.randomUUID().toString().substring(0, 8)}"
                                val title = request.optString("title", "剪辑成片").ifBlank { "剪辑成片" }
                                val entry = media.commit(NativeMedia.Target("media", outputKey), tempOutput, "$title.mp4", "video/mp4")
                                job.status = "completed"
                                job.progress = 1.0
                                job.stage = "completed"
                                job.message = "导出完成"
                                job.outputKey = entry.key
                                job.outputBytes = entry.bytes
                                job.durationMs = exportResult.durationMs
                            } catch (error: Exception) {
                                tempOutput.delete()
                                job.status = "failed"
                                job.error = error.message ?: "保存成片失败"
                            } finally {
                                VideoExportForegroundService.stop(context)
                            }
                        }
                    }

                    override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                        mainHandler.removeCallbacks(pollRunnable)
                        tempOutput.delete()
                        if (!job.cancelled) {
                            job.status = "failed"
                            job.error = exportException.message ?: "视频合成失败"
                        }
                        VideoExportForegroundService.stop(context)
                    }
                })
                .build()
            job.transformer = transformer
            job.stage = "encoding"
            job.message = "正在编码原始素材…"
            pollRunnable = object : Runnable {
                override fun run() {
                    if (job.status != "running" || job.cancelled) return
                    val state = transformer.getProgress(holder)
                    if (state == Transformer.PROGRESS_STATE_AVAILABLE) {
                        val pct = holder.progress.coerceIn(0, 100)
                        job.progress = pct / 100.0
                        job.message = "正在编码 $pct%"
                        VideoExportForegroundService.update(context, "正在导出视频", pct)
                    }
                    mainHandler.postDelayed(this, 250)
                }
            }
            try {
                transformer.start(composition, tempOutput.absolutePath)
                mainHandler.postDelayed(pollRunnable, 250)
            } catch (error: Exception) {
                tempOutput.delete()
                job.status = "failed"
                job.error = error.message ?: "启动视频编码器失败"
                VideoExportForegroundService.stop(context)
            }
        }
        return job.json()
    }

    private fun buildExportComposition(request: JSONObject, width: Int, height: Int): Composition {
        val fitMode = request.optString("fitMode", "contain")
        val layout = if (fitMode == "cover") Presentation.LAYOUT_SCALE_TO_FIT_WITH_CROP else Presentation.LAYOUT_SCALE_TO_FIT
        val presentation = Presentation.createForWidthAndHeight(width, height, layout)
        val clipsJson = request.getJSONArray("videoClips")
        if (clipsJson.length() == 0) throw IllegalStateException("主视频轨为空，无法导出")
        val videoItems = mutableListOf<EditedMediaItem>()
        for (i in 0 until clipsJson.length()) {
            val clip = clipsJson.getJSONObject(i)
            val entry = media.find(NativeMedia.Target("media", clip.getString("storageKey")))
                ?: throw IllegalStateException("缺少视频片段原始素材，请先完成下载")
            val startMs = max(0L, clip.optLong("trimStartMs", 0L))
            val endMs = max(startMs + 50L, clip.optLong("trimEndMs", startMs + 1000L))
            val volume = clip.optDouble("volume", 1.0).toFloat().coerceIn(0f, 2f)
            val muted = clip.optBoolean("muted", false) || volume <= 0.001f
            val mediaItem = MediaItem.Builder()
                .setUri(Uri.fromFile(entry.file))
                .setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setStartPositionMs(startMs).setEndPositionMs(endMs).build())
                .build()
            val audioEffects = mutableListOf<AudioProcessor>()
            if (!muted && abs(volume - 1f) > 0.01f) {
                audioEffects.add(GainFadeAudioProcessor(volume, 0L, 0L, endMs - startMs))
            }
            val itemBuilder = EditedMediaItem.Builder(mediaItem)
                .setRemoveAudio(muted)
                .setEffects(Effects(audioEffects, listOf(presentation)))
            videoItems.add(itemBuilder.build())
        }
        val sequences = mutableListOf(EditedMediaItemSequence(videoItems))
        // 挂载配乐音轨（支持裁剪、音量与淡入淡出）。
        val audioClips = request.optJSONArray("audioClips")
        if (audioClips != null && audioClips.length() > 0) {
            val audioItems = mutableListOf<EditedMediaItem>()
            var cursorMs = 0L
            for (i in 0 until audioClips.length()) {
                val clip = audioClips.getJSONObject(i)
                val entry = media.find(NativeMedia.Target("media", clip.getString("storageKey"))) ?: continue
                val startOnTimeline = max(0L, clip.optLong("startMs", 0L))
                if (startOnTimeline > cursorMs) {
                    // 音频轨起始偏移留白由静音段填补。
                    cursorMs = startOnTimeline
                }
                val trimStart = max(0L, clip.optLong("trimStartMs", 0L))
                val trimEnd = max(trimStart + 50L, clip.optLong("trimEndMs", trimStart + 1000L))
                val durationMs = trimEnd - trimStart
                val volume = clip.optDouble("volume", 1.0).toFloat().coerceIn(0f, 2f)
                val fadeInMs = clip.optLong("fadeInMs", 0L).coerceIn(0L, durationMs)
                val fadeOutMs = clip.optLong("fadeOutMs", 0L).coerceIn(0L, durationMs)
                val mediaItem = MediaItem.Builder()
                    .setUri(Uri.fromFile(entry.file))
                    .setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setStartPositionMs(trimStart).setEndPositionMs(trimEnd).build())
                    .build()
                audioItems.add(
                    EditedMediaItem.Builder(mediaItem)
                        .setRemoveVideo(true)
                        .setEffects(Effects(listOf(GainFadeAudioProcessor(volume, fadeInMs, fadeOutMs, durationMs)), emptyList()))
                        .build()
                )
                cursorMs += durationMs
            }
            if (audioItems.isNotEmpty()) sequences.add(EditedMediaItemSequence(audioItems))
        }
        // 将前端按目标分辨率光栅化的透明 PNG 字幕贴图转为时间区间 OverlayEffect。
        val subtitleEffects = mutableListOf<Effect>()
        val overlaysJson = request.optJSONArray("subtitleOverlays")
        if (overlaysJson != null && overlaysJson.length() > 0) {
            val overlays = mutableListOf<androidx.media3.effect.TextureOverlay>()
            for (i in 0 until overlaysJson.length()) {
                val ov = overlaysJson.getJSONObject(i)
                val base64 = ov.optString("pngBase64").substringAfter("base64,", ov.optString("pngBase64"))
                if (base64.isEmpty()) continue
                val bytes = Base64.decode(base64, Base64.DEFAULT)
                val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: continue
                val startUs = max(0L, ov.optLong("startMs", 0L)) * 1000L
                val endUs = max(startUs + 100_000L, ov.optLong("endMs", 1000L) * 1000L)
                val x = (ov.optDouble("x", 0.5) * 2.0 - 1.0).toFloat().coerceIn(-1f, 1f)
                val y = (1.0 - ov.optDouble("y", 0.85) * 2.0).toFloat().coerceIn(-1f, 1f)
                val settings = StaticOverlaySettings.Builder().setBackgroundFrameAnchor(x, y).build()
                overlays.add(TimedBitmapOverlay(bitmap, startUs, endUs, settings))
            }
            if (overlays.isNotEmpty()) subtitleEffects.add(OverlayEffect(overlays))
        }
        return Composition.Builder(sequences)
            .setEffects(Effects(emptyList(), subtitleEffects))
            .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
            .build()
    }

    private fun getJob(jobId: String): JSONObject {
        val job = jobs[jobId] ?: throw IllegalStateException("找不到导出任务")
        return job.json()
    }

    private fun cancelJob(jobId: String): JSONObject {
        val job = jobs[jobId] ?: return JSONObject().put("cancelled", false)
        job.cancelled = true
        job.status = "cancelled"
        job.message = "已取消"
        mainHandler.post {
            runCatching { job.transformer?.cancel() }
            job.tempOutput?.delete()
            VideoExportForegroundService.stop(context)
        }
        return JSONObject().put("cancelled", true)
    }

    /** 第一阶段真机性能基准测试：代理转码 + 抽帧 + 波形 + 1080p 合成 + 可选 4K 合成。 */
    private fun runBenchmark(request: JSONObject): JSONObject {
        val storageKey = request.getString("storageKey")
        val test4k = request.optBoolean("test4k", true)
        val probe = probeMedia(storageKey)
        val memBefore = readPssMb()
        val proxy = ensureProxy(JSONObject().put("storageKey", storageKey))
        val thumbs = extractThumbnails(JSONObject().put("storageKey", storageKey))
        val waveStarted = SystemClock.elapsedRealtime()
        val wave = extractWaveform(JSONObject().put("storageKey", storageKey))
        val waveElapsed = SystemClock.elapsedRealtime() - waveStarted
        val durationMs = min(15_000L, max(2_000L, probe.optLong("durationMs", 5_000L)))
        val export1080Ms = benchmarkExport(storageKey, 1920, 1080, 10_000_000, durationMs)
        val supports4k = supportsHardwareAvc4k()
        val export4kMs = if (test4k && supports4k) {
            runCatching { benchmarkExport(storageKey, 3840, 2160, 24_000_000, min(durationMs, 10_000L)) }.getOrElse { -1L }
        } else -1L
        val memPeak = max(memBefore, readPssMb())
        return JSONObject()
            .put("platform", "android")
            .put("probe", probe)
            .put("proxyElapsedMs", proxy.optLong("elapsedMs"))
            .put("proxyBytes", proxy.optLong("bytes"))
            .put("thumbnailCount", thumbs.getJSONArray("frames").length())
            .put("thumbnailElapsedMs", thumbs.optLong("elapsedMs"))
            .put("waveformPoints", wave.getJSONArray("peaks").length())
            .put("waveformElapsedMs", waveElapsed)
            .put("export1080pElapsedMs", export1080Ms)
            .put("export4kElapsedMs", export4kMs)
            .put("supports4k", supports4k)
            .put("memoryPssMb", memPeak)
            .put("cache", cacheUsage())
    }

    private fun benchmarkExport(storageKey: String, width: Int, height: Int, bitrate: Int, clipMs: Long): Long {
        val entry = media.find(NativeMedia.Target("media", storageKey)) ?: throw IllegalStateException("素材不存在")
        val temp = File(cacheRoot, "bench_${width}x${height}_${System.currentTimeMillis()}.mp4")
        val started = SystemClock.elapsedRealtime()
        try {
            val item = EditedMediaItem.Builder(
                MediaItem.Builder()
                    .setUri(Uri.fromFile(entry.file))
                    .setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setStartPositionMs(0L).setEndPositionMs(clipMs).build())
                    .build()
            ).setEffects(Effects(emptyList(), listOf(Presentation.createForWidthAndHeight(width, height, Presentation.LAYOUT_SCALE_TO_FIT)))).build()
            val comp = Composition.Builder(listOf(EditedMediaItemSequence(item)))
                .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
                .build()
            runTransformerSync(comp, temp, bitrate)
            return SystemClock.elapsedRealtime() - started
        } finally {
            temp.delete()
        }
    }

    private fun runTransformerSync(composition: Composition, output: File, videoBitrate: Int) {
        val latch = java.util.concurrent.CountDownLatch(1)
        var failure: Throwable? = null
        mainHandler.post {
            val encoderFactory = DefaultEncoderFactory.Builder(context)
                .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(videoBitrate).build())
                .build()
            val transformer = Transformer.Builder(context)
                .setVideoMimeType(MimeTypes.VIDEO_H264)
                .setAudioMimeType(MimeTypes.AUDIO_AAC)
                .setEncoderFactory(encoderFactory)
                .addListener(object : Transformer.Listener {
                    override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                        latch.countDown()
                    }
                    override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                        failure = exportException
                        latch.countDown()
                    }
                })
                .build()
            try {
                transformer.start(composition, output.absolutePath)
            } catch (error: Exception) {
                failure = error
                latch.countDown()
            }
        }
        latch.await()
        failure?.let {
            output.delete()
            throw IllegalStateException(it.message ?: "媒体转码失败", it)
        }
    }

    private fun cacheUsage(): JSONObject {
        val files = cacheRoot.listFiles()?.filter { it.isFile && !it.name.endsWith(".part") } ?: emptyList()
        val bytes = files.sumOf { it.length() }
        return JSONObject().put("files", files.size).put("bytes", bytes).put("limitBytes", MAX_CACHE_BYTES)
    }

    private fun clearCache(preserveJson: JSONArray?): JSONObject {
        val preserve = buildSet {
            if (preserveJson != null) {
                for (i in 0 until preserveJson.length()) add(preserveJson.optString(i))
            }
        }
        var removedFiles = 0
        var removedBytes = 0L
        cacheRoot.listFiles()?.forEach { file ->
            if (file.isFile && file.name !in preserve) {
                removedBytes += file.length()
                if (file.delete()) removedFiles++
            }
        }
        return JSONObject().put("files", removedFiles).put("bytes", removedBytes)
    }

    /** 2GB 本地剪辑缓存上限：超出时按最久未访问（LRU）自动淘汰非受保护文件。 */
    private fun enforceCacheBudget(preserve: Set<String>) {
        val files = cacheRoot.listFiles()?.filter { it.isFile && !it.name.endsWith(".part") }?.sortedBy { it.lastModified() } ?: return
        var total = files.sumOf { it.length() }
        for (file in files) {
            if (total <= MAX_CACHE_BYTES) break
            if (file.name in preserve) continue
            val size = file.length()
            if (file.delete()) total -= size
        }
    }

    private fun readPssMb(): Int {
        val info = Debug.MemoryInfo()
        Debug.getMemoryInfo(info)
        return (info.totalPss / 1024.0).roundToInt()
    }

    private fun sendReply(reply: JavaScriptReplyProxy, json: JSONObject) {
        mainHandler.post { runCatching { reply.postMessage(json.toString()) } }
    }

    private fun plainResponse(status: Int, reason: String, headers: Map<String, String> = emptyMap()) =
        WebResourceResponse("text/plain", "utf-8", status, reason, headers + mapOf("Cache-Control" to "no-store"), null)

    private fun parseRange(header: String, bytes: Long): LongRange? {
        val m = Regex("bytes=(\\d*)-(\\d*)").matchEntire(header)?.groupValues ?: return null
        if (bytes <= 0L) return null
        val start = m[1]
        val end = m[2]
        if (start.isEmpty()) {
            val suffix = end.toLongOrNull()?.takeIf { it > 0 } ?: return null
            return (bytes - minOf(bytes, suffix)) until bytes
        }
        val first = start.toLongOrNull() ?: return null
        val last = if (end.isEmpty()) bytes - 1 else minOf(end.toLongOrNull() ?: return null, bytes - 1)
        return if (last >= first) first..last else null
    }

    private fun openRange(file: File, offset: Long, length: Long): InputStream {
        if (offset == 0L && length == file.length()) return file.inputStream()
        val input = RandomAccessFile(file, "r")
        val end = offset + length
        return object : InputStream() {
            private var position = 0L
            override fun skip(count: Long): Long {
                val size = count.coerceIn(0L, end - position)
                input.seek(position + size)
                position += size
                return size
            }
            private fun remaining(): Long {
                if (position < offset) skip(offset - position)
                return end - position
            }
            override fun read(): Int = if (remaining() == 0L) -1 else input.read().also { if (it >= 0) position++ }
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (len == 0) return 0
                val size = minOf(remaining(), len.toLong()).toInt()
                if (size == 0) return -1
                return input.read(b, off, size).also { if (it > 0) position += it }
            }
            override fun close() = input.close()
        }
    }

    /** 按时间窗口显示透明 PNG 字幕贴图，超出时间段自动隐藏。 */
    private class TimedBitmapOverlay(
        private val bitmap: Bitmap,
        private val startUs: Long,
        private val endUs: Long,
        private val visibleSettings: StaticOverlaySettings,
    ) : BitmapOverlay() {
        private val hiddenSettings = StaticOverlaySettings.Builder().setAlphaScale(0f).build()
        override fun getBitmap(presentationTimeUs: Long): Bitmap = bitmap
        override fun getOverlaySettings(presentationTimeUs: Long): StaticOverlaySettings =
            if (presentationTimeUs in startUs..endUs) visibleSettings else hiddenSettings
    }

    /** 轻量 PCM 音频增益与淡入淡出处理器。 */
    private class GainFadeAudioProcessor(
        private val gain: Float,
        private val fadeInMs: Long,
        private val fadeOutMs: Long,
        private val durationMs: Long,
    ) : androidx.media3.common.audio.BaseAudioProcessor() {
        private var processedFrames = 0L
        private var sampleRate = 44100
        private var channels = 2

        override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
            if (inputAudioFormat.encoding != androidx.media3.common.C.ENCODING_PCM_16BIT) {
                throw AudioProcessor.UnhandledAudioFormatException(inputAudioFormat)
            }
            sampleRate = max(1, inputAudioFormat.sampleRate)
            channels = max(1, inputAudioFormat.channelCount)
            processedFrames = 0L
            return inputAudioFormat
        }

        override fun queueInput(inputBuffer: ByteBuffer) {
            val count = inputBuffer.remaining()
            if (count == 0) return
            val out = replaceOutputBuffer(count)
            val totalFrames = max(1L, durationMs * sampleRate / 1000L)
            val fadeInFrames = fadeInMs * sampleRate / 1000L
            val fadeOutFrames = fadeOutMs * sampleRate / 1000L
            while (inputBuffer.remaining() >= 2 * channels) {
                val fadeInFactor = if (fadeInFrames > 0L && processedFrames < fadeInFrames) processedFrames.toFloat() / fadeInFrames else 1f
                val remainingFrames = max(0L, totalFrames - processedFrames)
                val fadeOutFactor = if (fadeOutFrames > 0L && remainingFrames < fadeOutFrames) remainingFrames.toFloat() / fadeOutFrames else 1f
                val factor = gain * fadeInFactor * fadeOutFactor
                for (ch in 0 until channels) {
                    val sample = inputBuffer.short
                    val scaled = (sample * factor).roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
                    out.putShort(scaled)
                }
                processedFrames++
            }
            out.flip()
        }
    }

    companion object {
        const val PICK_NATIVE_MEDIA = 2005
        private const val DEFAULT_PROXY_LONG_SIDE = 720
        private const val DEFAULT_PROXY_FPS = 30
        private const val DEFAULT_PROXY_BITRATE = 2_500_000
        private const val MAX_CACHE_BYTES = 2L * 1024L * 1024L * 1024L
        private const val EXPORT_DISK_RESERVE_BYTES = 200L * 1024L * 1024L
        private val SAFE_CACHE_NAME = Regex("^[a-zA-Z0-9._-]{1,128}$")

        private fun makeEven(value: Int): Int = max(2, value and 1.inv())

        private fun fitLongSideEven(width: Int, height: Int, maxLongSide: Int): Pair<Int, Int> {
            val longSide = max(width, height)
            if (longSide <= maxLongSide) return makeEven(width) to makeEven(height)
            val scale = maxLongSide.toDouble() / longSide.toDouble()
            return makeEven((width * scale).roundToInt()) to makeEven((height * scale).roundToInt())
        }

        private fun safeKeyHash(input: String): String {
            val digest = java.security.MessageDigest.getInstance("SHA-256").digest(input.toByteArray())
            return digest.take(12).joinToString("") { "%02x".format(it) }
        }

        private fun formatMb(bytes: Long): String = "${max(1L, bytes / (1024L * 1024L))} MB"
    }
}
