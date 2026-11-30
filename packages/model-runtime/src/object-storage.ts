import { AwsClient } from "aws4fetch";
import ipaddr from "ipaddr.js";
import mime from "mime/lite";
import { nanoid } from "nanoid";
import type { ObjectStorageConfig } from "@infinite-canvas/shared/object-storage";

/**
 * 公网域名的可达性由存储服务保证；本地地址和非公网 IP 需要转存。
 */
export function isPublicMediaUrl(source: string) {
    if (!URL.canParse(source)) return false;
    const url = new URL(source);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (ipaddr.isValid(host)) return ipaddr.process(host).range() === "unicast";
    return host.includes(".") && !/(^|\.)(localhost|local|localdomain|internal|lan|test|invalid)\.?$/.test(host);
}

function validateStorage(storage: ObjectStorageConfig) {
    if (!storage.endpoint || !storage.region || !storage.bucket || !storage.accessKeyId || !storage.secretAccessKey || !storage.publicBaseUrl) {
        throw new Error("SCRIPT_STORAGE_REQUIRED");
    }
    if (!isPublicMediaUrl(storage.publicBaseUrl)) throw new Error("SCRIPT_STORAGE_PUBLIC_URL_REQUIRED");
    if (!URL.canParse(storage.endpoint) || !["http:", "https:"].includes(new URL(storage.endpoint).protocol)) {
        throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
    }
}

function uploadTarget(storage: ObjectStorageConfig, type: string) {
    const extension = type === "audio/mpeg" ? "mp3" : mime.getExtension(type);
    const key = "references/" + nanoid() + (extension ? "." + extension : "");
    const target = new URL(storage.endpoint);
    if (storage.forcePathStyle) {
        target.pathname = target.pathname.replace(/\/$/, "") + "/" + encodeURIComponent(storage.bucket) + "/" + key;
    } else {
        target.hostname = storage.bucket + "." + target.hostname;
        target.pathname = target.pathname.replace(/\/$/, "") + "/" + key;
    }
    const client = new AwsClient({ accessKeyId: storage.accessKeyId, secretAccessKey: storage.secretAccessKey, service: "s3", region: storage.region });
    const publicUrl = new URL(storage.publicBaseUrl);
    publicUrl.pathname = publicUrl.pathname.replace(/\/$/, "") + "/" + key;
    return { target, client, publicUrl: publicUrl.href };
}

/** 仅签名上传地址，交给持有原件的原生层使用。 */
export async function signPublicMediaUpload(storage: ObjectStorageConfig, type: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    validateStorage(storage);
    const { target, client, publicUrl } = uploadTarget(storage, type);
    if (target.protocol !== "https:" || new URL(publicUrl).protocol !== "https:") throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
    const signed = await client.sign(target, { method: "PUT", headers: { "Content-Type": type }, aws: { signQuery: true }, signal });
    return { url: signed.url, publicUrl };
}

/**
 * 已有公开链接原样返回；仅上传不能被模型服务直接读取的本地素材。
 */
export async function uploadPublicMedia(source: string | Blob, storage: ObjectStorageConfig, toBlob: (source: string | Blob) => Promise<Blob>, mapUrl: (url: string) => string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (typeof source === "string" && isPublicMediaUrl(source)) return source;
    validateStorage(storage);
    try {
        const blob = await toBlob(source);
        const { target, client, publicUrl } = uploadTarget(storage, blob.type);
        const body = await blob.arrayBuffer();
        const signed = await client.sign(target.href, {
            method: "PUT",
            headers: { "Content-Type": blob.type },
            body,
            signal,
        });
        const response = await fetch(mapUrl(signed.url), {
            method: "PUT",
            headers: signed.headers,
            body,
            signal,
        });
        if (!response.ok) throw new Error("Object upload failed");
        return publicUrl;
    } catch (error) {
        signal?.throwIfAborted();
        throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED", { cause: error });
    }
}
