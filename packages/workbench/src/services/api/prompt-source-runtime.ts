import { CLOUD_PROMPT_SOURCE_ID, parseJsonSource, type RawPrompt } from "@infinite-canvas/shared/prompts";
import { requestNetwork } from "@workbench/services/network/runtime";
import type { PromptSource } from "./prompt-source-presets";

export type { RawPrompt } from "@infinite-canvas/shared/prompts";

type RunOptions = { signal?: AbortSignal };

async function fetchSource(source: PromptSource, options?: RunOptions) {
    const response = await requestNetwork(source.url, { cache: "no-store", signal: options?.signal });
    if (!response.ok) throw new Error(`请求失败（${response.status}）`);
    return response.json();
}

export async function runPromptSource(source: PromptSource, options?: RunOptions): Promise<RawPrompt[]> {
    if (!source.url.trim()) throw new Error("JSON URL 不能为空");
    let data: unknown;
    try {
        data = await fetchSource(source, options);
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        throw new Error(`「${source.name}」拉取失败：${error instanceof Error ? error.message : String(error)}`);
    }

    const items = parseJsonSource(data, source);
    if (source.builtIn && source.id !== CLOUD_PROMPT_SOURCE_ID && !items.length) throw new Error(`「${source.name}」未解析到有效提示词`);
    return items;
}
