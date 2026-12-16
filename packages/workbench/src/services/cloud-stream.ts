import { cloudCipherBlockBytes, cloudCipherBytes, cloudCipherHeaderBytes, cloudCipherTagBytes } from "@infinite-canvas/shared/cloud-sync";
import type { LanSyncCollection } from "@infinite-canvas/shared/lan-sync";

export async function temporaryFile<T>(write: (output: FileSystemWritableFileStream) => Promise<void>, read: (file: File) => Promise<T>) {
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle("cloud-sync-transfer", { create: true });
    const name = crypto.randomUUID();
    try {
        const handle = await directory.getFileHandle(name, { create: true });
        const output = await handle.createWritable();
        try {
            await write(output);
            await output.close();
        } catch (error) {
            await output.abort().catch(() => {});
            throw error;
        }
        return await read(await handle.getFile());
    } finally {
        await directory.removeEntry(name).catch(() => {});
    }
}

async function cryptFile(source: Blob, bytes: number, secret: Uint8Array<ArrayBuffer>, context: string, encrypt: boolean,
    signal: AbortSignal, file: FileSystemWritableFileStream) {
    const expected = cloudCipherBytes(bytes);
    if (source.size !== (encrypt ? bytes : expected)) throw new Error("云素材大小不符。");
    const header = encrypt ? crypto.getRandomValues(new Uint8Array(cloudCipherHeaderBytes))
        : new Uint8Array(await source.slice(0, cloudCipherHeaderBytes).arrayBuffer());
    if (encrypt) {
        header[0] = cloudCipherHeaderBytes;
        await file.write(header);
    } else if (header[0] !== cloudCipherHeaderBytes) throw new Error("云素材加密格式无效。");
    const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: header.subarray(1, 33),
        info: new TextEncoder().encode(context) }, base, { name: "AES-GCM", length: 256 }, false, [encrypt ? "encrypt" : "decrypt"]);
    const nonce = new Uint8Array(12);
    nonce.set(header.subarray(33));
    const segment = new DataView(nonce.buffer);
    let offset = encrypt ? 0 : cloudCipherHeaderBytes;
    let left = bytes;
    for (let index = 0; ; index++) {
        signal.throwIfAborted();
        const size = Math.min(left, cloudCipherBlockBytes - cloudCipherTagBytes - (index === 0 ? cloudCipherHeaderBytes : 0));
        const input = size + (encrypt ? 0 : cloudCipherTagBytes);
        const chunk = await source.slice(offset, offset + input).arrayBuffer();
        offset += input;
        left -= size;
        segment.setUint32(7, index);
        nonce[11] = left === 0 ? 1 : 0;
        const data = await crypto.subtle[encrypt ? "encrypt" : "decrypt"]({ name: "AES-GCM", iv: nonce }, key, chunk);
        await file.write(data);
        if (left === 0) break;
    }
}

export function uploadCloudFile(url: string, plain: Blob, key: Uint8Array<ArrayBuffer>, context: string, signal: AbortSignal) {
    return temporaryFile((out) => cryptFile(plain, plain.size, key, context, true, signal, out), async (file) => {
        const response = await fetch(url, { method: "PUT", headers: { "If-None-Match": "*" }, body: file, signal, credentials: "omit", redirect: "error" });
        await response.body?.cancel();
        if (!response.ok && response.status !== 412) throw new Error("云素材上传失败。");
    });
}

export async function downloadCloudFile(url: string, bytes: number, mime: string, key: Uint8Array<ArrayBuffer>, context: string,
    sourceCollection: LanSyncCollection, signal: AbortSignal, install: (file: Blob) => Promise<unknown>) {
    const expectedBytes = cloudCipherBytes(bytes);
    const started = performance.now();
    let requestId: string | undefined;
    let status: number | undefined;
    let receivedBytes = 0;
    let stage = "准备临时文件";
    const diagnostics = () => ({ requestId, sourceCollection, status, receivedBytes, expectedBytes, stage, durationMs: Math.round(performance.now() - started) });
    try {
        await temporaryFile(async (out) => {
            stage = "等待下载响应";
            const response = await fetch(url, { signal, credentials: "omit", redirect: "error" });
            status = response.status;
            const id = response.headers.get("x-request-id");
            if (id && /^[0-9a-f-]{36}$/i.test(id)) requestId = id;
            if (!response.ok || !response.body) throw new Error("云素材下载失败。");
            stage = "读取响应正文";
            console.debug("[云端同步] 已收到素材响应", diagnostics());
            const reader = response.body.getReader();
            try {
                for (;;) {
                    stage = "读取响应正文";
                    const { done, value } = await reader.read();
                    if (done) break;
                    receivedBytes += value.byteLength;
                    if (receivedBytes > expectedBytes) throw new Error("云素材大小不符。");
                    stage = "写入临时文件";
                    await out.write(value);
                }
                if (receivedBytes !== expectedBytes) throw new Error("云素材下载不完整。");
            } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
            }
            stage = "写入临时文件";
        }, (encrypted) => {
            stage = "校验和解密";
            return temporaryFile((out) => cryptFile(encrypted, bytes, key, context, false, signal, out), async (file) => {
                stage = "保存本机素材";
                // Web 存储需要独立的 Blob。临时文件删除后，基于它的 slice 不能继续读取。
                const detached = await new Response(file.stream(), { headers: { "Content-Type": mime } }).blob();
                signal.throwIfAborted();
                await install(detached);
            });
        });
        stage = "已保存";
        console.debug("[云端同步] 素材下载完成", diagnostics());
    } catch (error) {
        if (!signal.aborted) console.warn("[云端同步] 素材下载失败", diagnostics());
        throw error;
    }
}
