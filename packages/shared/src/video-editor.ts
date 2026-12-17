import { z } from "zod";

/**
 * 经确认的视频剪辑行为边界默认值（真机实测后可按需微调）。
 */
export const VIDEO_EDIT_LIMITS = {
    /** 代理转码参数：长边 720px、30fps CFR、GOP 15 帧（0.5s）、2.5 Mbps H.264。 */
    proxyMaxLongSide: 720,
    proxyFps: 30,
    proxyGopFrames: 15,
    proxyBitrateBps: 2_500_000,
    /** 缩略图抽取：5 分钟内 1s 一帧、超 5 分钟 3s 一帧，宽 160px JPEG。 */
    thumbnailShortIntervalMs: 1000,
    thumbnailLongIntervalMs: 3000,
    thumbnailLongThresholdMs: 300_000,
    thumbnailWidthPx: 160,
    /** 音频波形采样间隔：100ms 一峰值点。 */
    waveformBucketMs: 100,
    /** 本地剪辑缓存上限：2 GB，超出按 LRU 淘汰非当前草稿缓存。 */
    cacheLimitBytes: 2 * 1024 * 1024 * 1024,
    /** 导出前剩余空间安全校验：预估成片 2 倍 + 200 MB。 */
    exportDiskMultiplier: 2,
    exportDiskReserveBytes: 200 * 1024 * 1024,
    /** 纯 Web 端规格上限：最高 1080p、单草稿总时长不超过 10 分钟。 */
    webMaxLongSide: 1920,
    webMaxDurationMs: 10 * 60 * 1000,
    /** 单片段最小时长与转场时长约束。 */
    minClipDurationMs: 200,
    minTransitionDurationMs: 150,
    maxTransitionDurationMs: 2500,
} as const;

export const videoEditAspectRatioSchema = z.enum(["source", "16:9", "9:16", "1:1"]);
export type VideoEditAspectRatio = z.infer<typeof videoEditAspectRatioSchema>;

export const videoEditFitModeSchema = z.enum(["contain", "cover"]);
export type VideoEditFitMode = z.infer<typeof videoEditFitModeSchema>;

export const videoEditResolutionSchema = z.enum(["1080p", "4k"]);
export type VideoEditResolution = z.infer<typeof videoEditResolutionSchema>;

export const videoEditTransitionTypeSchema = z.enum(["crossfade", "fade_black", "slide_left", "slide_right"]);
export type VideoEditTransitionType = z.infer<typeof videoEditTransitionTypeSchema>;

const aiProofSchema = z.object({ id: z.string().min(1), resource: z.string().min(1) });

/** 草稿内引用的原始素材（视频或音频），不重复存正文。 */
export const videoEditAssetSchema = z.object({
    id: z.string().min(1),
    kind: z.enum(["video", "audio"]),
    storageKey: z.string().min(1).optional(),
    sourceUrl: z.string().min(1).optional(),
    name: z.string(),
    mimeType: z.string(),
    bytes: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative(),
    width: z.number().int().nonnegative().optional(),
    height: z.number().int().nonnegative().optional(),
    fps: z.number().positive().optional(),
    hasAudio: z.boolean().optional(),
    isHdr: z.boolean().optional(),
    aiGenerated: aiProofSchema.optional(),
});
export type VideoEditAsset = z.infer<typeof videoEditAssetSchema>;

/** 主视频轨片段。 */
export const videoEditClipSchema = z.object({
    id: z.string().min(1),
    assetId: z.string().min(1),
    trimStartMs: z.number().int().nonnegative(),
    trimEndMs: z.number().int().positive(),
    volume: z.number().min(0).max(2),
    muted: z.boolean().optional(),
});
export type VideoEditClip = z.infer<typeof videoEditClipSchema>;

/** 字幕轨条目（坐标与字号均为相对输出画面的 0~1 归一化值）。 */
export const videoEditSubtitleSchema = z.object({
    id: z.string().min(1),
    text: z.string(),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    fontSizeRatio: z.number().min(0.015).max(0.18),
    color: z.string().min(1),
    strokeColor: z.string().min(1),
    strokeWidthRatio: z.number().min(0).max(0.2),
});
export type VideoEditSubtitle = z.infer<typeof videoEditSubtitleSchema>;

