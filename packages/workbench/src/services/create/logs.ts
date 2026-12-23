import { nanoid } from "nanoid";
import type { StoredOutputAudio, StoredOutputImage, StoredOutputVideo, WorkbenchVideoTask } from "@infinite-canvas/shared/sync-records";
import type { AiConfig } from "@workbench/stores/use-config-store";
import type { ReferenceImage } from "@workbench/types/image";
import { normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue } from "@workbench/lib/audio-generation";

export type CreateKind = "image" | "video" | "audio";
export type CreateMode = CreateKind | "agent";

export type ImageLogConfig = Pick<AiConfig, "model" | "imageModel" | "quality" | "size" | "count">;
export type VideoLogConfig = Pick<AiConfig, "model" | "videoModel" | "size" | "vquality" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoMode">;
export type AudioLogConfig = Pick<AiConfig, "model" | "audioModel" | "audioVoice" | "audioFormat" | "audioSpeed">;

export type ImageLog = {
    kind: "image";
    id: string;
    generationId: string;
    sessionId?: string;
    slots: { id: string; error?: string }[];
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: ImageLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: "pending" | "success" | "failed" | "interrupted";
    tasks?: Array<{ taskId: string; error?: string }>;
    images: StoredOutputImage[];
};

export type VideoLog = {
    kind: "video";
    id: string;
    generationId: string;
    sessionId?: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: VideoLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    size: string;
    resolution: string;
    seconds: string;
    status: "pending" | "success" | "failed" | "interrupted";
    taskId?: string;
    task?: WorkbenchVideoTask;
    video?: StoredOutputVideo;
    error?: string;
};

export type AudioLog = {
    kind: "audio";
    id: string;
    generationId: string;
    sessionId?: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: AudioLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    size: string;
    status: "pending" | "success" | "failed" | "interrupted";
    taskId?: string;
    audio?: StoredOutputAudio;
    error?: string;
};

export type CreateLog = ImageLog | VideoLog | AudioLog;

export type CreateSession = {
    id: string;
    title: string;
    count: number;
    updatedAt: number;
    agent?: true;
    /** 会话中产出的最多 3 张图片缩略图键，用于历史卡片封面展示。 */
    previewKeys?: string[];
    /** 最近一条提示词或回复摘要，无图片封面时用于卡片预览。 */
    snippet?: string;
    /** 会话内包含的生成模态类型。 */
    kinds?: CreateKind[];
};

export function createSessionId() {
    return nanoid();
}

/** 记录没有会话编号时各自成为一条历史，避免旧记录被并进别的对话。 */
export function sessionIdOf(log: CreateLog) {
    return log.sessionId || `record:${log.id}`;
}

export function createSessions(logs: CreateLog[]): CreateSession[] {
    const sessions = new Map<string, CreateSession>();
    for (const log of [...logs].sort((left, right) => left.createdAt - right.createdAt)) {
        const id = sessionIdOf(log);
        const current = sessions.get(id);
        const keys = log.kind === "image"
            ? log.images.map((item) => item.storageKey).filter((key): key is string => Boolean(key))
            : [];
        const snippet = log.prompt?.trim() || current?.snippet;
        if (!current) {
            sessions.set(id, {
                id,
                title: log.title || "新对话",
                count: 1,
                updatedAt: log.createdAt,
                ...(keys.length ? { previewKeys: keys.slice(0, 3) } : {}),
                ...(snippet ? { snippet } : {}),
                kinds: [log.kind],
            });
        } else {
            const previewKeys = mergePreviewKeys(keys, current.previewKeys);
            const kinds = current.kinds?.includes(log.kind) ? current.kinds : [...(current.kinds ?? []), log.kind];
            sessions.set(id, {
                ...current,
                count: current.count + 1,
                updatedAt: Math.max(current.updatedAt, log.createdAt),
                ...(previewKeys.length ? { previewKeys } : {}),
                ...(snippet ? { snippet } : {}),
                kinds,
            });
        }
    }
    return [...sessions.values()].sort((left, right) => right.updatedAt - left.updatedAt);
}

