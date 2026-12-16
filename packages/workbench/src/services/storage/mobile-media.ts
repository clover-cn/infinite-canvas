import type { StorageCollection } from "@infinite-canvas/shared/storage";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { transferAndroidBlob } from "../network/android-files";
import { isNativeWorkbench } from "../workbench-device";
import { network } from "../network/runtime";

export type MediaCollection = "images" | "media";
export type NativeMedia = { key: string; name: string; bytes: number; mimeType: string };
const root = "/_native/media/";

export function nativeMediaUrl(collection: MediaCollection, key: string) {
    return root + collection + "/" + encodeURIComponent(key);
}

export async function nativeMediaInfo(collection: MediaCollection, key: string, signal?: AbortSignal): Promise<NativeMedia | null> {
    if (!isNativeWorkbench()) return null;
    const response = await fetch(nativeMediaUrl(collection, key) + "/info", { signal, cache: "no-store" });
    if (response.status === 404) return null;
    if (!response.ok) throw new StorageError("STORAGE_UNAVAILABLE");
    return response.json();
}

/** 读取确切范围。不支持 Range 的 WebView 不把整段视频读进 JS 堆。 */
export async function nativeMediaBlock(collection: MediaCollection, key: string, offset: number, length: number, bytes: number, signal: AbortSignal) {
    const end = offset + length - 1;
    const response = await fetch(nativeMediaUrl(collection, key), {
        signal, cache: "no-store", headers: { Range: "bytes=" + offset + "-" + end },
    });
    if (response.status === 206 && response.headers.get("Content-Range") === "bytes " + offset + "-" + end + "/" + bytes ||
        response.status === 200 && !offset && length === bytes) {
        const block = new Uint8Array(await response.arrayBuffer());
        if (block.length === length) return block;
    }
    await response.body?.cancel().catch(() => {});
    return undefined;
}

export async function nativeMediaEntries(collection: MediaCollection): Promise<NativeMedia[]> {
    if (!isNativeWorkbench()) return [];
    const response = await fetch(root + collection, { cache: "no-store" });
    if (!response.ok) throw new StorageError("STORAGE_UNAVAILABLE");
    return response.json();
}

export async function downloadNativeMedia(collection: MediaCollection, key: string, url: string, signal?: AbortSignal): Promise<NativeMedia> {
    if (!/^https:\/\//i.test(url) || !network.request || network.kind !== "mobile") throw new StorageError("STORAGE_INVALID");
    const response = await network.request(url, { signal }, "media", { destination: { collection, key } });
    if (!response.ok || response.headers.get("x-canvas-native-stored") !== "1") {
        await response.body?.cancel().catch(() => {});
        throw new StorageError("STORAGE_UNAVAILABLE");
    }
    return response.json();
}

/** 仅供 WebView 内已存在的 Blob 导入私有目录。模型上传独立使用 storageKey。 */
export async function importNativeMedia(collection: MediaCollection, key: string, blob: Blob, signal = new AbortController().signal) {
    signal.throwIfAborted();
    if (await transferAndroidBlob(blob, blob instanceof File ? blob.name : key, signal, { collection, key })) return;
    const response = await fetch(nativeMediaUrl(collection, key), {
        method: "POST", body: blob, signal,
        headers: blob instanceof File ? { "X-Canvas-File-Name": encodeURIComponent(blob.name) } : undefined,
    });
    if (!response.ok) throw new StorageError("STORAGE_UNAVAILABLE");
}

export async function removeNativeMedia(collection: MediaCollection, key: string) {
    // 空键和点段会被 URL 或原生路由折叠为集合路径。只有显式 clear 才能删除整库。
    if (typeof key !== "string" || !key.trim() || key === "." || key === "..") throw new StorageError("STORAGE_INVALID");
    const response = await fetch(nativeMediaUrl(collection, key), { method: "DELETE" });
    if (!response.ok) throw new StorageError("STORAGE_UNAVAILABLE");
}

export function createMobileMediaCollection(collection: MediaCollection, legacy: StorageCollection): StorageCollection {
    return {
        async getItem<T>(key: string) {
            const response = await fetch(nativeMediaUrl(collection, key));
            if (response.status === 404) return legacy.getItem<T>(key);
            if (!response.ok) throw new StorageError("STORAGE_UNAVAILABLE");
            return await response.blob() as T;
        },
        async setItem(key, value) {
            if (!(value instanceof Blob)) throw new StorageError("STORAGE_INVALID");
            if (await nativeMediaInfo(collection, key) || await legacy.getItem(key) !== null) return value;
            await importNativeMedia(collection, key, value);
            return value;
        },
        async removeItem(key) {
            await removeNativeMedia(collection, key);
            await legacy.removeItem(key);
        },
        async clear() {
            const response = await fetch(root + collection, { method: "DELETE" });
            if (!response.ok) throw new StorageError("STORAGE_UNAVAILABLE");
            await legacy.clear();
        },
        async iterate<T, R>(iterator: (value: T, key: string, index: number) => R) {
            let index = 0;
            for (const row of await nativeMediaEntries(collection)) {
                const value = await this.getItem<T>(row.key);
                if (value === null) continue;
                const result = iterator(value, row.key, ++index);
                if (result !== undefined) return result;
            }
            return legacy.iterate<T, R>((value, key) => iterator(value, key, ++index));
        },
    };
}
