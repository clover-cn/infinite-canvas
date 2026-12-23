import type { ModelMessage } from "ai";
import { writeCreateRecord } from "./record-writes";
import type { AgentTokenUsage } from "@workbench/lib/agent/agent-chat-usage";
import { storage } from "@workbench/services/storage/runtime";
import type { ReferenceImage } from "@workbench/types/image";
import { notifyCreateSessionsChanged } from "@workbench/lib/create-sessions-events";
import type { CreateSession } from "@workbench/services/create/logs";

export type CreateAgentItem =
    | { id: string; role: "user"; text: string; createdAt: number; references?: ReferenceImage[] }
    | { id: string; role: "assistant"; text: string; reasoning?: string; status: "running" | "done" | "failed"; usage?: AgentTokenUsage; createdAt: number }
    | { id: string; role: "tool"; toolName: string; input: unknown; output?: string; status: "running" | "waiting" | "generating" | "done" | "failed" | "rejected"; createdAt: number; logId?: string; references?: ReferenceImage[]; outputs?: ReferenceImage[] }
    | { id: string; role: "notice"; text: string; usage?: AgentTokenUsage; createdAt: number }
    | { id: string; role: "error"; text: string; createdAt: number };

export type CreateAgentThread = {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    items: CreateAgentItem[];
    messages: ModelMessage[];
    /** 最近一次模型请求后的上下文用量，用于在 80% 时触发压缩。 */
    contextTokens?: number;
};

const sessionSummaries = new Map<string, string>();

function sessionSummary(thread: CreateAgentThread) {
    return `${thread.title}\n${thread.items.filter((item) => item.role === "user").length}`;
}

export async function readAgentThreads(signal?: AbortSignal) {
    const threads: CreateAgentThread[] = [];
    await storage.agentRecords.iterate<CreateAgentThread, void>((thread) => {
        if (!thread?.id || !Array.isArray(thread.items)) return;
        // 刷新后仍在进行的会话无法恢复，保留已完成内容并标记中断的步骤。
        threads.push({
            ...thread,
            items: thread.items.map((item) => item.role === "assistant" && item.status === "running" ? { ...item, status: "failed" as const } : item.role === "tool" && (item.status === "running" || item.status === "generating") ? { ...item, status: (item.logId ? "done" : "failed") as "done" | "failed" } : item),
        });
    });
    signal?.throwIfAborted();
    return threads.sort((left, right) => right.updatedAt - left.updatedAt);
}

function storeThread(thread: CreateAgentThread) {
    return storage.agentRecords.setItem(thread.id, thread).then((value) => {
        const summary = sessionSummary(thread);
        if (sessionSummaries.get(thread.id) !== summary) {
            sessionSummaries.set(thread.id, summary);
            notifyCreateSessionsChanged();
        }
        return value;
    });
}

export function saveAgentThread(thread: CreateAgentThread, createIfMissing = false) {
    return writeCreateRecord("agent", thread.id, async () => {
        const stored = await storage.agentRecords.getItem<CreateAgentThread>(thread.id);
        if (!stored && !createIfMissing) return null;
        // 对话内容由正在运行的任务更新，标题可能已在侧栏单独更改。
        return storeThread(stored && thread.title !== stored.title ? { ...thread, title: stored.title } : thread);
    });
}

export function renameAgentThread(id: string, title: string) {
    return writeCreateRecord("agent", id, async () => {
        const stored = await storage.agentRecords.getItem<CreateAgentThread>(id);
        if (stored && stored.title !== title) await storeThread({ ...stored, title });
    });
}

export function deleteAgentThread(id: string) {
    return writeCreateRecord("agent", id, async () => {
        await storage.agentRecords.removeItem(id);
        sessionSummaries.delete(id);
        notifyCreateSessionsChanged();
    });
}

export function agentSession(thread: CreateAgentThread): CreateSession {
    const previewKeys: string[] = [];
    let snippet = "";
    for (let index = thread.items.length - 1; index >= 0; index--) {
        const item = thread.items[index];
        if (!snippet && (item.role === "assistant" || item.role === "user") && item.text.trim()) {
            snippet = item.text.trim();
        }
        if (previewKeys.length < 3 && item.role === "tool" && item.outputs?.length) {
            for (const output of item.outputs) {
                if (output.storageKey && !previewKeys.includes(output.storageKey)) {
                    previewKeys.push(output.storageKey);
                    if (previewKeys.length >= 3) break;
                }
            }
        }
    }
    return {
        id: thread.id,
        title: thread.title || "新对话",
        count: thread.items.filter((item) => item.role === "user").length,
        updatedAt: thread.updatedAt,
        agent: true,
        ...(previewKeys.length ? { previewKeys } : {}),
        ...(snippet ? { snippet } : {}),
    };
}

/** 会话标题取首条用户消息，保持和生成记录一致。 */
export function agentTitle(prompt: string) {
    return prompt.slice(0, 18) || "未命名";
}