/** 配乐轨条目（支持时间线移动、入出点裁剪、音量与淡入淡出）。 */
export const videoEditAudioClipSchema = z.object({
    id: z.string().min(1),
    assetId: z.string().min(1),
    startMs: z.number().int().nonnegative(),
    trimStartMs: z.number().int().nonnegative(),
    trimEndMs: z.number().int().positive(),
    volume: z.number().min(0).max(2),
    fadeInMs: z.number().int().nonnegative(),
    fadeOutMs: z.number().int().nonnegative(),
});
export type VideoEditAudioClip = z.infer<typeof videoEditAudioClipSchema>;

/** 主视频轨相邻片段之间的转场配置。 */
export const videoEditTransitionSchema = z.object({
    id: z.string().min(1),
    fromClipId: z.string().min(1),
    toClipId: z.string().min(1),
    type: videoEditTransitionTypeSchema,
    durationMs: z.number().int().positive(),
});
export type VideoEditTransition = z.infer<typeof videoEditTransitionSchema>;

/** 成片导出历史记录（保留每次生成的节点与资源关联）。 */
export const videoEditExportRecordSchema = z.object({
    id: z.string().min(1),
    nodeId: z.string().min(1),
    storageKey: z.string().min(1),
    resolution: videoEditResolutionSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    durationMs: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    createdAt: z.string(),
});
export type VideoEditExportRecord = z.infer<typeof videoEditExportRecordSchema>;

/** 输出规格设置。 */
export const videoEditOutputSettingsSchema = z.object({
    aspectRatio: videoEditAspectRatioSchema,
    fitMode: videoEditFitModeSchema,
    resolution: videoEditResolutionSchema,
    fps: z.number().int().min(24).max(60),
});
export type VideoEditOutputSettings = z.infer<typeof videoEditOutputSettingsSchema>;

/** 独立视频剪辑草稿（纯数据，随 CanvasDocument 持久化）。 */
export const videoEditDraftSchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    sourceNodeId: z.string().min(1).optional(),
    assets: z.array(videoEditAssetSchema),
    videoClips: z.array(videoEditClipSchema),
    subtitles: z.array(videoEditSubtitleSchema),
    audioClips: z.array(videoEditAudioClipSchema),
    transitions: z.array(videoEditTransitionSchema),
    output: videoEditOutputSettingsSchema,
    exports: z.array(videoEditExportRecordSchema).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type VideoEditDraft = z.infer<typeof videoEditDraftSchema>;

export type VideoClipTimelinePlacement = {
    clip: VideoEditClip;
    index: number;
    startMs: number;
    endMs: number;
    durationMs: number;
    transitionIn: VideoEditTransition | null;
    transitionOut: VideoEditTransition | null;
};

/** 校验并收敛转场列表：只保留有效相邻片段对，且时长不超过相邻较短片段的一半。 */
export function clampTransitionsForClips(clips: readonly VideoEditClip[], transitions: readonly VideoEditTransition[]): VideoEditTransition[] {
    const valid: VideoEditTransition[] = [];
    for (let i = 0; i < clips.length - 1; i++) {
        const from = clips[i];
        const to = clips[i + 1];
        const found = transitions.find((t) => t.fromClipId === from.id && t.toClipId === to.id);
        if (!found) continue;
        const fromDur = Math.max(0, from.trimEndMs - from.trimStartMs);
        const toDur = Math.max(0, to.trimEndMs - to.trimStartMs);
        const maxAllowed = Math.min(VIDEO_EDIT_LIMITS.maxTransitionDurationMs, Math.floor(Math.min(fromDur, toDur) / 2));
        if (maxAllowed < VIDEO_EDIT_LIMITS.minTransitionDurationMs) continue;
        valid.push({
            ...found,
            durationMs: Math.max(VIDEO_EDIT_LIMITS.minTransitionDurationMs, Math.min(maxAllowed, Math.round(found.durationMs))),
        });
    }
    return valid;
}

