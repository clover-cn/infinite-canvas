import { cloudCipherBlockBytes, cloudCipherBytes, cloudCipherHeaderBytes, cloudCipherTagBytes } from "@infinite-canvas/shared/cloud-sync";

async function temporaryFile<T>(write: (output: FileSystemWritableFileStream) => Promise<void>, read: (file: File) => Promise<T>) {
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

export function downloadCloudFile(url: string, bytes: number, mime: string, key: Uint8Array<ArrayBuffer>, context: string,
    signal: AbortSignal, install: (file: Blob) => Promise<unknown>) {
    return temporaryFile(async (out) => {
        const response = await fetch(url, { signal, credentials: "omit", redirect: "error" });
        if (!response.ok || !response.body) throw new Error("云素材下载失败。");
        const reader = response.body.getReader();
        let size = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > cloudCipherBytes(bytes)) throw new Error("云素材大小不符。");
                await out.write(value);
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
    }, (encrypted) => temporaryFile((out) => cryptFile(encrypted, bytes, key, context, false, signal, out), async (file) => {
        // Web 存储需要独立的 Blob。临时文件删除后，基于它的 slice 不能继续读取。
        const detached = await new Response(file.stream(), { headers: { "Content-Type": mime } }).blob();
        signal.throwIfAborted();
        return install(detached);
    }));
}
