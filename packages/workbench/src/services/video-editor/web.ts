import localforage from "localforage";
import {
    VIDEO_EDIT_LIMITS,
    type VideoEditingAdapter,
    type VideoEditingCapabilities,
    type VideoEditCacheUsage,
    type VideoExportJobStatus,
    type VideoExportRequest,
    type VideoMediaProbe,
    type VideoProxyResult,
    type VideoThumbnailFrame,
    type VideoThumbnailResult,
    type VideoWaveformResult,
} from "@infinite-canvas/shared/video-editor";
import { storage } from "../storage/runtime";

type CachedEntry = {
    key: string;
    bytes: number;
    updatedAt: number;
    blob?: Blob;
    json?: unknown;
};

type WebJobState = {
    snapshot: VideoExportJobStatus;
    abort: AbortController;
};

const cacheStore = localforage.createInstance({
    name: "infinite-canvas-video-edit-cache",
    storeName: "entries",
    driver: localforage.INDEXEDDB,
});

function pickRecorderMimeType(): string | null {
    if (typeof MediaRecorder === "undefined") return null;
    const candidates = [
        "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
        "video/mp4",
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm",
    ];
    return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? null;
}

function hasBrowserCodecSupport() {
    const hasWebCodecs = typeof (globalThis as { VideoEncoder?: unknown }).VideoEncoder === "function";
    const recorderMime = pickRecorderMimeType();
    return { hasWebCodecs, recorderMime, available: Boolean(recorderMime) };
}

async function readStorageMediaBlob(storageKey: string): Promise<Blob> {
    const item = await storage.media.getItem<Blob>(storageKey);
    if (!(item instanceof Blob)) throw new Error("找不到原始媒体文件，请先确认素材已加载到本地。");
    return item;
}

function loadVideoElement(url: string): Promise<HTMLVideoElement> {
    return new Promise((resolve, reject) => {
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        video.crossOrigin = "anonymous";
        const cleanup = () => {
            video.onloadeddata = null;
            video.onerror = null;
        };
        // 等待首帧像素解码完成（HAVE_CURRENT_DATA），避免 t=0 绘制出空白黑帧。
        video.onloadeddata = () => { cleanup(); resolve(video); };
        video.onerror = () => { cleanup(); reject(new Error("浏览器无法解码该媒体文件")); };
        video.src = url;
    });
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
    return new Promise((resolve) => {
        const target = Math.max(0, Math.min(Math.max(0, (video.duration || 0) - 0.05), timeSec));
        if (Math.abs(video.currentTime - target) < 0.02 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            resolve();
            return;
        }
        const finish = () => {
            video.removeEventListener("seeked", finish);
            video.removeEventListener("loadeddata", finish);
            video.removeEventListener("error", finish);
            resolve();
        };
        if (Math.abs(video.currentTime - target) < 0.02) {
            video.addEventListener("loadeddata", finish, { once: true });
            video.addEventListener("error", finish, { once: true });
            return;
        }
        video.addEventListener("seeked", finish, { once: true });
        video.addEventListener("error", finish, { once: true });
        video.currentTime = target;
    });
}

function loadOverlayImage(pngBase64: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("字幕贴图加载失败"));
        img.src = pngBase64.startsWith("data:") ? pngBase64 : `data:image/png;base64,${pngBase64}`;
    });
}