/** 计算主视频轨每个片段在时间线上的绝对起止位置（重叠转场会自然缩短总时长）。 */
export function layoutVideoTimeline(clips: readonly VideoEditClip[], transitions: readonly VideoEditTransition[]): {
    placements: VideoClipTimelinePlacement[];
    totalDurationMs: number;
} {
    const normalized = clampTransitionsForClips(clips, transitions);
    const placements: VideoClipTimelinePlacement[] = [];
    let cursor = 0;
    for (let i = 0; i < clips.length; i++) {
        const clip = clips[i];
        const durationMs = Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, clip.trimEndMs - clip.trimStartMs);
        const transitionIn = i > 0 ? normalized.find((t) => t.fromClipId === clips[i - 1].id && t.toClipId === clip.id) ?? null : null;
        const transitionOut = i < clips.length - 1 ? normalized.find((t) => t.fromClipId === clip.id && t.toClipId === clips[i + 1].id) ?? null : null;
        const overlap = transitionIn ? transitionIn.durationMs : 0;
        const startMs = Math.max(0, cursor - overlap);
        const endMs = startMs + durationMs;
        placements.push({ clip, index: i, startMs, endMs, durationMs, transitionIn, transitionOut });
        cursor = endMs;
    }
    return { placements, totalDurationMs: cursor };
}

/** 计算整份草稿的总时长（综合主视频轨、字幕轨和配乐轨）。 */
export function computeVideoDraftDurationMs(draft: Pick<VideoEditDraft, "videoClips" | "transitions" | "subtitles" | "audioClips">): number {
    const { totalDurationMs } = layoutVideoTimeline(draft.videoClips, draft.transitions);
    if (totalDurationMs > 0) return totalDurationMs;
    let maxEnd = 0;
    for (const sub of draft.subtitles) maxEnd = Math.max(maxEnd, sub.endMs);
    for (const audio of draft.audioClips) maxEnd = Math.max(maxEnd, audio.startMs + Math.max(0, audio.trimEndMs - audio.trimStartMs));
    return maxEnd;
}

/** 根据草稿输出画幅、分辨率与首段主素材尺寸，计算最终导出偶数像素宽高。 */
export function resolveVideoDraftOutputSize(draft: Pick<VideoEditDraft, "assets" | "videoClips" | "output">): { width: number; height: number } {
    const longSide = draft.output.resolution === "4k" ? 3840 : 1920;
    const even = (n: number) => Math.max(2, Math.round(n) & ~1);
    if (draft.output.aspectRatio === "16:9") return { width: longSide, height: even((longSide * 9) / 16) };
    if (draft.output.aspectRatio === "9:16") return { width: even((longSide * 9) / 16), height: longSide };
    if (draft.output.aspectRatio === "1:1") {
        const side = draft.output.resolution === "4k" ? 2160 : 1080;
        return { width: side, height: side };
    }
    const firstClip = draft.videoClips[0];
    const firstAsset = firstClip ? draft.assets.find((a) => a.id === firstClip.assetId) : draft.assets.find((a) => a.kind === "video");
    const srcW = firstAsset?.width && firstAsset.width > 0 ? firstAsset.width : 1920;
    const srcH = firstAsset?.height && firstAsset.height > 0 ? firstAsset.height : 1080;
    const scale = longSide / Math.max(srcW, srcH);
    return { width: even(srcW * scale), height: even(srcH * scale) };
}

/** 预估导出成片字节数，用于导出前 2 倍 + 200 MB 磁盘空间校验。 */
export function estimateVideoExportBytes(durationMs: number, resolution: VideoEditResolution): number {
    const bitrateBps = resolution === "4k" ? 24_000_000 : 10_000_000;
    const audioBitrateBps = 192_000;
    return Math.max(1024 * 1024, Math.ceil(((bitrateBps + audioBitrateBps) / 8) * (Math.max(1000, durationMs) / 1000)));
}

/** 收集草稿中引用的所有媒体存储键（含素材表与历史导出记录）。 */
export function collectVideoDraftMediaKeys(draft: Pick<VideoEditDraft, "assets" | "exports">): string[] {
    const keys = new Set<string>();
    for (const asset of draft.assets) {
        if (asset.storageKey) keys.add(asset.storageKey);
    }
    for (const item of draft.exports ?? []) {
        if (item.storageKey) keys.add(item.storageKey);
    }
    return [...keys];
}

