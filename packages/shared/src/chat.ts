import { z } from "zod";
import type { CanvasNodeData } from "./canvas/schema/canvas.js";

const id = z.string().min(1);
const chatImage = z.object({ storageKey: id, name: z.string(), width: z.number(), height: z.number(), bytes: z.number(), mimeType: z.string() });
const chatNodeRef = z.object({ nodeId: id, type: id, title: z.string() });
export type ChatNodeRef = z.infer<typeof chatNodeRef>;
const chatItem = z.object({ id, role: z.enum(["user", "assistant", "tool", "error", "notice"]), text: z.string(), images: z.array(chatImage).optional(), nodes: z.array(chatNodeRef).optional() }).passthrough();
const message = z.object({ role: z.enum(["system", "user", "assistant", "tool"]), content: z.union([z.string(), z.array(z.object({ type: id }).passthrough())]) }).passthrough();
export const archiveThreadSchema = z.object({
    id, projectId: id, title: z.string(), updatedAt: z.string().datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value))), items: z.array(chatItem), messages: z.array(message),
    contextMessages: z.array(message).optional(), contextTokens: z.number().optional(),
}).strict();
export type ArchiveThread = z.infer<typeof archiveThreadSchema>;

export function isChatImageKey(key: string) {
    return key.startsWith("image:") || key.startsWith("draft-media:");
}

type MessagePart = { type: string; data?: unknown; mediaType?: unknown };

export function isChatImageFile(part: MessagePart, known: { has(key: string): boolean }): part is MessagePart & { data: string } {
    if (part.type !== "file" || typeof part.data !== "string") return false;
    if (part.data.startsWith("draft-media:") && typeof part.mediaType === "string" && !part.mediaType.startsWith("image/")) return false;
    return known.has(part.data) || isChatImageKey(part.data);
}

export function chatImageKeys(thread: ArchiveThread) {
    const keys = new Set<string>();
    for (const item of thread.items) {
        for (const image of item.images ?? []) keys.add(image.storageKey);
    }
    for (const messages of [thread.messages, thread.contextMessages ?? []]) {
        for (const message of messages) {
            if (message.role !== "user" || !Array.isArray(message.content)) continue;
            for (const part of message.content) {
                if (isChatImageFile(part, keys)) keys.add(part.data);
            }
        }
    }
    return keys;
}

export function formatChatImagePrompt(prompt: string, images: readonly { storageKey: string; name: string }[]) {
    return `${prompt}\n参考图：${JSON.stringify(images.map(({ storageKey, name }) => ({ storageKey, name })))}`;
}

function selectionText(value: string) {
    return value.replace(/(?:data:[^,\s]*;base64,|blob:)[^\s"'<>)]*/gi, "[已省略]");
}

/** 只发送本轮选区的可读摘要，分组成员从同一份画布快照展开。 */
export function formatSelectedNodesPrompt(nodes: readonly CanvasNodeData[], totalSelected = nodes.length, canvasNodes = nodes) {
    if (!nodes.length) return "";
    const summary = nodes.slice(0, 20).map(({ id, type, title, position, width, height, metadata = {} }) => {
        const { status, groupId, naturalWidth, naturalHeight, size, images, durationMs } = metadata;
        const base = { id, type, title: selectionText(title), position: { x: position.x, y: position.y }, width, height, status, groupId };
        if (type === "group") {
            const members = canvasNodes.filter((node) => node.metadata?.groupId === id)
                .map((node) => ({ id: node.id, type: node.type, title: selectionText(node.title) }));
            return { ...base, memberIds: members.map((member) => member.id), members };
        }
        if (type === "text") {
            const content = selectionText(metadata.content ?? "");
            return { ...base, content: content.slice(0, 500), contentTruncated: content.length > 500 || undefined };
        }
        const draft = type === "audio" ? metadata.prompt ?? metadata.composerContent : metadata.composerContent ?? metadata.prompt;
        const prompt = selectionText(draft ?? "").slice(0, 300) || undefined;
        const hasMedia = Boolean(metadata.storageKey || metadata.content);
        if (type === "image") {
            const hasImage = hasMedia || Boolean(images?.some((image) => image.storageKey || image.content));
            return { ...base, naturalWidth, naturalHeight, size, hasImage, imageCount: images && images.length > 1 ? images.length : undefined, prompt };
        }
        if (type === "video" || type === "audio") return { ...base, durationMs, hasMedia, prompt };
        return base;
    });
    const more = totalSelected > summary.length ? { totalSelected, hint: "调用 canvas_get_state({ selectedOnly: true }) 查看完整列表" } : {};
    return `[当前画布选中节点]\n${JSON.stringify({ nodes: summary, ...more })}`;
}
