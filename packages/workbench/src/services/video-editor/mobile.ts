import {
    VIDEO_EDIT_LIMITS,
    type VideoBenchmarkResult,
    type VideoEditingAdapter,
    type VideoEditingCapabilities,
    type VideoEditCacheUsage,
    type VideoExportJobStatus,
    type VideoExportRequest,
    type VideoMediaProbe,
    type VideoPickedNativeMedia,
    type VideoProxyResult,
    type VideoThumbnailResult,
    type VideoWaveformResult,
} from "@infinite-canvas/shared/video-editor";
import { nativeAppVersion } from "../workbench-device";

type NativeBridgeObject = {
    postMessage?: (payload: string) => void;
    onmessage?: ((event: { data?: string }) => void) | null;
    addEventListener?: (type: string, listener: (event: { data?: string }) => void) => void;
};

type PendingCall = {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
};

function getBridge(): NativeBridgeObject | undefined {
    return (window as Window & { CanvasNativeVideoEditor?: NativeBridgeObject }).CanvasNativeVideoEditor;
}

/**
 * Android / 鸿蒙原生桥接视频剪辑适配器。
 * 通过文件存储键与剪辑参数通信，大视频文件完全留在原生私有存储与缓存中处理。
 */
export function createMobileVideoEditor(): VideoEditingAdapter {
    const pending = new Map<string, PendingCall>();
    let listenerAttached = false;

    function handleReply(raw: unknown) {
        if (typeof raw !== "string") return;
        let envelope: { requestId?: string; ok?: boolean; data?: unknown; error?: string };
        try {
            envelope = JSON.parse(raw);
        } catch {
            return;
        }
        if (!envelope.requestId) return;
        const call = pending.get(envelope.requestId);
        if (!call) return;
        pending.delete(envelope.requestId);
        if (envelope.ok) call.resolve(envelope.data);
        else call.reject(new Error(envelope.error || "原生媒体处理失败"));
    }

    function ensureListener() {
        if (listenerAttached) return;
        listenerAttached = true;
        const bridge = getBridge();
        // Android WebViewCompat.addWebMessageListener 通过 bridge.addEventListener("message") 派发回包。
        bridge?.addEventListener?.("message", (event) => handleReply(event?.data));
        // 鸿蒙 ArkWeb 通过自定义 window 事件回传异步结果。
        window.addEventListener("canvas-video-editor", (event) => {
            handleReply((event as CustomEvent<string>).detail);
        });
    }

    function invoke<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        const bridge = getBridge();
        if (!bridge?.postMessage) {
            return Promise.reject(new Error("当前客户端版本未启用原生视频剪辑桥接，请更新安装包。"));
        }
        ensureListener();
        const requestId = typeof crypto?.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}_${Math.random().toString(16).slice(2)}`;
        return new Promise<T>((resolve, reject) => {
            pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject });
            try {
                bridge.postMessage!(JSON.stringify({ requestId, action, ...payload }));
            } catch (error) {
                pending.delete(requestId);
                reject(error instanceof Error ? error : new Error("发送原生媒体指令失败"));
            }
        });
    }

    return {
        kind: "mobile",
        async capabilities(): Promise<VideoEditingCapabilities> {
            const bridge = getBridge();
            if (!bridge?.postMessage) {
                return {
                    platform: nativeAppVersion?.platform ?? "android",
                    engine: "unavailable",
                    available: false,
                    supports1080p: false,
                    supports4k: false,
                    supportsNativePicker: false,
                    supportsProxy: false,
                    supportsTransitionPrerender: false,
                    supportsBenchmark: false,
                    availableDiskBytes: null,
                    reason: "当前移动客户端未包含原生视频剪辑桥接，请安装新版客户端。",
                };
            }
            return invoke<VideoEditingCapabilities>("capabilities");
        },
        probe: (storageKey) => invoke<VideoMediaProbe>("probe", { storageKey }),
        ensureProxy: (storageKey, options) => invoke<VideoProxyResult>("proxy", {
            storageKey,
            maxLongSide: options?.maxLongSide ?? VIDEO_EDIT_LIMITS.proxyMaxLongSide,
            fps: options?.fps ?? VIDEO_EDIT_LIMITS.proxyFps,
            bitrate: options?.bitrate ?? VIDEO_EDIT_LIMITS.proxyBitrateBps,
        }),
        getThumbnails: (storageKey, options) => invoke<VideoThumbnailResult>("thumbnails", {
            storageKey,
            intervalMs: options?.intervalMs,
            width: options?.width ?? VIDEO_EDIT_LIMITS.thumbnailWidthPx,
        }),
        async getWaveform(storageKey, options) {
            try {
                return await invoke<VideoWaveformResult>("waveform", {
                    storageKey,
                    bucketMs: options?.bucketMs ?? VIDEO_EDIT_LIMITS.waveformBucketMs,
                });
            } catch {
                // 鸿蒙端若暂未提供原生波形解码，降级为空波形避免阻断剪辑体验。
                return { bucketMs: options?.bucketMs ?? VIDEO_EDIT_LIMITS.waveformBucketMs, peaks: [] };
            }
        },
        prerenderTransition: (params) => invoke<{ url: string; cacheFile?: string; cached: boolean }>("prerenderTransition", params),
        startExport: (request: VideoExportRequest) => invoke<VideoExportJobStatus>("startExport", request as unknown as Record<string, unknown>),
        getJob: (jobId) => invoke<VideoExportJobStatus>("getJob", { jobId }),
        cancelJob: async (jobId) => {
            await invoke("cancelJob", { jobId });
        },
        getCacheUsage: () => invoke<VideoEditCacheUsage>("cacheUsage"),
        clearCache: (preserveFiles) => invoke<{ files: number; bytes: number }>("clearCache", { preserveFiles: preserveFiles ?? [] }),
        pickNativeMedia: (accept) => invoke<VideoPickedNativeMedia | null>("pickMedia", { accept }),
        benchmark: (storageKey, test4k = true) => invoke<VideoBenchmarkResult>("benchmark", { storageKey, test4k }),
    };
}