/** 生成记录和 Agent 会话共用一份创作记录列表。 */
export function mergeSessions(records: CreateSession[], agents: CreateSession[]): CreateSession[] {
    const merged = new Map(records.map((session) => [session.id, session]));
    for (const session of agents) {
        const current = merged.get(session.id);
        if (!current) {
            merged.set(session.id, session);
            continue;
        }
        const previewKeys = mergePreviewKeys(current.previewKeys, session.previewKeys);
        merged.set(session.id, {
            ...current,
            agent: session.agent,
            title: session.title || current.title,
            count: current.count + session.count,
            updatedAt: Math.max(current.updatedAt, session.updatedAt),
            ...(previewKeys.length ? { previewKeys } : {}),
            snippet: session.snippet || current.snippet,
        });
    }
    return [...merged.values()].sort((left, right) => right.updatedAt - left.updatedAt);
}

function mergePreviewKeys(primary?: readonly string[], secondary?: readonly string[]) {
    const result: string[] = [];
    for (const key of [...(primary ?? []), ...(secondary ?? [])]) {
        if (!key || result.includes(key)) continue;
        result.push(key);
        if (result.length >= 3) break;
    }
    return result;
}

export function sessionLogs(logs: CreateLog[], sessionId: string) {
    return logs.filter((log) => sessionIdOf(log) === sessionId).sort((left, right) => left.createdAt - right.createdAt);
}

export function buildImageLog(prompt: string, model: string, config: AiConfig, references: ReferenceImage[], sessionId: string, count: number): ImageLog {
    const id = nanoid();
    return {
        kind: "image", id, generationId: nanoid(), sessionId,
        slots: Array.from({ length: count }, () => ({ id: nanoid() })),
        createdAt: Date.now(), title: prompt.slice(0, 18) || "未命名", prompt,
        time: new Date().toLocaleString("zh-CN", { hour12: false }),
        model,
        config: { model: config.model, imageModel: config.imageModel, quality: config.quality, size: config.size, count: config.count },
        references,
        durationMs: 0, successCount: 0, failCount: 0, imageCount: count,
        size: config.size, quality: config.quality, status: "pending",
        images: [],
    };
}

export function buildVideoLog(prompt: string, model: string, config: AiConfig, references: ReferenceImage[], sessionId: string): VideoLog {
    const logConfig: VideoLogConfig = {
        model: config.model, videoModel: config.videoModel, size: config.size,
        vquality: config.vquality, videoSeconds: config.videoSeconds,
        videoGenerateAudio: config.videoGenerateAudio, videoWatermark: config.videoWatermark,
        videoMode: config.videoMode === "reference" ? "reference" : "frames",
    };
    return {
        kind: "video", id: nanoid(), generationId: nanoid(), sessionId,
        createdAt: Date.now(), title: prompt.slice(0, 18) || "未命名", prompt,
        time: new Date().toLocaleString("zh-CN", { hour12: false }),
        model, config: logConfig, references, durationMs: 0,
        size: logConfig.size, resolution: logConfig.vquality, seconds: logConfig.videoSeconds,
        status: "pending",
    };
}

export function buildAudioLog(prompt: string, model: string, config: AiConfig, sessionId: string): AudioLog {
    return {
        kind: "audio", id: nanoid(), generationId: nanoid(), sessionId,
        createdAt: Date.now(), title: prompt.slice(0, 18) || "未命名", prompt,
        time: new Date().toLocaleString("zh-CN", { hour12: false }),
        model,
        config: {
            model: config.model, audioModel: model,
            audioVoice: normalizeAudioVoiceValue(config.audioVoice),
            audioFormat: normalizeAudioFormatValue(config.audioFormat),
            audioSpeed: normalizeAudioSpeedValue(config.audioSpeed),
        },
        references: [], durationMs: 0, size: "", status: "pending",
    };
}

/** 记录里只保留可跨设备保存的媒体引用。 */
export function serializeLog(log: CreateLog): CreateLog {
    if (log.kind === "audio") return { ...log, audio: log.audio?.storageKey ? { ...log.audio, url: undefined } : log.audio };
    if (log.kind === "image") {
        return {
            ...log,
            references: log.references.map(({ dataUrl, url, ...item }) => item.storageKey ? item : { ...item, dataUrl, url }),
            images: log.images.map(({ dataUrl, ...image }) => image.storageKey ? image : { ...image, dataUrl }),
        };
    }
    return { ...log, references: log.references.map(({ dataUrl, url, ...item }) => item.storageKey ? item : { ...item, dataUrl, url }), video: log.video?.storageKey ? { ...log.video, url: undefined } : log.video };
}
