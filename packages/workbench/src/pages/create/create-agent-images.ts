import type { CreateAgentItem } from "@workbench/services/create/agent-logs";
import type { ReferenceImage } from "@workbench/types/image";

export type AgentImageEntry = {
    refId: string;
    label: string;
    reference: ReferenceImage;
};

const REFERENCE_PROMPT_PATTERN = /参考图|原图|上一张|前一张|这张图|此图|该图|图中|基础上|保留原|保持原|延续原|在这张|把这张|对这张|将这张/;

export function agentImageIdentity(image: ReferenceImage) {
    return image.storageKey || image.url || image.dataUrl || image.id;
}

/** 按时间顺序收集会话中已上传和已生成的图片，分配稳定的短编号 img_1、img_2… */
export function collectAgentImages(items: CreateAgentItem[], legacyOutputs?: ReadonlyMap<string, ReferenceImage[]>): AgentImageEntry[] {
    const entries: AgentImageEntry[] = [];
    const seen = new Set<string>();
    const push = (reference: ReferenceImage, label: string) => {
        const key = agentImageIdentity(reference);
        if (!key || seen.has(key)) return;
        seen.add(key);
        entries.push({ refId: `img_${entries.length + 1}`, label, reference });
    };
    let outputBatch = 0;
    for (const item of items) {
        if (item.role === "user" && item.references?.length) {
            for (const ref of item.references) push(ref, `用户上传（${ref.name || "参考图"}）`);
        } else if (item.role === "tool") {
            if (item.references?.length) {
                for (const ref of item.references) push(ref, `参考图（${ref.name || "参考图"}）`);
            }
            const outputs = item.outputs?.length ? item.outputs : item.logId ? legacyOutputs?.get(item.logId) : undefined;
            if (outputs?.length) {
                outputBatch += 1;
                outputs.forEach((ref, index) => {
                    const suffix = outputs.length > 1 ? `第 ${index + 1} 张` : "";
                    push(ref, `第 ${outputBatch} 次生成结果${suffix}`);
                });
            }
        }
    }
    return entries;
}

/** 将会话可用图片列表拼到系统提示词末尾，确保多轮对话与上下文压缩后模型仍知晓准确编号。 */
export function buildAgentSystemPrompt(basePrompt: string, entries: AgentImageEntry[]) {
    if (!entries.length) return basePrompt;
    const lines = entries.map((entry) => `- ${entry.refId}：${entry.label}`);
    return `${basePrompt}\n\n当前会话可用图片（在 generate_image / generate_video 的 referenceIds 中按编号引用）：\n${lines.join("\n")}`;
}

/** 查找指定参考图对应的会话编号，用于用户消息与生成结果通知。 */
export function describeAgentImages(references: ReferenceImage[], entries: AgentImageEntry[]) {
    const byKey = new Map(entries.map((entry) => [agentImageIdentity(entry.reference), entry]));
    const labels: string[] = [];
    for (const ref of references) {
        const entry = byKey.get(agentImageIdentity(ref));
        if (entry) labels.push(`${entry.refId}（${entry.label}）`);
    }
    return labels;
}

/** 解析生成工具调用最终应带入的参考图列表。 */
export function resolveAgentToolReferences(
    toolName: string,
    input: unknown,
    entries: AgentImageEntry[],
    fallbackReferences: ReferenceImage[],
): ReferenceImage[] | undefined {
    if (toolName !== "generate_image" && toolName !== "generate_video") return undefined;
    const raw = input && typeof input === "object" ? input as { prompt?: unknown; referenceIds?: unknown } : {};
    if (Array.isArray(raw.referenceIds)) {
        const requested = raw.referenceIds.filter((value): value is string => typeof value === "string" && Boolean(value.trim()));
        if (!requested.length) return [];
        const byId = new Map(entries.map((entry) => [entry.refId.toLowerCase(), entry.reference]));
        const matched: ReferenceImage[] = [];
        const seen = new Set<string>();
        for (const id of requested) {
            const found = byId.get(id.trim().toLowerCase());
            if (!found) continue;
            const key = agentImageIdentity(found);
            if (seen.has(key)) continue;
            seen.add(key);
            matched.push(found);
        }
        return matched.length ? matched : fallbackReferences;
    }
    if (fallbackReferences.length) return fallbackReferences;
    const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
    if (entries.length && REFERENCE_PROMPT_PATTERN.test(prompt)) {
        return [entries[entries.length - 1].reference];
    }
    return [];
}