/** 检查草稿引用的实际轨道素材是否包含任意 AI 生成来源。 */
export function findDraftAiGeneratedProof(draft: Pick<VideoEditDraft, "assets" | "videoClips" | "audioClips">): { id: string; resource: string } | undefined {
    const usedIds = new Set<string>();
    for (const clip of draft.videoClips) usedIds.add(clip.assetId);
    for (const clip of draft.audioClips) usedIds.add(clip.assetId);
    for (const asset of draft.assets) {
        if (usedIds.has(asset.id) && asset.aiGenerated) return asset.aiGenerated;
    }
    return undefined;
}

/** 从单个视频素材快速初始化一份剪辑草稿。 */
export function createInitialVideoEditDraft(params: {
    id: string;
    title: string;
    sourceNodeId?: string;
    asset: VideoEditAsset;
    clipId: string;
    now?: string;
}): VideoEditDraft {
    const now = params.now ?? new Date().toISOString();
    const durationMs = Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, Math.round(params.asset.durationMs || 5000));
    return {
        id: params.id,
        title: params.title,
        sourceNodeId: params.sourceNodeId,
        assets: [{ ...params.asset, durationMs }],
        videoClips: [{
            id: params.clipId,
            assetId: params.asset.id,
            trimStartMs: 0,
            trimEndMs: durationMs,
            volume: 1,
            muted: false,
        }],
        subtitles: [],
        audioClips: [],
        transitions: [],
        output: {
            aspectRatio: "source",
            fitMode: "contain",
            resolution: "1080p",
            fps: 30,
        },
        exports: [],
        createdAt: now,
        updatedAt: now,
    };
}

