import type { ModelChannel } from "./channels.js";

export type TrialVoices = { defaultVoice: string; options: { label: string; value: string }[] };
export type TrialTextModel = { scriptId: string; contextWindow: number; maxInput: number; maxOutput: number; vision: boolean; tools: boolean };
export type TrialChannel = ModelChannel & { textModels?: Record<string, TrialTextModel>; voices?: Record<string, TrialVoices> };
export type TrialPool = { textModels?: Record<string, TrialTextModel>; voices?: Record<string, TrialVoices>; capability: "audio" | "image" | "text"; id: string; name: string; models: string[]; defaultModel: string | null };
export type TrialBalance = { inputRate: number; outputRate: number; textProgress: number; available: number; frozen: number; spent: number; audioRate: number; audioRest: number; receipt?: { tokens: number; paid: number } };
export type TrialEntry = {
    textUsage?: { inputRate: number; outputRate: number; input?: number; output?: number; estimated?: boolean } | null;
    time: string; pool: string | null; model: string | null; kind: string; state: string;
    tokens: number | null; audioRate: number | null; audioRest: number | null;
    reserved: number; delta: number; reason: string;
};
export type TrialQuery = "models" | "balance" | "transactions";

export function resolveTrialVoice(catalog: TrialVoices | undefined, selected: string) {
    return catalog && !catalog.options.some(item => item.value === selected) ? catalog.defaultVoice : selected;
}

export function trialPoolId(groupId?: string) {
    return /^trial-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(groupId ?? "")?.[1];
}

// 只用作内置脚本的地址占位，实际目标由持有登录会话的适配器决定。
export const trialOrigin = "https://trial.invalid";
export function trialPath(groupId: string, url: string, audio: boolean) {
    const pool = trialPoolId(groupId);
    const paths = audio ? ["/v1/audio/speech"] : ["/v1/images/generations", "/v1/images/edits"];
    if (!pool || !paths.some(path => url === trialOrigin + path)) {
        throw new Error("无效的官方模型请求");
    }
    return "/v1/trial/pools/" + pool + url.slice(trialOrigin.length);
}

export function trialChannel(pool: TrialPool): TrialChannel {
    const id = "trial-" + pool.id;
    return {
        id, name: "官方体验", baseUrl: trialOrigin, voices: pool.voices, textModels: pool.textModels,
        groups: [{
            id, name: pool.name, apiKey: "", hasApiKey: true,
            models: pool.models.map(name => {
                const text = pool.textModels?.[name];
                return { name, capability: pool.capability,
                    scriptId: pool.capability === "text" ? text?.scriptId : pool.capability === "audio" ? "openai-audio" : "openai-image",
                    ...(text && { agentSettings: { contextWindow: text.contextWindow } }),
                };
            }),
        }],
    };
}
