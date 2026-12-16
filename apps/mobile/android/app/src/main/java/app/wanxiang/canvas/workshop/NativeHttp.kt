package app.wanxiang.canvas.workshop

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.util.Base64
import android.util.Base64OutputStream
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.URI
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import org.json.JSONObject

private val responseHeaders = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff")
private val modelHeaders = setOf("accept", "content-type", "authorization", "x-canvas-request-id", "api-key", "x-api-key", "x-goog-api-key",
    "anthropic-version", "anthropic-beta", "anthropic-dangerous-direct-browser-access", "x-dashscope-async")
private val syncHeaders = setOf("authorization", "content-type", "x-canvas-client-id")
private val cloudSyncHeaders = setOf("authorization", "content-type", "x-canvas-epoch", "x-canvas-reset-generation")
private val recordPagePath = Regex("/v1/sync/workspaces/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/records/page$")
private val recordPageQuery = Regex("after=[0-9a-f]{64}")
private const val syncEventsPath = "/api/lan/sync/events"

private fun validCloudSyncQuery(endpoint: URI, method: String): Boolean {
    val query = endpoint.rawQuery ?: return true
    // 兼容云服务部署子路径，仅允许记录清单携带单个原始游标。
    return method == "GET" && endpoint.normalize() == endpoint && endpoint.rawPath == endpoint.path &&
        recordPagePath.containsMatchIn(endpoint.rawPath) && recordPageQuery.matches(query)
}

private fun localSyncEndpoint(endpoint: URI, capture: Boolean): Boolean {
    val parts = endpoint.host?.split('.')?.map { it.toIntOrNull() ?: -1 } ?: return false
    return parts.size == 4 && parts.all { it in 0..255 } && endpoint.rawPath.startsWith(if (capture) "/api/lan/capture/" else "/api/lan/sync/") && endpoint.rawPath == endpoint.path &&
        endpoint.normalize() == endpoint && (parts[0] == 10 || parts[0] == 172 && parts[1] in 16..31 || parts[0] == 192 && parts[1] == 168)
}

private class SyncFingerprintException : CertificateException()

/** 配对与后续同步均校验主机证书的有效期和指纹。 */
private fun pinnedTls(fingerprint: String): SSLContext {
    val expected = fingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    val trust = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) { throw CertificateException() }
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
            val leaf = chain.firstOrNull() ?: throw CertificateException()
            if (!MessageDigest.isEqual(expected, MessageDigest.getInstance("SHA-256").digest(leaf.encoded))) throw SyncFingerprintException()
            leaf.checkValidity()
        }
    }
    return SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
}

private fun syncNetworkError(error: Exception): String {
    for (cause in generateSequence<Throwable>(error) { it.cause }) {
        when (cause) {
            is CertificateNotYetValidException, is CertificateExpiredException -> return "lan-certificate-time"
            is SyncFingerprintException -> return "lan-certificate-fingerprint"
            is ConnectException, is NoRouteToHostException, is SocketTimeoutException -> return "lan-connection"
        }
    }
    return "1"
}

private fun responseError(status: Int, reason: String, networkError: String? = null): WebResourceResponse {
    val headers = if (networkError != null) responseHeaders + ("X-Canvas-Native-Network-Error" to networkError) else responseHeaders
    return WebResourceResponse("application/json", "utf-8", status, reason, headers, "{}".byteInputStream())
}

internal class NativeHttp(private val media: NativeMedia) {
    private sealed interface BodyPart {
        data class Text(val value: String) : BodyPart
        data class Media(val target: NativeMedia.Target, val base64: Boolean) : BodyPart
    }

    private class Ticket(val endpoint: URI, val method: String, val headers: Map<String, String>,
        val parts: List<BodyPart>, val destination: NativeMedia.Target?, val fingerprint: String?, val cipher: CloudCipher?,
        val cloudSync: Boolean) {
        val started = AtomicBoolean(false)
        val readingEvents = AtomicBoolean(false)
        @Volatile var connection: HttpsURLConnection? = null
        @Volatile var eventStream: InputStream? = null
    }