function drawFitted(ctx: CanvasRenderingContext2D, video: HTMLVideoElement, w: number, h: number, fitMode: "contain" | "cover", offsetX = 0) {
    const vw = video.videoWidth || w;
    const vh = video.videoHeight || h;
    const scale = fitMode === "cover" ? Math.max(w / vw, h / vh) : Math.min(w / vw, h / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const dx = (w - dw) / 2 + offsetX;
    const dy = (h - dh) / 2;
    ctx.drawImage(video, dx, dy, dw, dh);
}

/**
 * 纯 Web 浏览器本地视频剪辑适配器。
 * 遵循纯 Web 能力边界（最高 1080p、单草稿不超过 10 分钟），缺编解码能力时明确提示。
 */
export function createWebVideoEditor(): VideoEditingAdapter {
    const jobs = new Map<string, WebJobState>();
    const objectUrls = new Map<string, string>();

    function rememberUrl(cacheKey: string, blob: Blob) {
        const existing = objectUrls.get(cacheKey);
        if (existing) return existing;
        const url = URL.createObjectURL(blob);
        objectUrls.set(cacheKey, url);
        return url;
    }

    async function enforceCacheBudget(preserve: string[] = []) {
        const keep = new Set(preserve);
        const rows: CachedEntry[] = [];
        await cacheStore.iterate<CachedEntry, void>((entry) => { rows.push(entry); });
        rows.sort((a, b) => a.updatedAt - b.updatedAt);
        let total = rows.reduce((sum, item) => sum + (item.bytes || 0), 0);
        for (const row of rows) {
            if (total <= VIDEO_EDIT_LIMITS.cacheLimitBytes) break;
            if (keep.has(row.key)) continue;
            await cacheStore.removeItem(row.key);
            const url = objectUrls.get(row.key);
            if (url) { URL.revokeObjectURL(url); objectUrls.delete(row.key); }
            total -= row.bytes || 0;
        }
    }

    return {
        kind: "web",
        async capabilities(): Promise<VideoEditingCapabilities> {
            const codec = hasBrowserCodecSupport();
            let availableDiskBytes: number | null = null;
            try {
                const estimate = await navigator.storage?.estimate?.();
                if (estimate?.quota !== undefined && estimate.usage !== undefined) {
                    availableDiskBytes = Math.max(0, estimate.quota - estimate.usage);
                }
            } catch {
                availableDiskBytes = null;
            }
            return {
                platform: "web",
                engine: codec.hasWebCodecs ? "web-canvas-webcodecs" : codec.recorderMime ? "web-canvas-mediarecorder" : "unavailable",
                available: codec.available,
                supports1080p: codec.available,
                supports4k: false,
                supportsNativePicker: false,
                supportsProxy: false,
                supportsTransitionPrerender: false,
                supportsBenchmark: false,
                availableDiskBytes,
                maxDurationMs: VIDEO_EDIT_LIMITS.webMaxDurationMs,
                reason: codec.available
                    ? "纯 Web 模式最高支持 1080p 与 10 分钟内离线合成；4K 长视频建议使用桌面端或平板客户端。"
                    : "当前浏览器缺少视频编码合成能力（MediaRecorder / WebCodecs），请使用桌面端、平板客户端或现代 Chromium 浏览器。",
            };
        },
        async probe(storageKey): Promise<VideoMediaProbe> {
            const blob = await readStorageMediaBlob(storageKey);
            const url = URL.createObjectURL(blob);
            try {
                if (blob.type.startsWith("audio/")) {
                    const audio = document.createElement("audio");
                    audio.preload = "metadata";
                    const durationMs = await new Promise<number>((resolve, reject) => {
                        audio.onloadedmetadata = () => resolve(Math.round((audio.duration || 0) * 1000));
                        audio.onerror = () => reject(new Error("浏览器无法解析该音频文件"));
                        audio.src = url;
                    });
                    return {
                        width: 0, height: 0, durationMs, fps: 0, bitrate: 0, rotation: 0,
                        hasVideo: false, hasAudio: true, audioSampleRate: 48000, audioChannels: 2,
                        videoCodec: "", isHdr: false, mimeType: blob.type || "audio/mpeg", bytes: blob.size,
                    };
                }
                const video = await loadVideoElement(url);
                return {
                    width: video.videoWidth || 1280,
                    height: video.videoHeight || 720,
                    durationMs: Math.round((video.duration || 0) * 1000),
                    fps: 30,
                    bitrate: 0,
                    rotation: 0,
                    hasVideo: true,
                    hasAudio: true,
                    audioSampleRate: 48000,
                    audioChannels: 2,
                    videoCodec: blob.type,
                    isHdr: false,
                    mimeType: blob.type || "video/mp4",
                    bytes: blob.size,
                };
            } finally {
                URL.revokeObjectURL(url);
            }
        },
        async ensureProxy(storageKey): Promise<VideoProxyResult> {
            // 纯 Web 不做耗时的全量前端转码，直接复播本地 Blob URL。
            const blob = await readStorageMediaBlob(storageKey);
            const url = rememberUrl(`src_${storageKey}`, blob);
            return { proxyUrl: url, width: 0, height: 0, bytes: blob.size, cached: true, elapsedMs: 0 };
        },
        async getThumbnails(storageKey, options): Promise<VideoThumbnailResult> {
            const blob = await readStorageMediaBlob(storageKey);
            const srcUrl = URL.createObjectURL(blob);
            const startedAt = Date.now();
            const thumbW = Math.min(320, Math.max(64, options?.width ?? VIDEO_EDIT_LIMITS.thumbnailWidthPx));
            try {
                const video = await loadVideoElement(srcUrl);
                const durationMs = Math.max(1000, Math.round((video.duration || 1) * 1000));
                const defaultInterval = durationMs > VIDEO_EDIT_LIMITS.thumbnailLongThresholdMs
                    ? VIDEO_EDIT_LIMITS.thumbnailLongIntervalMs
                    : VIDEO_EDIT_LIMITS.thumbnailShortIntervalMs;
                const intervalMs = Math.max(500, options?.intervalMs ?? defaultInterval);
                const ratio = (video.videoHeight || 9) / Math.max(1, video.videoWidth || 16);
                const thumbH = Math.max(32, Math.round(thumbW * ratio));
                const canvas = document.createElement("canvas");
                canvas.width = thumbW;
                canvas.height = thumbH;
                const ctx = canvas.getContext("2d");
                const frames: VideoThumbnailFrame[] = [];
                if (ctx) {
                    for (let t = 0; t <= durationMs; t += intervalMs) {
                        // 升级缓存前缀版本，避免命中旧版未等待首帧解码而写入的黑帧缓存。
                        const cacheKey = `thumb2_${storageKey}_${intervalMs}_${thumbW}_${t}`;
                        const existing = await cacheStore.getItem<CachedEntry>(cacheKey);
                        if (existing?.blob) {
                            existing.updatedAt = Date.now();
                            void cacheStore.setItem(cacheKey, existing);
                            frames.push({ timeMs: t, url: rememberUrl(cacheKey, existing.blob), cacheFile: cacheKey });
                        } else {
                            const sampleSec = t === 0 ? Math.min(0.05, (video.duration || 0) / 2) : t / 1000;
                            await seekVideo(video, sampleSec);
                            ctx.drawImage(video, 0, 0, thumbW, thumbH);
                            const frameBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
                            if (frameBlob) {
                                await cacheStore.setItem<CachedEntry>(cacheKey, {
                                    key: cacheKey, bytes: frameBlob.size, updatedAt: Date.now(), blob: frameBlob,
                                });
                                frames.push({ timeMs: t, url: rememberUrl(cacheKey, frameBlob), cacheFile: cacheKey });
                            }
                        }
                        if (t === durationMs) break;
                        if (t + intervalMs > durationMs && t < durationMs) {
                            t = durationMs - intervalMs;
                        }
                    }
                }
                void enforceCacheBudget();
                return { intervalMs, frames, elapsedMs: Date.now() - startedAt };
            } finally {
                URL.revokeObjectURL(srcUrl);
            }
        },
        async getWaveform(storageKey, options): Promise<VideoWaveformResult> {
            const bucketMs = Math.min(500, Math.max(50, options?.bucketMs ?? VIDEO_EDIT_LIMITS.waveformBucketMs));
            const cacheKey = `wave_${storageKey}_${bucketMs}`;
            const cached = await cacheStore.getItem<CachedEntry>(cacheKey);
            if (cached?.json && Array.isArray((cached.json as { peaks?: number[] }).peaks)) {
                return cached.json as VideoWaveformResult;
            }
            const blob = await readStorageMediaBlob(storageKey);
            // 超过 150 MB 的大视频不在纯 Web 整段解码进内存提取波形，避免浏览器内存溢出。
            if (blob.size > 150 * 1024 * 1024 || typeof AudioContext === "undefined") {
                return { bucketMs, peaks: [] };
            }
            const audioCtx = new AudioContext();
            try {
                const decoded = await audioCtx.decodeAudioData(await blob.arrayBuffer());
                const channel = decoded.getChannelData(0);
                const samplesPerBucket = Math.max(1, Math.round((decoded.sampleRate * bucketMs) / 1000));
                const peaks: number[] = [];
                for (let offset = 0; offset < channel.length; offset += samplesPerBucket) {
                    let maxAmp = 0;
                    const end = Math.min(channel.length, offset + samplesPerBucket);
                    for (let i = offset; i < end; i += 4) {
                        const amp = Math.abs(channel[i]);
                        if (amp > maxAmp) maxAmp = amp;
                    }
                    peaks.push(Math.round(maxAmp * 1000) / 1000);
                }
                const result: VideoWaveformResult = { bucketMs, peaks, cacheFile: cacheKey };
                await cacheStore.setItem<CachedEntry>(cacheKey, {
                    key: cacheKey, bytes: JSON.stringify(result).length, updatedAt: Date.now(), json: result,
                });
                void enforceCacheBudget([cacheKey]);
                return result;
            } catch {
                return { bucketMs, peaks: [] };
            } finally {
                await audioCtx.close().catch(() => {});
            }
        },
        async startExport(request: VideoExportRequest): Promise<VideoExportJobStatus> {
            const codec = hasBrowserCodecSupport();
            if (!codec.available || !codec.recorderMime) {
                throw new Error("当前浏览器缺少视频导出所需的编解码器，请使用桌面端或平板客户端导出。");
            }
            if (Math.max(request.width, request.height) > VIDEO_EDIT_LIMITS.webMaxLongSide) {
                throw new Error("纯 Web 模式最高支持 1080p 导出，4K 导出请使用桌面端或平板客户端。");
            }
            const totalDurationMs = request.videoClips.reduce((sum, clip) => sum + Math.max(0, clip.trimEndMs - clip.trimStartMs), 0);
            if (totalDurationMs > VIDEO_EDIT_LIMITS.webMaxDurationMs) {
                throw new Error("纯 Web 模式单次合成时长上限为 10 分钟，长视频请使用桌面端或平板客户端。");
            }
            const estimate = await navigator.storage?.estimate?.().catch(() => null);
            if (estimate?.quota !== undefined && estimate.usage !== undefined) {
                const free = Math.max(0, estimate.quota - estimate.usage);
                const required = request.estimatedBytes * VIDEO_EDIT_LIMITS.exportDiskMultiplier + VIDEO_EDIT_LIMITS.exportDiskReserveBytes;
                if (free < required) {
                    throw new Error(`浏览器可用存储空间不足：导出至少需要 ${Math.ceil(required / (1024 * 1024))} MB，当前可用 ${Math.floor(free / (1024 * 1024))} MB。`);
                }
            }
            const snapshot: VideoExportJobStatus = {
                id: request.jobId,
                status: "running",
                progress: 0,
                stage: "preparing",
                message: "正在准备浏览器本地合成…",
                outputKey: null,
                outputBytes: 0,
                durationMs: totalDurationMs,
                width: request.width,
                height: request.height,
                error: null,
            };
            const abort = new AbortController();
            jobs.set(request.jobId, { snapshot, abort });
            void runWebExport(request, codec.recorderMime, snapshot, abort.signal);
            return { ...snapshot };
        },
        async getJob(jobId): Promise<VideoExportJobStatus> {
            const job = jobs.get(jobId);
            if (!job) throw new Error("找不到导出任务");
            return { ...job.snapshot };
        },
        async cancelJob(jobId): Promise<void> {
            const job = jobs.get(jobId);
            if (!job) return;
            job.abort.abort();
            job.snapshot.status = "cancelled";
            job.snapshot.message = "已取消";
        },
        async getCacheUsage(): Promise<VideoEditCacheUsage> {
            let files = 0;
            let bytes = 0;
            await cacheStore.iterate<CachedEntry, void>((entry) => {
                files += 1;
                bytes += entry.bytes || 0;
            });
            return { files, bytes, limitBytes: VIDEO_EDIT_LIMITS.cacheLimitBytes };
        },
        async clearCache(preserveFiles = []): Promise<{ files: number; bytes: number }> {
            const keep = new Set(preserveFiles);
            let files = 0;
            let bytes = 0;
            const keys = await cacheStore.keys();
            for (const key of keys) {
                if (keep.has(key)) continue;
                const entry = await cacheStore.getItem<CachedEntry>(key);
                await cacheStore.removeItem(key);
                const url = objectUrls.get(key);
                if (url) { URL.revokeObjectURL(url); objectUrls.delete(key); }
                files += 1;
                bytes += entry?.bytes || 0;
            }
            return { files, bytes };
        },
    };
}

/** 浏览器内实时离屏 Canvas + AudioContext + MediaRecorder 合成导出。 */
async function runWebExport(
    request: VideoExportRequest,
    mimeType: string,
    snapshot: VideoExportJobStatus,
    signal: AbortSignal,
) {
    const tempUrls: string[] = [];
    let audioCtx: AudioContext | null = null;
    try {
        const canvas = document.createElement("canvas");
        canvas.width = request.width;
        canvas.height = request.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("无法创建离屏画布上下文");

        const overlays = await Promise.all(
            request.subtitleOverlays.map(async (ov) => ({
                ...ov,
                image: await loadOverlayImage(ov.pngBase64),
            })),
        );

        audioCtx = new AudioContext();
        const dest = audioCtx.createMediaStreamDestination();
        // 调度配乐轨音频（裁剪、延迟与淡入淡出）。
        const audioSources: AudioBufferSourceNode[] = [];
        for (const audioClip of request.audioClips) {
            if (signal.aborted) return;
            const blob = await readStorageMediaBlob(audioClip.storageKey);
            const buffer = await audioCtx.decodeAudioData(await blob.arrayBuffer()).catch(() => null);
            if (!buffer) continue;
            const src = audioCtx.createBufferSource();
            src.buffer = buffer;
            const gain = audioCtx.createGain();
            const startOffset = audioClip.trimStartMs / 1000;
            const dur = Math.max(0.05, (audioClip.trimEndMs - audioClip.trimStartMs) / 1000);
            const startAt = audioCtx.currentTime + audioClip.startMs / 1000;
            const vol = Math.min(2, Math.max(0, audioClip.volume));
            const fadeIn = Math.min(dur / 2, Math.max(0, audioClip.fadeInMs / 1000));
            const fadeOut = Math.min(dur / 2, Math.max(0, audioClip.fadeOutMs / 1000));
            if (fadeIn > 0.01) {
                gain.gain.setValueAtTime(0.0001, startAt);
                gain.gain.linearRampToValueAtTime(vol, startAt + fadeIn);
            } else {
                gain.gain.setValueAtTime(vol, startAt);
            }
            if (fadeOut > 0.01) {
                gain.gain.setValueAtTime(vol, startAt + dur - fadeOut);
                gain.gain.linearRampToValueAtTime(0.0001, startAt + dur);
            }
            src.connect(gain);
            gain.connect(dest);
            src.start(startAt, startOffset, dur);
            audioSources.push(src);
        }

        const stream = canvas.captureStream(request.fps);
        for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);
        const chunks: Blob[] = [];
        const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: request.videoBitrate });
        recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
        const stopped = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });
        recorder.start(500);

        snapshot.stage = "encoding";
        snapshot.message = "正在浏览器内合成视频…";

        let elapsedTimelineMs = 0;
        const totalMs = Math.max(1, snapshot.durationMs);
        for (let i = 0; i < request.videoClips.length; i++) {
            if (signal.aborted) break;
            const clip = request.videoClips[i];
            const blob = await readStorageMediaBlob(clip.storageKey);
            const url = URL.createObjectURL(blob);
            tempUrls.push(url);
            const video = await loadVideoElement(url);
            video.muted = Boolean(clip.muted || clip.volume <= 0.001);
            if (!video.muted) {
                const mediaNode = audioCtx.createMediaElementSource(video);
                const gain = audioCtx.createGain();
                gain.gain.value = Math.min(2, Math.max(0, clip.volume));
                mediaNode.connect(gain);
                gain.connect(dest);
            }
            await seekVideo(video, clip.trimStartMs / 1000);
            const clipDurationMs = Math.max(50, clip.trimEndMs - clip.trimStartMs);
            const transitionIn = i > 0 ? request.transitions[i - 1] : null;
            const startReal = performance.now();
            await video.play();
            await new Promise<void>((resolve) => {
                const renderFrame = () => {
                    if (signal.aborted) { video.pause(); resolve(); return; }
                    const clipLocalMs = performance.now() - startReal;
                    if (clipLocalMs >= clipDurationMs || video.ended) {
                        video.pause();
                        resolve();
                        return;
                    }
                    const currentTimelineMs = elapsedTimelineMs + clipLocalMs;
                    ctx.fillStyle = "#000000";
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.save();
                    if (transitionIn && clipLocalMs < transitionIn.durationMs) {
                        const ratio = Math.min(1, clipLocalMs / transitionIn.durationMs);
                        if (transitionIn.type === "crossfade" || transitionIn.type === "fade_black") {
                            ctx.globalAlpha = ratio;
                            drawFitted(ctx, video, canvas.width, canvas.height, request.fitMode);
                        } else if (transitionIn.type === "slide_left") {
                            drawFitted(ctx, video, canvas.width, canvas.height, request.fitMode, (1 - ratio) * canvas.width);
                        } else {
                            drawFitted(ctx, video, canvas.width, canvas.height, request.fitMode, -(1 - ratio) * canvas.width);
                        }
                    } else {
                        drawFitted(ctx, video, canvas.width, canvas.height, request.fitMode);
                    }
                    ctx.restore();
                    for (const ov of overlays) {
                        if (currentTimelineMs >= ov.startMs && currentTimelineMs <= ov.endMs) {
                            const drawX = ov.x * canvas.width - ov.image.width / 2;
                            const drawY = ov.y * canvas.height - ov.image.height / 2;
                            ctx.drawImage(ov.image, drawX, drawY);
                        }
                    }
                    snapshot.progress = Math.min(0.98, currentTimelineMs / totalMs);
                    snapshot.message = `正在合成 ${Math.round(snapshot.progress * 100)}%`;
                    requestAnimationFrame(renderFrame);
                };
                requestAnimationFrame(renderFrame);
            });
            elapsedTimelineMs += clipDurationMs;
        }

        for (const src of audioSources) { try { src.stop(); } catch {} }
        if (recorder.state !== "inactive") recorder.stop();
        await stopped;
        if (signal.aborted) return;

        const outMime = mimeType.startsWith("video/mp4") ? "video/mp4" : "video/webm";
        const resultBlob = new Blob(chunks, { type: outMime });
        const outputKey = `video_edit_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
        await storage.media.setItem(outputKey, resultBlob);
        snapshot.status = "completed";
        snapshot.progress = 1;
        snapshot.stage = "completed";
        snapshot.message = "导出完成";
        snapshot.outputKey = outputKey;
        snapshot.outputBytes = resultBlob.size;
    } catch (error) {
        if (!signal.aborted) {
            snapshot.status = "failed";
            snapshot.error = error instanceof Error ? error.message : "浏览器合成失败";
        }
    } finally {
        for (const url of tempUrls) URL.revokeObjectURL(url);
        await audioCtx?.close().catch(() => {});
    }
}
