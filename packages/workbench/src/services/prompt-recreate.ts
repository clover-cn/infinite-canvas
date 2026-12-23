import type { RuntimeOptions } from "@workbench/pages/create/create-runtime-config";
import type { Prompt } from "@workbench/services/api/prompts";
import { stageCreateDraft } from "@workbench/services/create/draft";

/** 将提示词库条目暂存为创作页「做同款」草稿，保留推荐比例与张数。 */
export function stagePromptRecreate(item: Prompt) {
    const runtimeOptions: RuntimeOptions = {};
    if (item.imageSize) runtimeOptions.size = item.imageSize;
    if (item.imageCount) runtimeOptions.count = String(Math.max(1, Math.min(10, Math.round(item.imageCount))));
    const needsReference = item.imageMode === "edit"
        || item.referenceImageUrls.some((url) => Boolean(url) && url !== item.coverUrl);

    stageCreateDraft({
        type: "image",
        files: [],
        prompt: item.prompt,
        runtimeOptions: Object.keys(runtimeOptions).length ? runtimeOptions : undefined,
        recreate: {
            title: item.title,
            coverUrl: item.coverUrl || undefined,
            needsReference,
        },
    });
}
