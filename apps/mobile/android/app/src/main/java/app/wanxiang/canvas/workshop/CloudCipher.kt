package app.wanxiang.canvas.workshop

import java.io.DataInputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

internal class CloudCipher(value: JSONObject) {
    private val secret = value.getString("secret").also { require(it.matches(hex)) }
        .chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private val context = value.getString("context").also { require(it.matches(hex)) }
    val bytes = value.getLong("bytes").also { require(it in 0..9007199254740991L) }
    val mime = value.getString("mime").also { require(it.matches(Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+"))) }
    val encryptedBytes: Long get() = headerBytes + bytes + ((bytes + headerBytes + payloadBytes - 1) / payloadBytes) * tagBytes

    fun copy(raw: InputStream, output: OutputStream, encrypt: Boolean, active: () -> Boolean) {
        val input = DataInputStream(raw)
        val header = ByteArray(headerBytes)
        if (encrypt) {
            SecureRandom().nextBytes(header)
            header[0] = headerBytes.toByte()
            output.write(header)
        } else {
            input.readFully(header)
            require(header[0].toInt() == headerBytes)
        }
        // SHA-256 的 HKDF 输出只需要第一个扩展块。
        val hmac = Mac.getInstance("HmacSHA256")
        hmac.init(SecretKeySpec(header.copyOfRange(1, 33), "HmacSHA256"))
        val extracted = hmac.doFinal(secret)
        hmac.init(SecretKeySpec(extracted, "HmacSHA256"))
        hmac.update(context.toByteArray(Charsets.UTF_8))
        val key = SecretKeySpec(hmac.doFinal(byteArrayOf(1)), "AES")
        val iv = header.copyOfRange(33, 40).copyOf(12)
        val counter = ByteBuffer.wrap(iv)
        var left = bytes
        var index = 0
        do {
            check(active())
            val size = minOf(left, (payloadBytes - if (index == 0) headerBytes else 0).toLong()).toInt()
            val chunk = ByteArray(size + if (encrypt) 0 else tagBytes)
            input.readFully(chunk)
            left -= size
            counter.putInt(7, index++)
            iv[11] = if (left == 0L) 1 else 0
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(if (encrypt) Cipher.ENCRYPT_MODE else Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            output.write(cipher.doFinal(chunk))
        } while (left != 0L)
        require(input.read() == -1)
    }

    companion object {
        private val hex = Regex("[a-f0-9]{64}")
        private const val headerBytes = 40
        private const val tagBytes = 16
        private const val payloadBytes = 1024 * 1024 - tagBytes
    }
}
