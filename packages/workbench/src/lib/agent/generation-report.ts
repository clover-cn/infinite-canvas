import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { getPluginErrorMessage, PluginError } from "@infinite-canvas/shared/plugins";
import type { AiConfig } from "@workbench/stores/use-config-store";

/** 每次工具调用独立收集结果，不把渠道配置、原始异常或媒体写入画布。 */
export type GenerationReport = {
    nodeId: string;
    mode: string;
    model?: string;
    params?: Record<string, unknown>;
    succeeded: number[];
    errors: { index?: number; message: string; code?: string; error?: unknown }[];
    paused?: boolean;
};

export type CanvasAgentRun = { signal?: AbortSignal; reports: GenerationReport[] };

export function generationParams(mode: string, config: AiConfig, count: number) {
    if (mode === "image") return { size: config.size, quality: config.quality, background: config.background, count };
    if (mode === "audio") return { audioVoice: config.audioVoice, audioFormat: config.audioFormat, audioSpeed: config.audioSpeed };
    if (mode === "video") return {
        size: config.size, seconds: config.videoSeconds, vquality: config.vquality,
        videoMode: config.videoMode, generateAudio: config.videoGenerateAudio, watermark: config.videoWatermark,
    };
    return { count, reasoningEffort: config.reasoningEffort };
}

/** 只使用模型运行时已脱敏的服务错误，其余异常沿用插件公开文案。 */
export function recordGenerationError(report: GenerationReport, reason: unknown, index?: number) {
    const error = reason instanceof PluginError && reason.cause instanceof ModelExecutionError ? reason.cause : reason;
    if (error instanceof ModelExecutionError) {
        report.errors.push({ index, code: error.code, message: error.message, error: error.providerError });
        if (error.code === "MODEL_TASK_PAUSED" || error.code === "MODEL_VIDEO_CONNECTION_CHANGED" || error.code === "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED") report.paused = true;
    } else {
        report.errors.push({ index, message: getPluginErrorMessage(error) });
    }
}
