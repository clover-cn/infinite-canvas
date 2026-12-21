import type { VideoThumbnailFrame } from "@infinite-canvas/shared/video-editor";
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

/** 格式化刻度尺主刻度标签（MM:SS；半秒刻度补 .5 避免相邻标签重复）。 */
export function formatRulerLabel(ms: number): string {
    const clamped = Math.max(0, Math.round(ms));
    const totalSeconds = Math.floor(clamped / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const tenths = Math.floor((clamped % 1000) / 100);
    const pad = (n: number) => String(n).padStart(2, "0");
    const base = hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
    return tenths > 0 ? `${base}.${tenths}` : base;
}

/** 生成草稿内条目的稳定短 ID。 */
export function createEditorId(prefix: string): string {
    const rand = typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
        : Math.random().toString(36).slice(2, 12);
    return `${prefix}_${rand}`;
}

/**
 * 解析媒体存储键对应的直接可播放 URL：
 * - 移动端走原生 Range 路由 `/_native/media/media/`；
 * - 本地服务模式走不带 attachment 头的 inline Range 流 `/api/video-editor/source/`；
 * - 纯 Web 模式从 IndexedDB 读取并创建可回收的 Blob URL。
 */
export async function resolvePlayableMediaUrl(
    storageKey: string | undefined,
    fallbackUrl: string | undefined,
): Promise<{ url: string; owned: boolean } | null> {
    if (storageKey) {
        if (isNativeWorkbench()) return { url: nativeMediaUrl("media", storageKey), owned: false };
        if (storage.kind === "local") return { url: `/api/video-editor/source/${encodeURIComponent(storageKey)}`, owned: false };
        const blob = await storage.media.getItem<Blob>(storageKey);
        if (blob instanceof Blob) {
            return { url: URL.createObjectURL(blob), owned: true };
        }
    }
    return fallbackUrl ? { url: fallbackUrl, owned: false } : null;
}

/**
 * 当服务端缺少 FFmpeg 或抽帧失败时，直接复用浏览器内可播放地址抽取轻量缩略图兜底。
 */
export async function extractFallbackThumbnails(
    url: string,
    durationMs: number,
    signal?: AbortSignal,
): Promise<VideoThumbnailFrame[]> {
    const frames: VideoThumbnailFrame[] = [];
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.crossOrigin = "anonymous";
    try {
        await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error("aborted"));
            signal?.addEventListener("abort", onAbort, { once: true });
            // 等待首帧像素解码完成再开始抽帧，防止第 0 帧绘成纯黑。
            video.onloadeddata = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
            video.onerror = () => { signal?.removeEventListener("abort", onAbort); reject(new Error("decode failed")); };
            video.src = url;
        });
        if (signal?.aborted) return [];
        const realDurationMs = Math.max(1000, Math.round((video.duration || 0) * 1000) || durationMs || 1000);
        // 5 分钟内默认 1 秒 1 帧，超 5 分钟按 3 秒 1 帧，上限 120 帧兼顾精度与速度。
        const intervalMs = realDurationMs > 300_000 ? 3000 : 1000;
        const maxFrames = 120;
        const stepMs = Math.max(intervalMs, Math.ceil(realDurationMs / maxFrames));
        const thumbW = 160;
        const ratio = (video.videoHeight || 9) / Math.max(1, video.videoWidth || 16);
        const thumbH = Math.max(32, Math.round(thumbW * ratio));
        const canvas = document.createElement("canvas");
        canvas.width = thumbW;
        canvas.height = thumbH;
        const ctx = canvas.getContext("2d");
        if (!ctx) return [];

        for (let t = 0; t <= realDurationMs; t += stepMs) {
            if (signal?.aborted) break;
            // 首帧避开 0.000s 常见的编码器黑帧，保证开头缩略图有清晰画面。
            const sampleSec = t === 0 ? Math.min(0.15, (video.duration || 0) / 2) : t / 1000;
            const targetSec = Math.min(Math.max(0, (video.duration || 0) - 0.05), sampleSec);
            await new Promise<void>((resolve) => {
                const done = () => {
                    video.removeEventListener("seeked", done);
                    video.removeEventListener("error", done);
                    resolve();
                };
                video.addEventListener("seeked", done, { once: true });
                video.addEventListener("error", done, { once: true });
                video.currentTime = targetSec;
            });
            if (signal?.aborted) break;
            ctx.drawImage(video, 0, 0, thumbW, thumbH);
            const actualMs = t === 0 ? 0 : Math.round((video.currentTime || targetSec) * 1000);
            frames.push({ timeMs: actualMs, url: canvas.toDataURL("image/jpeg", 0.68) });
            if (t === realDurationMs) break;
        }
        return frames;
    } catch {
        return [];
    } finally {
        video.pause();
        video.removeAttribute("src");
        video.load();
    }
}
