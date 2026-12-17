import { audioMimeType } from "@infinite-canvas/model-runtime/media";
import { channelWrites, resolveModelRequestConfig, selectedAudioVoice, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady, listCallScripts } from "@workbench/stores/use-call-script-store";
import { audioReferenceError, ModelExecutionError, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { models } from "./models/runtime";
import { refreshTrial, useTrialStore } from "@workbench/stores/use-trial-store";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { toast } from "sonner";
import type { ModelRequestOptions } from "./models/types";

export async function requestAudioGeneration(config: AiConfig, prompt: string, options?: ModelRequestOptions, audios: ModelMediaInput[] = []): Promise<Blob | string> {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.audioModel);
    const script = listCallScripts().find((item) => item.id === requestConfig.scriptId)!;
    const issue = audioReferenceError(script, audios.length);
    if (issue) throw new ModelExecutionError(issue);
    const format = script.id === "mimo-voiceclone" ? "wav" : config.audioFormat;
    const account = requestConfig.trialAccount;
    if (account) requestConfig.trialRequestId = crypto.randomUUID();
    const result = await models.generateAudio({
        call: requestConfig, prompt,
        audios: audios.map(({ url, storageKey }) => ({ url, storageKey })),
        options: {
            voice: audios.length ? "" : selectedAudioVoice(config, config.model || config.audioModel).value,
            format,
            speed: config.audioSpeed,
            instructions: config.audioInstructions,
        },
    }, options).catch(error => {
        if (account) void refreshTrial(account, true);
        throw error;
    });
    if (account) {
        // 原生端会直接落盘音频，通过请求标识读取对应账单，避免并发时用余额差值误算。
        void refreshTrial(account, true, requestConfig.trialRequestId).then(receipt => {
            if (account !== useTrialStore.getState().account || options?.signal?.aborted) return;
            toast.success(receipt
                ? `音频已生成，朗读 ${receipt.tokens} token，实扣 ${receipt.paid} token。`
                : "音频已生成，扣费详情请查看额度流水。", workbenchMessageOptions.success);
        });
    }
    return typeof result === "string" || result.type.startsWith("audio/") ? result : new Blob([result], { type: audioMimeType(format) });
}