function parseSrtTimestampMs(raw: string): number | null {
    const match = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(raw.trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const millis = Number(match[4].padEnd(3, "0"));
    if (minutes >= 60 || seconds >= 60) return null;
    return ((hours * 3600 + minutes * 60 + seconds) * 1000) + millis;
}

/**
 * 解析标准 .srt 字幕文本为草稿字幕条目：
 * - 兼容 BOM、CRLF/LF、逗号或小数点毫秒分隔符；
 * - 清理常见 HTML / ASS 内联样式标记并保留正常多行文本；
 * - 忽略无效时间段并按开始时间升序返回。
 */
export function parseSrtSubtitles(content: string, createId: () => string): VideoEditSubtitle[] {
    const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (!normalized) return [];
    const blocks = normalized.split(/\n{2,}/);
    const results: VideoEditSubtitle[] = [];
    for (const block of blocks) {
        const lines = block.split("\n").map((line) => line.trimEnd());
        const timeLineIndex = lines.findIndex((line) => line.includes("-->"));
        if (timeLineIndex < 0) continue;
        const timeMatch = /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/.exec(lines[timeLineIndex]);
        if (!timeMatch) continue;
        const startMs = parseSrtTimestampMs(timeMatch[1]);
        const endMs = parseSrtTimestampMs(timeMatch[2]);
        if (startMs === null || endMs === null || endMs <= startMs) continue;
        const text = lines
            .slice(timeLineIndex + 1)
            .join("\n")
            .replace(/<[^>]+>/g, "")
            .replace(/\{\\[^}]+\}/g, "")
            .trim();
        if (!text) continue;
        results.push({
            id: createId(),
            text,
            startMs,
            endMs: Math.max(startMs + 200, endMs),
            x: 0.5,
            y: 0.85,
            fontSizeRatio: 0.052,
            color: "#ffffff",
            strokeColor: "#141414",
            strokeWidthRatio: 0.08,
        });
    }
    return results.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

// ============================================================================
// VideoEditingAdapter 跨端媒体处理接口契约
// ============================================================================

export type VideoEditingCapabilities = {
    platform: "web" | "desktop" | "android" | "harmony";
    engine: string;
    available: boolean;
    supports1080p: boolean;
    supports4k: boolean;
    supportsNativePicker: boolean;
    supportsProxy: boolean;
    supportsTransitionPrerender: boolean;
    supportsBenchmark: boolean;
    availableDiskBytes: number | null;
    maxDurationMs?: number;
    reason: string | null;
};

export type VideoMediaProbe = {
    width: number;
    height: number;
    durationMs: number;
    fps: number;
    bitrate: number;
    rotation: number;
    hasVideo: boolean;
    hasAudio: boolean;
    audioSampleRate: number;
    audioChannels: number;
    videoCodec: string;
    isHdr: boolean;
    mimeType: string;
    bytes: number;
};

export type VideoProxyResult = {
    proxyUrl: string;
    cacheFile?: string;
    width: number;
    height: number;
    bytes: number;
    cached: boolean;
    elapsedMs: number;
};

export type VideoThumbnailFrame = {
    timeMs: number;
    url: string;
    cacheFile?: string;
};

export type VideoThumbnailResult = {
    intervalMs: number;
    frames: VideoThumbnailFrame[];
    elapsedMs: number;
};

export type VideoWaveformResult = {
    bucketMs: number;
    peaks: number[];
    cacheFile?: string;
};

export type VideoExportSubtitleOverlay = {
    startMs: number;
    endMs: number;
    x: number;
    y: number;
    widthPx: number;
    heightPx: number;
    pngBase64: string;
};

export type VideoExportRequest = {
    jobId: string;
    title: string;
    width: number;
    height: number;
    fps: number;
    fitMode: VideoEditFitMode;
    videoBitrate: number;
    estimatedBytes: number;
    videoClips: Array<{
        storageKey: string;
        trimStartMs: number;
        trimEndMs: number;
        volume: number;
        muted?: boolean;
    }>;
    audioClips: Array<{
        storageKey: string;
        startMs: number;
        trimStartMs: number;
        trimEndMs: number;
        volume: number;
        fadeInMs: number;
        fadeOutMs: number;
    }>;
    transitions: Array<{
        type: VideoEditTransitionType;
        durationMs: number;
    } | null>;
    subtitleOverlays: VideoExportSubtitleOverlay[];
};

export type VideoExportJobStatus = {
    id: string;
    status: "running" | "completed" | "failed" | "cancelled";
    progress: number;
    stage: string;
    message: string;
    outputKey: string | null;
    outputBytes: number;
    durationMs: number;
    width: number;
    height: number;
    error: string | null;
};

export type VideoEditCacheUsage = {
    files: number;
    bytes: number;
    limitBytes: number;
};

export type VideoPickedNativeMedia = {
    storageKey: string;
    name: string;
    mimeType: string;
    bytes: number;
    mediaUrl: string;
    probe?: VideoMediaProbe;
};

export type VideoBenchmarkResult = {
    platform: string;
    probe: VideoMediaProbe;
    proxyElapsedMs: number;
    proxyBytes: number;
    thumbnailCount: number;
    thumbnailElapsedMs: number;
    waveformPoints: number;
    waveformElapsedMs: number;
    export1080pElapsedMs: number;
    export4kElapsedMs: number;
    supports4k: boolean;
    memoryPssMb: number;
    cache: VideoEditCacheUsage;
};

/** 跨端视频剪辑底层媒体适配器（不耦合预览播放器 UI）。 */
export interface VideoEditingAdapter {
    readonly kind: "web" | "http" | "mobile";
    capabilities(): Promise<VideoEditingCapabilities>;
    probe(storageKey: string): Promise<VideoMediaProbe>;
    ensureProxy(storageKey: string, options?: { maxLongSide?: number; fps?: number; bitrate?: number }): Promise<VideoProxyResult>;
    getThumbnails(storageKey: string, options?: { intervalMs?: number; width?: number }): Promise<VideoThumbnailResult>;
    getWaveform(storageKey: string, options?: { bucketMs?: number }): Promise<VideoWaveformResult>;
    prerenderTransition?(params: {
        fromStorageKey: string;
        toStorageKey: string;
        fromStartMs: number;
        fromEndMs: number;
        toStartMs: number;
        toEndMs: number;
        type: VideoEditTransitionType;
        durationMs: number;
        width: number;
        height: number;
    }): Promise<{ url: string; cacheFile?: string; cached: boolean }>;
    startExport(request: VideoExportRequest): Promise<VideoExportJobStatus>;
    getJob(jobId: string): Promise<VideoExportJobStatus>;
    cancelJob(jobId: string): Promise<void>;
    getCacheUsage(): Promise<VideoEditCacheUsage>;
    clearCache(preserveFiles?: string[]): Promise<{ files: number; bytes: number }>;
    pickNativeMedia?(accept: "video/*" | "audio/*"): Promise<VideoPickedNativeMedia | null>;
    benchmark?(storageKey: string, test4k?: boolean): Promise<VideoBenchmarkResult>;
}