    private val tickets = ConcurrentHashMap<String, Ticket>()

    fun control(payload: String): String {
        val message = try { JSONObject(payload) } catch (_: Exception) { return "" }
        val id = message.optString("id")
        if (!id.matches(Regex("[0-9a-f-]{36}"))) return ""
        if (!message.has("url")) {
            cancel(id)
            return ""
        }
        val accepted = try {
            val endpoint = URI(message.getString("url"))
            val purpose = message.getString("purpose")
            val method = message.getString("method")
            val body = if (message.isNull("body")) null else message.getString("body")
            val destination = message.optJSONObject("destination")?.let(::parseTarget)
            val parts = message.optJSONArray("parts")?.let { list ->
                require(body == null)
                List(list.length()) { index ->
                    val part = list.getJSONObject(index)
                    if (part.has("file")) BodyPart.Media(parseTarget(part.getJSONObject("file")), part.optBoolean("base64"))
                    else BodyPart.Text(part.getString("text"))
                }
            } ?: body?.let { listOf(BodyPart.Text(it)) }.orEmpty()
            val headers = message.getJSONArray("headers")
            val fingerprint = message.optString("lanFingerprint").takeIf { (purpose == "lan-sync" || purpose == "lan-capture") && it.matches(Regex("[0-9a-f]{64}")) }
            val cipher = message.optJSONObject("cloudCipher")?.let(::CloudCipher)
            require(cipher == null || purpose == "cloud-asset")
            val supported = endpoint.scheme == "https" && !endpoint.host.isNullOrEmpty() && endpoint.userInfo == null &&
                endpoint.fragment == null && when (purpose) {
                    "model" -> (method == "POST" || method == "GET" && parts.isEmpty()) && (destination == null || destination.collection == "media")
                    "download", "media" -> method == "GET" && headers.length() == 0 && parts.isEmpty() && (purpose == "media") == (destination != null)
                    "object-upload" -> method == "PUT" && destination == null && (parts.singleOrNull() as? BodyPart.Media)?.base64 == false
                    "usage" -> method == "POST" && destination == null && body != null && endpoint.rawPath.endsWith("/v1/usage")
                    "feedback" -> method == "POST" && destination == null && body != null && endpoint.rawPath.endsWith("/v1/feedback")
                    "cloud-sync" -> endpoint.rawPath.contains("/v1/sync/") && validCloudSyncQuery(endpoint, method) && destination == null &&
                        parts.none { it is BodyPart.Media } && method in setOf("GET", "POST", "PUT", "DELETE") && (method != "GET" && method != "DELETE" || parts.isEmpty())
                    "cloud-asset" -> cipher != null &&
                        (endpoint.rawQuery?.contains("X-Amz-Signature=") == true ||
                            endpoint.rawPath.contains("/v1/sync/objects/") && endpoint.rawQuery?.contains("sig=") == true) &&
                        headers.length() == 0 && body == null &&
                        (method == "PUT" && destination == null && (parts.singleOrNull() as? BodyPart.Media)?.base64 == false ||
                            method == "GET" && destination != null && parts.isEmpty())
                    "lan-sync", "lan-capture" -> fingerprint != null && localSyncEndpoint(endpoint, purpose == "lan-capture") && when (method) {
                        "GET" -> parts.isEmpty() && (destination == null || endpoint.path.startsWith("/api/lan/sync/media/"))
                        "HEAD" -> parts.isEmpty() && destination == null
                        "PUT", "POST" -> destination == null
                        else -> false
                    }
                    else -> false
                }
            if (!supported) false else {
                val acceptedHeaders = mutableMapOf<String, String>()
                for (index in 0 until headers.length()) {
                    val field = headers.getJSONArray(index)
                    val name = field.getString(0)
                    val allow = when (purpose) {
                        "object-upload", "usage", "feedback" -> name == "content-type"
                        "lan-sync", "lan-capture" -> name in syncHeaders
                        "cloud-sync" -> name in cloudSyncHeaders
                        else -> name in modelHeaders
                    }
                    if (allow && name == "x-canvas-reset-generation") {
                        val value = field.get(1) as String
                        val generation = value.toInt()
                        require(name !in acceptedHeaders && generation >= 0 && generation.toString() == value)
                    }
                    if (allow) acceptedHeaders[name] = field.getString(1)
                }
                tickets.putIfAbsent(id, Ticket(endpoint, method, acceptedHeaders, parts, destination, fingerprint, cipher, purpose == "cloud-sync")) == null
            }
        } catch (_: Exception) { false }
        return "$id:${if (accepted) "ok" else "rejected"}"
    }

