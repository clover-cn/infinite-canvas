package app.wanxiang.canvas.workshop

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.util.Base64
import android.util.Base64OutputStream
import java.io.File
import java.io.FilterInputStream
import java.io.OutputStream
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

private val responseHeaders = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff")
private val modelHeaders = setOf("accept", "content-type", "authorization", "api-key", "x-api-key", "x-goog-api-key",
    "anthropic-version", "anthropic-beta", "anthropic-dangerous-direct-browser-access", "x-dashscope-async")

private fun responseError(status: Int, reason: String, networkError: Boolean = false): WebResourceResponse {
    val headers = if (networkError) responseHeaders + ("X-Canvas-Native-Network-Error" to "1") else responseHeaders
    return WebResourceResponse("application/json", "utf-8", status, reason, headers, "{}".byteInputStream())
}

internal class NativeHttp(private val media: NativeMedia) {
    private sealed interface BodyPart {
        data class Text(val value: String) : BodyPart
        data class Media(val target: NativeMedia.Target, val base64: Boolean) : BodyPart
    }

    private class Ticket(val endpoint: URI, val method: String, val headers: Map<String, String>,
        val parts: List<BodyPart>, val destination: NativeMedia.Target?) {
        val started = AtomicBoolean(false)
        @Volatile var connection: HttpsURLConnection? = null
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
            val supported = endpoint.scheme == "https" && !endpoint.host.isNullOrEmpty() && endpoint.userInfo == null &&
                endpoint.fragment == null && when (purpose) {
                    "model" -> (method == "POST" || method == "GET" && parts.isEmpty()) && (destination == null || destination.collection == "media")
                    "download", "media" -> method == "GET" && headers.length() == 0 && parts.isEmpty() && (purpose == "media") == (destination != null)
                    "object-upload" -> method == "PUT" && destination == null && (parts.singleOrNull() as? BodyPart.Media)?.base64 == false
                    else -> false
                }
            if (!supported) false else {
                val acceptedHeaders = mutableMapOf<String, String>()
                for (index in 0 until headers.length()) {
                    val field = headers.getJSONArray(index)
                    val name = field.getString(0)
                    if (if (purpose == "object-upload") name == "content-type" else name in modelHeaders) acceptedHeaders[name] = field.getString(1)
                }
                tickets.putIfAbsent(id, Ticket(endpoint, method, acceptedHeaders, parts, destination)) == null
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

    fun load(request: WebResourceRequest, id: String): WebResourceResponse {
        if (request.isForMainFrame || request.method != "GET") return responseError(405, "Method Not Allowed")
        val ticket = tickets[id] ?: return responseError(404, "Not Found")
        if (!ticket.started.compareAndSet(false, true)) return responseError(404, "Not Found")

        try {
            val connection = ticket.endpoint.toURL().openConnection() as HttpsURLConnection
            ticket.connection = connection
            if (tickets[id] !== ticket) {
                connection.disconnect()
                return responseError(404, "Not Found")
            }
            connection.requestMethod = ticket.method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            ticket.headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
            if (ticket.parts.isNotEmpty()) writeBody(connection, ticket.parts)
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
                    connection.inputStream.use { input -> temp.outputStream().use { input.copyTo(it) } }
                    check(tickets[id] === ticket)
                    val row = media.commit(ticket.destination, temp, ticket.destination.key, contentType)
                    val json = row.json().toString()
                    return WebResourceResponse("application/json", "utf-8", 200, "OK", responseHeaders + ("X-Canvas-Native-Stored" to "1"), json.byteInputStream())
                } finally {
                    temp.delete()
                    cancel(id)
                }
            }
            val encoding = contentType.substringAfter("charset=", "").takeIf { it.isNotEmpty() }
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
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
            return WebResourceResponse(mimeType, encoding, status, if (status < 300) "OK" else "Upstream Error", responseHeaders, body)
        } catch (_: Exception) {
            cancel(id)
            return responseError(502, "Bad Gateway", networkError = true)
        }
    }
}
