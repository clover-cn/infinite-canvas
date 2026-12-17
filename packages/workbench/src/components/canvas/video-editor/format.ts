import { isNativeWorkbench } from "@workbench/services/workbench-device";
import { nativeMediaUrl } from "@workbench/services/storage/mobile-media";
import { storage } from "@workbench/services/storage/runtime";

/** 将整数毫秒格式化为紧凑时间码（MM:SS.ff 或 HH:MM:SS.ff）。 */
export function formatTimecode(ms: number): string {
    const clamped = Math.max(0, Math.round(ms));
    const totalSeconds = Math.floor(clamped / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const centi = Math.floor((clamped % 1000) / 10);
    const pad = (n: number) => String(n).padStart(2, "0");
    return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(centi)}` : `${pad(minutes)}:${pad(seconds)}.${pad(centi)}`;
}

/** 格式化刻度尺主刻度标签（MM:SS）。 */
export function formatRulerLabel(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** 生成草稿内条目的稳定短 ID。 */
export function createEditorId(prefix: string): string {
    const rand = typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
        : Math.random().toString(36).slice(2, 12);
    return `${prefix}_${rand}`;
}

/** 解析媒体存储键对应的直接可播放 URL（移动端走 Range 原生流，本地模式走 HTTP Range 流，纯 Web 生成可回收 Blob URL）。 */
export async function resolvePlayableMediaUrl(
    storageKey: string | undefined,
    fallbackUrl: string | undefined,
    ownedObjectUrls: Set<string>,
): Promise<string | null> {
    if (storageKey) {
        if (isNativeWorkbench()) return nativeMediaUrl("media", storageKey);
        if (storage.kind === "local") return `/api/assets/media/${encodeURIComponent(storageKey)}`;
        const blob = await storage.media.getItem<Blob>(storageKey);
        if (blob instanceof Blob) {
            const url = URL.createObjectURL(blob);
            ownedObjectUrls.add(url);
            return url;
        }
    }
    return fallbackUrl || null;
}
