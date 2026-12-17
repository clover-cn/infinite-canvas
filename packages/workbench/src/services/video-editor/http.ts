import type {
    VideoEditingAdapter,
    VideoEditingCapabilities,
    VideoEditCacheUsage,
    VideoExportJobStatus,
    VideoExportRequest,
    VideoMediaProbe,
    VideoProxyResult,
    VideoThumbnailResult,
    VideoWaveformResult,
} from "@infinite-canvas/shared/video-editor";
import { clientId } from "@workbench/lib/storage-request";

async function requestVideoApi<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(path, {
        ...init,
        cache: "no-store",
        headers: {
            "Content-Type": "application/json",
            "x-canvas-client-id": clientId,
            ...(init?.headers ?? {}),
        },
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    if (!response.ok) {
        const message = typeof body?.error === "string" ? body.error : body?.error?.message || `视频服务请求失败（${response.status}）`;
        throw new Error(message);
    }
    return body as T;
}

/** Desktop / CLI 本地模式媒体适配器，所有重型编解码均由本地 FFmpeg 服务执行。 */
export function createHttpVideoEditor(): VideoEditingAdapter {
    return {
        kind: "http",
        capabilities: () => requestVideoApi<VideoEditingCapabilities>("/api/video-editor/capabilities", { method: "GET" }),
        probe: (storageKey) => requestVideoApi<VideoMediaProbe>("/api/video-editor/probe", {
            method: "POST",
            body: JSON.stringify({ storageKey }),
        }),
        ensureProxy: (storageKey, options) => requestVideoApi<VideoProxyResult>("/api/video-editor/proxy", {
            method: "POST",
            body: JSON.stringify({ storageKey, ...options }),
        }),
        getThumbnails: (storageKey, options) => requestVideoApi<VideoThumbnailResult>("/api/video-editor/thumbnails", {
            method: "POST",
            body: JSON.stringify({ storageKey, ...options }),
        }),
        getWaveform: (storageKey, options) => requestVideoApi<VideoWaveformResult>("/api/video-editor/waveform", {
            method: "POST",
            body: JSON.stringify({ storageKey, ...options }),
        }),
        prerenderTransition: (params) => requestVideoApi<{ url: string; cacheFile?: string; cached: boolean }>("/api/video-editor/prerender-transition", {
            method: "POST",
            body: JSON.stringify(params),
        }),
        startExport: (request: VideoExportRequest) => requestVideoApi<VideoExportJobStatus>("/api/video-editor/export", {
            method: "POST",
            body: JSON.stringify(request),
        }),
        getJob: (jobId) => requestVideoApi<VideoExportJobStatus>(`/api/video-editor/jobs/${encodeURIComponent(jobId)}`, { method: "GET" }),
        cancelJob: async (jobId) => {
            await requestVideoApi(`/api/video-editor/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", body: "{}" });
        },
        getCacheUsage: () => requestVideoApi<VideoEditCacheUsage>("/api/video-editor/cache", { method: "GET" }),
        clearCache: (preserveFiles) => requestVideoApi<{ files: number; bytes: number }>("/api/video-editor/cache/clear", {
            method: "POST",
            body: JSON.stringify({ preserveFiles: preserveFiles ?? [] }),
        }),
    };
}