    private fun cancel(id: String) {
        tickets.remove(id)?.connection?.disconnect()
    }

    fun close() = tickets.keys.forEach(::cancel)

    private fun parseTarget(data: JSONObject) = NativeMedia.Target(data.getString("collection"), data.getString("key"))

    private fun writeBody(connection: HttpsURLConnection, parts: List<BodyPart>) {
        val files = parts.filterIsInstance<BodyPart.Media>().associateWith { checkNotNull(media.find(it.target)) }
        val size = parts.sumOf {
            when (it) {
                is BodyPart.Text -> it.value.toByteArray(Charsets.UTF_8).size.toLong()
                is BodyPart.Media -> files.getValue(it).bytes.let { length -> if (it.base64) (length + 2) / 3 * 4 else length }
            }
        }
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(size)
        connection.outputStream.use { output ->
            for (part in parts) when (part) {
                is BodyPart.Text -> output.write(part.value.toByteArray(Charsets.UTF_8))
                is BodyPart.Media -> {
                    files.getValue(part).file.inputStream().use { input ->
                        if (part.base64) Base64OutputStream(output, Base64.NO_WRAP or Base64.NO_CLOSE).use { input.copyTo(it) }
                        else input.copyTo(output)
                    }
                }
            }
        }
    }

    private fun readEvents(id: String, ticket: Ticket): WebResourceResponse {
        val stream = ticket.eventStream ?: return responseError(404, "Not Found")
        // 让 WebView 按次读完有限响应，等待下一段事件时仍可处理其他请求。
        val body = object : InputStream() {
            private val chunk by lazy(LazyThreadSafetyMode.NONE) {
                if (!ticket.readingEvents.compareAndSet(false, true)) throw IOException("事件流正在读取")
                try {
                    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                    val size = stream.read(buffer)
                    if (size < 0) cancel(id)
                    ByteArrayInputStream(buffer, 0, size.coerceAtLeast(0))
                } catch (error: IOException) {
                    cancel(id)
                    throw error
                } finally {
                    ticket.readingEvents.set(false)
                }
            }

            override fun read(): Int = chunk.read()
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int = chunk.read(buffer, offset, length)
        }
        return WebResourceResponse("application/octet-stream", null, 200, "OK", responseHeaders, body)
    }

