export type CloudPhase = "idle" | "connecting" | "syncing" | "online" | "offline" | "unauthorized" | "expired" | "stale";

// Tink AES-GCM-HKDF Streaming，32 字节派生密钥、SHA-256、1 MiB 密文分块。
export const cloudCipherBlockBytes = 1024 * 1024;
export const cloudCipherHeaderBytes = 40;
export const cloudCipherTagBytes = 16;

export function cloudCipherBytes(plaintextBytes: number) {
    const payload = cloudCipherBlockBytes - cloudCipherTagBytes;
    const segments = Math.ceil((plaintextBytes + cloudCipherHeaderBytes) / payload);
    return cloudCipherHeaderBytes + plaintextBytes + segments * cloudCipherTagBytes;
}
