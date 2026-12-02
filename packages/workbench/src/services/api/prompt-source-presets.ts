import { nanoid } from "nanoid";
import type { PromptSource } from "@infinite-canvas/shared/prompts";
import { CLOUD_PROMPT_INDEX_PATH, CLOUD_PROMPT_SOURCE_ID } from "@infinite-canvas/shared/prompts";
import { cloudServerAddress } from "../cloud-runtime";
import { getLanSyncStatus } from "../storage/lan-sync";
export { DEFAULT_PROMPT_SOURCES, type PromptSource } from "@infinite-canvas/shared/prompts";

export function createPromptSource(source?: Partial<PromptSource>): PromptSource {
    return {
        id: source?.id?.trim() || nanoid(),
        name: source?.name?.trim() || "",
        url: source?.url?.trim() || "",
        homepage: source?.homepage?.trim() || "",
        enabled: source?.enabled ?? true,
        builtIn: source?.builtIn ?? false,
    };
}

let publicSource: PromptSource | undefined;

export function effectivePromptSources(sources: PromptSource[]) {
    const cloud = cloudServerAddress() || getLanSyncStatus().cloudServiceUrl;
    if (!cloud) return sources;
    const url = new URL(CLOUD_PROMPT_INDEX_PATH, cloud).href;
    if (publicSource?.url !== url) {
        publicSource = { id: CLOUD_PROMPT_SOURCE_ID, name: "公共提示词库", url, homepage: "", enabled: true, builtIn: true };
    }
    return [publicSource, ...sources.filter((source) => !source.builtIn)];
}