    fun load(request: WebResourceRequest, path: String): WebResourceResponse {
        if (request.isForMainFrame || request.method != "GET") return responseError(405, "Method Not Allowed")
        val id = path.removeSuffix("/read")
        val ticket = tickets[id] ?: return responseError(404, "Not Found")
        if (id != path) return readEvents(id, ticket)
        if (!ticket.started.compareAndSet(false, true)) return responseError(404, "Not Found")

        try {
            val url = ticket.endpoint.toURL()
            val connection = (if (ticket.fingerprint != null) url.openConnection(Proxy.NO_PROXY) else url.openConnection()) as HttpsURLConnection
            if (ticket.fingerprint != null) connection.sslSocketFactory = pinnedTls(ticket.fingerprint).socketFactory
            ticket.connection = connection
            if (tickets[id] !== ticket) {
                connection.disconnect()
                return responseError(404, "Not Found")
            }
            connection.requestMethod = ticket.method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            ticket.headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
            val cipher = ticket.cipher
            if (cipher != null && ticket.method == "PUT") {
                val part = ticket.parts.single() as BodyPart.Media
                val mediaFile = checkNotNull(media.find(part.target))
                require(mediaFile.bytes == cipher.bytes)
                connection.setRequestProperty("If-None-Match", "*")
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(cipher.encryptedBytes)
                mediaFile.file.inputStream().use { input ->
                    connection.outputStream.use { cipher.copy(input, it, true) { tickets[id] === ticket } }
                }
            } else if (ticket.parts.isNotEmpty()) writeBody(connection, ticket.parts)
            val status = connection.responseCode
            if (status !in 200..299 && status !in 400..599) {
                cancel(id)
                return responseError(502, "Bad Gateway")
            }
            val contentType = connection.contentType ?: "application/octet-stream"
            val mimeType = contentType.substringBefore(';')
            if (ticket.destination != null && status in 200..299 && status != 204 && status != 205 &&
                (mimeType.startsWith("image/") || mimeType.startsWith("video/") || mimeType.startsWith("audio/") || mimeType == "application/octet-stream")) {
                val temp = media.temporary()
                try {
                    connection.inputStream.use { input -> temp.outputStream().use { output ->
                        if (cipher == null) input.copyTo(output) else cipher.copy(input, output, false) { tickets[id] === ticket }
                    } }
                    // 同键素材会被复用，不能将空响应或媒体片段当作完整原件。云密文另有逐块校验。
                    if (cipher == null) {
                        val bytes = temp.length()
                        val encoding = connection.contentEncoding?.trim()
                        val identity = encoding.isNullOrEmpty() || encoding.equals("identity", true)
                        val length = if (identity) connection.getHeaderField("Content-Length")?.trim()?.toLong() else null
                        check(bytes > 0 && (length == null || length == bytes))
                        if (status == 206) check(identity && connection.getHeaderField("Content-Range")?.trim()
                            .equals("bytes 0-${bytes - 1}/$bytes", true))
                    }
                    check(tickets[id] === ticket)
                    val row = media.commit(ticket.destination, temp, ticket.destination.key, cipher?.mime ?: contentType)
                    val json = row.json().toString()
                    return WebResourceResponse("application/json", "utf-8", 200, "OK", responseHeaders + ("X-Canvas-Native-Stored" to "1"), json.byteInputStream())
                } finally {
                    temp.delete()
                    cancel(id)
                }
            }
            val encoding = contentType.substringAfter("charset=", "").takeIf { it.isNotEmpty() }
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val isSyncEvents = ticket.method == "GET" && (ticket.fingerprint != null && (ticket.endpoint.rawPath == syncEventsPath || ticket.endpoint.rawPath == "/api/lan/capture/events") ||
                ticket.endpoint.rawPath.contains("/v1/sync/") && ticket.endpoint.rawPath.endsWith("/events"))
            if (isSyncEvents && status == 200 && mimeType == "text/event-stream" && stream != null) {
                ticket.eventStream = stream
                return WebResourceResponse(mimeType, encoding, status, "OK",
                    responseHeaders + ("X-Canvas-Native-Stream" to "1"), "".byteInputStream())
            }
            val retryAfter = if (ticket.cloudSync && status == 429) connection.getHeaderField("Retry-After")?.takeIf {
                val seconds = it.toIntOrNull()
                seconds != null && seconds in 1..(Int.MAX_VALUE / 1000) && seconds.toString() == it
            } else null
            val headers = if (retryAfter == null) responseHeaders else responseHeaders + ("Retry-After" to retryAfter)
            val body = if (stream == null || status == 204 || status == 205) {
                cancel(id)
                null
            } else object : FilterInputStream(stream) {
                override fun close() {
                    try {
                        super.close()
                    } finally {
                        cancel(id)
                    }
                }
            }
            return WebResourceResponse(mimeType, encoding, status, if (status < 300) "OK" else "Upstream Error", headers, body)
        } catch (error: Exception) {
            cancel(id)
            return responseError(502, "Bad Gateway", if (ticket.fingerprint != null) syncNetworkError(error) else "1")
        }
    }
}
