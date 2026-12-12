import { audioMimeType } from "@infinite-canvas/model-runtime/media";
import { channelWrites, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady, listCallScripts } from "@workbench/stores/use-call-script-store";
import { audioReferenceError, ModelExecutionError, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { models } from "./models/runtime";
import type { ModelRequestOptions } from "./models/types";

export async function requestAudioGeneration(config: AiConfig, prompt: string, options?: ModelRequestOptions, audios: ModelMediaInput[] = []): Promise<Blob | string> {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.audioModel);
    const script = listCallScripts().find((item) => item.id === requestConfig.scriptId)!;
    const issue = audioReferenceError(script, audios.length);
    if (issue) throw new ModelExecutionError(issue);
    const format = script.id === "mimo-voiceclone" ? "wav" : config.audioFormat;
    const result = await models.generateAudio({
        call: requestConfig, prompt,
        audios: audios.map(({ url, storageKey }) => ({ url, storageKey })),
        options: {
            voice: audios.length ? "" : config.audioVoice,
            format,
            speed: config.audioSpeed,
            instructions: config.audioInstructions,
        },
    }, options);
    return typeof result === "string" || result.type.startsWith("audio/") ? result : new Blob([result], { type: audioMimeType(format) });
}
