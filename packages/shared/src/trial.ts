import type { ModelChannel } from "./channels.js";

export type TrialPool = { id: string; name: string; models: string[]; defaultModel: string | null };
export type TrialBalance = { available: number; frozen: number; spent: number };
export type TrialEntry = {
    time: string; pool: string | null; model: string | null; kind: string; state: string;
    reserved: number; delta: number; reason: string;
};
export type TrialQuery = "models" | "balance" | "transactions";

export function trialPoolId(groupId?: string) {
    return /^trial-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(groupId ?? "")?.[1];
}

// 只用作内置脚本的地址占位，实际目标由持有登录会话的适配器决定。
export const trialOrigin = "https://trial.invalid";
export function trialImagePath(groupId: string, url: string) {
    const pool = trialPoolId(groupId);
    if (!pool || ![trialOrigin + "/v1/images/generations", trialOrigin + "/v1/images/edits"].includes(url)) {
        throw new Error("无效的官方生图请求");
    }
    return "/v1/trial/pools/" + pool + url.slice(trialOrigin.length);
}

export function trialChannel(pool: TrialPool): ModelChannel {
    const id = "trial-" + pool.id;
    return {
        id, name: "官方体验", baseUrl: trialOrigin,
        groups: [{
            id, name: pool.name, apiKey: "", hasApiKey: true,
            models: pool.models.map(name => ({ name, capability: "image", scriptId: "openai-image" })),
        }],
    };
}
