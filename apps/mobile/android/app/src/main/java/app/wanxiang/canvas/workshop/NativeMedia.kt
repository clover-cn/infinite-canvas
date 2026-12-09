package app.wanxiang.canvas.workshop

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal class NativeMedia(context: Context) : SQLiteOpenHelper(context, "canvas-media.db", null, 1) {
    private val directory = File(context.filesDir, "canvas-media").apply {
        check(isDirectory || mkdirs())
    }
    data class Target(val collection: String, val key: String) {
        init { require(collection in listOf("images", "media") && key.isNotEmpty()) }
    }
    data class Entry(val key: String, val name: String, val mimeType: String, val bytes: Long, val file: File) {
        fun json() = JSONObject().put("key", key).put("name", name).put("mimeType", mimeType).put("bytes", bytes)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE media (collection TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, file TEXT NOT NULL, PRIMARY KEY (collection, key))")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    override fun onOpen(db: SQLiteDatabase) {
        super.onOpen(db)
        db.rawQuery("SELECT file FROM media WHERE substr(key, 1, ?) = ?",
            arrayOf(temporaryReferencePrefix.length.toString(), temporaryReferencePrefix)).use { cursor ->
            while (cursor.moveToNext()) File(directory, cursor.getString(0)).delete()
        }
        db.execSQL("DELETE FROM media WHERE substr(key, 1, ?) = ?", arrayOf(temporaryReferencePrefix.length, temporaryReferencePrefix))
        directory.listFiles { file -> file.name.startsWith("media-") && file.name.endsWith(".part") }?.forEach { it.delete() }
    }

    fun temporary(): File {
        // 先打开索引并清理上次退出时留下的临时文件。
        writableDatabase
        return File.createTempFile("media-", ".part", directory)
    }

    @Synchronized
    fun commit(target: Target, temp: File, name: String, type: String): Entry {
        find(target)?.let { return it }
        val destination = File(directory, UUID.randomUUID().toString())
        check(temp.renameTo(destination))
        val safeType = type.substringBefore(';').lowercase()
            .takeIf { it.matches(Regex("(image|audio|video)/[a-z0-9.+_-]+")) } ?: "application/octet-stream"
        val row = Entry(target.key, name.ifBlank { target.key }, safeType, destination.length(), destination)
        try {
            writableDatabase.execSQL("INSERT OR REPLACE INTO media VALUES (?, ?, ?, ?, ?, ?)",
                arrayOf(target.collection, target.key, row.name, row.mimeType, row.bytes, destination.name))
            return row
        } catch (error: Exception) {
            destination.delete()
            throw error
        }
    }

    fun find(target: Target): Entry? = rows(target.collection, target.key).firstOrNull()

    private fun rows(collection: String, key: String? = null): List<Entry> {
        val where = if (key == null) "collection = ?" else "collection = ? AND key = ?"
        val args = if (key == null) arrayOf(collection) else arrayOf(collection, key)
        return readableDatabase.query("media", arrayOf("key", "name", "mime", "bytes", "file"), where, args, null, null, null).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    val file = File(directory, cursor.getString(4))
                    val rowKey = cursor.getString(0)
                    if (file.isFile && (key != null || !rowKey.startsWith(temporaryReferencePrefix))) {
                        add(Entry(rowKey, cursor.getString(1), cursor.getString(2), cursor.getLong(3), file))
                    }
                }
            }
        }
    }

    @Synchronized
    private fun remove(collection: String, key: String?) {
        val selected = rows(collection, key)
        if (key == null) writableDatabase.delete("media", "collection = ? AND substr(key, 1, ?) <> ?",
            arrayOf(collection, temporaryReferencePrefix.length.toString(), temporaryReferencePrefix))
        else writableDatabase.delete("media", "collection = ? AND key = ?", arrayOf(collection, key))
        selected.forEach { it.file.delete() }
    }

    fun handle(request: WebResourceRequest): WebResourceResponse {
        if (request.isForMainFrame) return respond(404, "Not Found")
        val parts = request.url.pathSegments.drop(2)
        val collection = parts.firstOrNull()
        if (collection != "images" && collection != "media" || parts.size > 3) return respond(404, "Not Found")
        val key = parts.getOrNull(1)
        return try {
            if (request.method == "DELETE" && parts.size <= 2) {
                remove(collection, key)
                return respond(204, "No Content")
            }
            if (request.method != "GET" && request.method != "HEAD") return respond(405, "Method Not Allowed")
            if (key == null) return json(JSONArray(rows(collection).map { it.json() }).toString())
            val row = find(Target(collection, key)) ?: return respond(404, "Not Found")
            if (parts.size == 3) return if (parts[2] == "info") json(row.json().toString()) else respond(404, "Not Found")
            val range = request.requestHeaders.entries.firstOrNull { it.key.equals("Range", true) }?.value
            val bounds = range?.let { parseRange(it, row.bytes) }
            if (range != null && bounds == null) return respond(416, "Range Not Satisfiable", headers = mapOf("Content-Range" to "bytes */${row.bytes}"))
            val offset = bounds?.first ?: 0L
            val length = bounds?.let { it.last - it.first + 1 } ?: row.bytes
            val headers = mutableMapOf("Accept-Ranges" to "bytes", "Content-Length" to length.toString())
            if (bounds != null) headers["Content-Range"] = "bytes ${bounds.first}-${bounds.last}/${row.bytes}"
            val body = if (request.method == "HEAD") null else openRange(row.file, offset, length)
            respond(if (bounds == null) 200 else 206, if (bounds == null) "OK" else "Partial Content", row.mimeType, body, headers)
        } catch (_: Exception) {
            respond(500, "Storage Error")
        }
    }

    private fun json(text: String) = respond(200, "OK", "application/json", text.byteInputStream())

    private fun respond(status: Int, reason: String, mime: String = "text/plain", body: InputStream? = null, headers: Map<String, String> = emptyMap()) =
        WebResourceResponse(mime, if (mime == "application/json") "utf-8" else null, status, reason,
            headers + mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff", "Content-Security-Policy" to "sandbox"), body)

    private fun parseRange(header: String, bytes: Long): LongRange? {
        val values = Regex("bytes=(\\d*)-(\\d*)").matchEntire(header)?.groupValues ?: return null
        if (bytes == 0L) return null
        val start = values[1]
        val end = values[2]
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

            // WebView 先从完整文件的起点按请求 Range 调用 skip；不要在交给它之前就 seek(offset)。
            override fun skip(count: Long): Long {
                val size = count.coerceIn(0L, end - position)
                input.seek(position + size)
                position += size
                return size
            }
            override fun available(): Int {
                val remaining = end - position
                // available() 只能返回 Int。不要将 >2GiB 的文件谎报为较小的文件。
                return if (remaining > Int.MAX_VALUE) 0 else remaining.toInt()
            }
            private fun remaining(): Long {
                // 直接从返回流读的内核也要从正确的首字节开始。
                if (position < offset) skip(offset - position)
                return end - position
            }
            override fun read(): Int {
                if (remaining() == 0L) return -1
                return input.read().also { if (it >= 0) position++ }
            }
            override fun read(bytes: ByteArray, start: Int, count: Int): Int {
                if (count == 0) return 0
                val size = minOf(remaining(), count.toLong()).toInt()
                if (size == 0) return -1
                return input.read(bytes, start, size).also { if (it > 0) position += it }
            }
            override fun close() = input.close()
        }
    }

    companion object {
        private const val temporaryReferencePrefix = "__native_request_ref__:"
        private var instance: NativeMedia? = null

        @Synchronized
        fun get(context: Context): NativeMedia = instance ?: NativeMedia(context.applicationContext).also { instance = it }
    }
}
